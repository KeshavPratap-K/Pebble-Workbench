import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ValidationRecord } from './runtime-discovery.js';
import { DISTRO_RE } from './runtime-config.js';
import { trimEndOf } from './trim-end.js';

/**
 * Runtime Setup's transaction journal and lock, in `<runtimeRoot>\setup\`. The journal records the intent
 * before each side effect and what was observed after it, so that the next launch can report an interrupted
 * setup and clean up exactly what that setup created. It is not by itself an authorization to delete: the
 * orchestrator checks the real registration, the install folder's sentinel and the marker before it does.
 * Writes are atomic (temporary file, flush, rename). The lock keeps a second setup, in this or another
 * process, from starting while one is running.
 */

export const JOURNAL_SCHEMA = 1;
export const TX_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type SetupStageId = 'preflight' | 'download' | 'archive' | 'inspect' | 'import' | 'marker' | 'system-packages' | 'user-setup' | 'pebble-tools' | 'uv' | 'pebble-tool' | 'sdk' | 'restart' | 'validate' | 'commit';

export type JournalState = 'running' | 'failed' | 'cancelling' | 'rolling-back' | 'cleanup-incomplete' | 'committing' | 'committed';

export interface JournalAction {
    at: string;
    action: string;
    phase: 'intent' | 'done' | 'failed';
    detail?: string;
}

export interface SetupJournal {
    schemaVersion: number;
    transactionId: string;
    mode: 'fresh' | 'import';
    state: JournalState;
    createdAt: string;
    updatedAt: string;
    /** The runtime root this transaction works in; every path below must be inside it. */
    root: string;
    /** This transaction's temporary folder (`<root>\setup\tx-<id>`). */
    tempDir: string;
    runtime: {
        distroName: string;
        /** `<root>\wsl\<distro>-<first 8 of the id>`, created new by this transaction. */
        installPath: string;
        /** Written to the marker and, at commit, to the host record. */
        installId: string;
        /** The name was registered before this transaction: never true for a transaction that went on. */
        preExisting: boolean;
        baseUrl?: string;
        baseSha256?: string;
        /** Set when the install folder and its sentinel were created. */
        installDirCreated?: boolean;
        importIntent?: string;
        importResult?: 'registered' | 'failed' | 'unknown';
        /** The registry GUID observed right after the import. */
        guid?: string;
        markerIntent?: string;
        markerObserved?: boolean;
    };
    /** Import mode: the archive the user chose and approved, and what was derived from it. */
    import?: {
        archivePath: string;
        /** The digest the user was shown and approved; the pass over the file must produce exactly this. */
        expectedSha256: string;
        format?: string;
        sourceBytes?: number;
        tarBytes?: number;
        /** The account the runtime uses and its home, from the archive's /etc/passwd. */
        user?: string;
        home?: string;
        /** What an ownership marker inside the archive claimed: provenance only. */
        archiveMarker?: { installId?: string; distro?: string };
    };
    completedStages: SetupStageId[];
    currentStage?: SetupStageId;
    /** The validator's result; with `ready`, what the commit stores (so an interrupted commit can be finished). */
    validation?: { ready: boolean; at: string; record?: ValidationRecord };
    committed: boolean;
    lastError?: { code: string; message: string; stage?: string };
    actions: JournalAction[];
}

/** Runtime Setup for WSL works with Windows paths; the one for a native runtime uses only the lock. */
const pathOf = (root: string) => root.startsWith('/') ? path.posix : path.win32;
export const setupDir = (root: string) => pathOf(root).join(root, 'setup');
export const journalPath = (root: string) => pathOf(root).join(setupDir(root), 'journal.json');
export const lockPath = (root: string) => pathOf(root).join(setupDir(root), 'setup.lock');
/** The last finished transaction's journal, kept for diagnostics only. */
export const lastJournalPath = (root: string) => path.win32.join(setupDir(root), 'last-setup.json');

/** Writes `text` so that a reader sees either the old or the new file, never a part. */
export function writeAtomic(file: string, text: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    const fd = fs.openSync(tmp, 'w');
    try {
        fs.writeSync(fd, text);
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
}

export function saveJournal(journal: SetupJournal): void {
    journal.updatedAt = new Date().toISOString();
    // Bounded: the journal is about this transaction, not a log.
    if (journal.actions.length > 200) { journal.actions.splice(0, journal.actions.length - 200); }
    writeAtomic(journalPath(journal.root), JSON.stringify(journal, undefined, 2) + '\n');
}

export type JournalRead =
    | { kind: 'none' }
    | { kind: 'ok'; journal: SetupJournal }
    | { kind: 'corrupt'; reason: string };

const isText = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length < 1024;
const STAGES: SetupStageId[] = ['preflight', 'download', 'archive', 'inspect', 'import', 'marker', 'system-packages', 'user-setup', 'pebble-tools', 'restart', 'validate', 'commit'];
const STATES: JournalState[] = ['running', 'failed', 'cancelling', 'rolling-back', 'cleanup-incomplete', 'committing', 'committed'];

/** Checks the shape and that every path is where this transaction may have put it. Anything else is corrupt. */
export function parseJournal(text: string, root: string): JournalRead {
    let v: SetupJournal;
    try { v = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { return { kind: 'corrupt', reason: 'the journal is not valid JSON' }; }
    if (v?.schemaVersion !== JOURNAL_SCHEMA) { return { kind: 'corrupt', reason: `unknown journal schema ${JSON.stringify(v?.schemaVersion)}` }; }
    if (!isText(v.transactionId) || !TX_RE.test(v.transactionId)) { return { kind: 'corrupt', reason: 'the journal has no valid transaction id' }; }
    if ((v.mode !== 'fresh' && v.mode !== 'import') || !STATES.includes(v.state)) { return { kind: 'corrupt', reason: 'the journal has an unknown mode or state' }; }
    if (v.mode === 'import' && (!isText(v.import?.archivePath) || !/^[0-9a-f]{64}$/.test(v.import?.expectedSha256 ?? ''))) { return { kind: 'corrupt', reason: 'the import journal has no valid archive section' }; }
    if (!isText(v.root) || v.root.toLowerCase() !== root.toLowerCase()) { return { kind: 'corrupt', reason: 'the journal belongs to another runtime folder' }; }
    const r = v.runtime;
    if (!r || !isText(r.distroName) || !isText(r.installPath) || !isText(r.installId) || typeof r.preExisting !== 'boolean') { return { kind: 'corrupt', reason: 'the journal has no valid runtime section' }; }
    // The name goes to wsl.exe (--terminate, --unregister): only a name that setup itself accepts.
    if (!DISTRO_RE.test(r.distroName)) { return { kind: 'corrupt', reason: 'the journal has an invalid distribution name' }; }
    if (!TX_RE.test(r.installId)) { return { kind: 'corrupt', reason: 'the journal has no valid install id' }; }
    if (!isOwnedInstallPath(root, r.installPath, r.distroName, v.transactionId)) { return { kind: 'corrupt', reason: 'the journal names an install folder that this setup would not have created' }; }
    if (!isText(v.tempDir) || !isOwnedTempDir(root, v.tempDir, v.transactionId)) { return { kind: 'corrupt', reason: 'the journal names a temporary folder that this setup would not have created' }; }
    if (r.guid !== undefined && !/^\{[0-9a-f-]{36}\}$/.test(r.guid)) { return { kind: 'corrupt', reason: 'the journal has an invalid registration id' }; }
    if (!Array.isArray(v.completedStages) || !v.completedStages.every(s => STAGES.includes(s)) || !Array.isArray(v.actions) || typeof v.committed !== 'boolean') {
        return { kind: 'corrupt', reason: 'the journal has invalid stage or action lists' };
    }
    return { kind: 'ok', journal: v };
}

export function readJournal(root: string): JournalRead {
    let text: string;
    try { text = fs.readFileSync(journalPath(root), 'utf8'); } catch (e) {
        return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'none' } : { kind: 'corrupt', reason: `the journal cannot be read (${(e as NodeJS.ErrnoException).code})` };
    }
    return parseJournal(text, root);
}

/** Keeps the finished journal as last-setup.json and removes the active one. */
export function archiveJournal(root: string): void {
    const file = journalPath(root);
    if (fs.existsSync(file)) { fs.renameSync(file, lastJournalPath(root)); }
    fs.rmSync(`${file}.tmp`, { force: true });
}

/** Moves an unreadable journal aside (never deletes it), so a new setup can start once its leftovers are reported. */
export function setAsideCorruptJournal(root: string, now = new Date()): string | undefined {
    const file = journalPath(root);
    if (!fs.existsSync(file)) { return undefined; }
    const aside = path.win32.join(setupDir(root), `journal.corrupt-${now.toISOString().replace(/[:.]/g, '-')}.json`);
    fs.renameSync(file, aside);
    return aside;
}

// ---- Owned paths: what cleanup may delete ----

const short = (tx: string) => tx.slice(0, 8);
export const installPathFor = (root: string, distro: string, tx: string) => path.win32.join(root, 'wsl', `${distro}-${short(tx)}`);
export const tempDirFor = (root: string, tx: string) => pathOf(root).join(setupDir(root), `tx-${tx}`);
/** A file that the transaction puts into the new install folder before `wsl --import`; its id proves who made the folder. */
export const SENTINEL = 'pebble-workbench-transaction.json';

const norm = (p: string) => trimEndOf(path.win32.normalize(p), '\\/').toLowerCase();

export function isOwnedInstallPath(root: string, p: string, distro: string, tx: string): boolean {
    return path.win32.isAbsolute(p) && norm(p) === norm(installPathFor(root, distro, tx));
}

export function isOwnedTempDir(root: string, p: string, tx: string): boolean {
    return path.win32.isAbsolute(p) && norm(p) === norm(tempDirFor(root, tx));
}

/** A real folder (no link or junction) at exactly that path. */
export function isPlainDirectory(p: string): boolean {
    try { const s = fs.lstatSync(p); return s.isDirectory() && !s.isSymbolicLink(); } catch { return false; }
}

// ---- Lock ----

export interface LockOwner { pid: number; transactionId: string; at: string }

export type LockResult = { ok: true } | { ok: false; owner?: LockOwner; reason: string };

/**
 * Takes the lock for `transactionId`. A lock left by a process that no longer runs is taken over;
 * one held by a live process (including another setup in this process) is refused.
 */
export function acquireLock(root: string, transactionId: string, pid: number, pidAlive: (pid: number) => boolean): LockResult {
    const file = lockPath(root);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const fd = fs.openSync(file, 'wx');
            try { fs.writeSync(fd, JSON.stringify({ pid, transactionId, at: new Date().toISOString() } satisfies LockOwner)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
            return { ok: true };
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'EEXIST') { return { ok: false, reason: `the setup lock cannot be created (${(e as NodeJS.ErrnoException).code})` }; }
        }
        const owner = readLock(root);
        if (owner && pidAlive(owner.pid)) { return { ok: false, owner, reason: 'another setup is running' }; }
        // The owner is gone (or the file is unreadable): a crashed setup. Its journal says what it did.
        fs.rmSync(file, { force: true });
    }
    return { ok: false, reason: 'the setup lock could not be taken' };
}

export function readLock(root: string): LockOwner | undefined {
    try {
        const v = JSON.parse(fs.readFileSync(lockPath(root), 'utf8')) as LockOwner;
        return Number.isInteger(v.pid) && typeof v.transactionId === 'string' ? v : undefined;
    } catch { return undefined; }
}

/** Releases the lock only if this transaction holds it. */
export function releaseLock(root: string, transactionId: string, pid: number): void {
    const owner = readLock(root);
    if (owner && owner.transactionId === transactionId && owner.pid === pid) { fs.rmSync(lockPath(root), { force: true }); }
}

export function processAlive(pid: number): boolean {
    try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}
