import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { BuiltSize, binaryMemory } from './app-size.js';
import type { OperationResult, PebbleProject } from './pebble.js';

/**
 * Which .pbw belongs to a project, and whether it is what the sources would build now. The record of the
 * last successful Build is kept per project outside the project, so a cloned or copied folder cannot
 * bring a record of its own. The .pbw itself is always the file that `pebble build` wrote.
 */

/** What a bundle says about itself. */
export interface PbwInfo {
    uuid?: string;
    name?: string;
    version?: string;
    /** Platforms the bundle has a build for. */
    platforms: string[];
}

/**
 * - `none`: there is no .pbw of this project.
 * - `current`: the last Build made this file and nothing it depends on has changed since.
 * - `changed`: the sources, the configuration or the SDK changed after that Build.
 * - `failed`: the last Build did not succeed; the file is from the one before.
 * - `unknown`: the file does not come from a Build of this IDE (for example `pebble build` in a terminal).
 */
export interface ArtifactStatus {
    state: 'none' | 'current' | 'changed' | 'failed' | 'unknown';
    /** One sentence for the user. */
    reason: string;
    /** Windows path of the .pbw. */
    pbw?: string;
    sha256?: string;
    size?: number;
    builtAt?: number;
    info?: PbwInfo;
}

interface BuildRecord {
    projectDir: string;
    pbw: string;
    sha256: string;
    builtAt: number;
    /** SHA-256 per build input, relative to the project. */
    inputs: Record<string, string>;
    sdk?: string;
    /** A later Build did not succeed. */
    failed?: boolean;
}

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

/** Reads the files of a ZIP archive that `wanted` selects, after checking every entry's CRC. Throws when it is not intact (or an entry unpacks beyond `maxEntry` bytes). */
export function readZip(data: Buffer, wanted: (name: string) => boolean, maxEntry?: number): { names: string[]; files: Map<string, Buffer> } {
    const end = data.lastIndexOf('PK\x05\x06', undefined, 'latin1');
    if (end < 0) { throw new Error('not a ZIP archive'); }
    const names: string[] = [], files = new Map<string, Buffer>();
    for (let i = data.readUInt16LE(end + 10), at = data.readUInt32LE(end + 16); i > 0; i--) {
        if (data.readUInt32LE(at) !== 0x02014b50) { throw new Error('damaged ZIP directory'); }
        const [method, crc, size] = [data.readUInt16LE(at + 10), data.readUInt32LE(at + 16), data.readUInt32LE(at + 20)];
        const nameLength = data.readUInt16LE(at + 28), local = data.readUInt32LE(at + 42);
        const name = data.toString('utf8', at + 46, at + 46 + nameLength);
        at += 46 + nameLength + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32);
        const start = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
        const packed = data.subarray(start, start + size);
        const content = method === 0 ? packed : method === 8 ? zlib.inflateRawSync(packed, maxEntry ? { maxOutputLength: maxEntry } : {}) : undefined;
        if (!content || zlib.crc32(content) !== crc) { throw new Error(`damaged entry ${name}`); }
        names.push(name);
        if (wanted(name)) { files.set(name, content); }
    }
    return { names, files };
}

/** Reads and checks a .pbw. Throws when it is not an intact Pebble application bundle. */
export function readPbw(data: Buffer): PbwInfo {
    const { names, files } = readZip(data, name => name === 'appinfo.json');
    const appinfo = files.get('appinfo.json');
    if (!appinfo) { throw new Error('it has no appinfo.json'); }
    const { uuid, displayName, shortName, versionLabel } = JSON.parse(appinfo.toString('utf8')) as Record<string, unknown>;
    const text = (v: unknown) => typeof v === 'string' && v ? v : undefined;
    return {
        uuid: text(uuid)?.toLowerCase(), name: text(displayName) ?? text(shortName), version: text(versionLabel),
        // A manifest at the top level is the aplite build of old SDKs (as in pebble-tool).
        platforms: names.filter(n => /^([a-z]+\/)?manifest\.json$/.test(n)).map(n => n.includes('/') ? n.split('/')[0] : 'aplite').sort(),
    };
}

/**
 * The .pbw of the project's last `pebble build`, whatever its name: the newest intact bundle in
 * <project>\build with the project's UUID. Debug bundles count only when the last build was a debug
 * build (pebble-tool's marker file).
 */
export function findPbw(dir: string, uuid?: string): string | undefined {
    const buildDir = path.win32.join(dir, 'build');
    if (!fs.existsSync(buildDir)) { return undefined; }
    const debug = fs.existsSync(path.win32.join(buildDir, '.pebble_debug'));
    return fs.readdirSync(buildDir)
        .filter(f => f.toLowerCase().endsWith('.pbw') && (debug || !f.toLowerCase().endsWith('_debug.pbw')))
        .map(f => path.win32.join(buildDir, f))
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
        .find(f => {
            if (!uuid) { return true; }
            try { return readPbw(fs.readFileSync(f)).uuid === uuid.toLowerCase(); } catch { return false; }
        });
}

/** Build results, tool state and files that no build reads. */
const NOT_INPUTS = /^(build|screenshots|compile_commands\.json)$|^\.|\.(pbw|md)$/i;

/**
 * Hashes everything a build can read. node_modules is represented by npm's own record of what is
 * installed (with integrity hashes), so edits inside an installed package are not seen.
 */
export function hashInputs(dir: string): Record<string, string> {
    const inputs: Record<string, string> = {};
    const walk = (relative: string) => {
        for (const entry of fs.readdirSync(path.win32.join(dir, relative), { withFileTypes: true })) {
            const name = relative ? `${relative}/${entry.name}` : entry.name;
            const file = path.win32.join(dir, name);
            if (relative ? /^\.|\.pbw$/i.test(entry.name) : NOT_INPUTS.test(entry.name)) { continue; }
            if (entry.name === 'node_modules') {
                const installed = path.win32.join(file, '.package-lock.json');
                inputs[name] = fs.existsSync(installed) ? sha256(fs.readFileSync(installed)) : fs.readdirSync(file).sort().join();
            } else if (entry.isDirectory()) {
                walk(name);
            } else if (entry.isFile()) {
                // A file that cannot be read must not stop a build.
                try { inputs[name] = sha256(fs.readFileSync(file)); } catch { inputs[name] = 'unreadable'; }
            }
        }
    };
    walk('');
    return inputs;
}

/** Files that differ, at most two by name. */
function describeChanges(before: Record<string, string>, after: Record<string, string>): string | undefined {
    const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(f => before[f] !== after[f]).sort();
    if (changed.length === 0) { return undefined; }
    return changed.slice(0, 2).join(', ') + (changed.length > 2 ? ` and ${changed.length - 2} more` : '');
}

/** %USERPROFILE%\.pebble-workbench\builds (see pluginFixturesPath for why not AppData). */
function recordPath(dir: string): string {
    const base = process.env.PEBBLE_WORKBENCH_DATA_DIR || path.win32.join(os.homedir(), '.pebble-workbench');
    return path.win32.join(base, 'builds', sha256(path.win32.normalize(dir).toLowerCase()).slice(0, 24) + '.json');
}

function readRecord(dir: string): BuildRecord | undefined {
    try { return JSON.parse(fs.readFileSync(recordPath(dir), 'utf8')) as BuildRecord; } catch { return undefined; }
}

/** Without a record the build only counts as `unknown`, so a failure here never fails a build. */
function writeRecord(dir: string, record: BuildRecord): void {
    try {
        fs.mkdirSync(path.win32.dirname(recordPath(dir)), { recursive: true });
        fs.writeFileSync(recordPath(dir), JSON.stringify(record));
    } catch (e) {
        console.warn(`Could not record the build of ${dir}: ${(e as Error).message}`);
    }
}

/** Records a successful Build. `inputs` are from before the build, so edits made while it ran count as changes. */
export function recordBuild(dir: string, pbw: string, inputs: Record<string, string>, sdk?: string): void {
    // The build itself installs npm packages, so what is installed is taken from after it.
    const after = hashInputs(dir);
    for (const name of ['node_modules', 'package-lock.json']) {
        if (after[name]) { inputs[name] = after[name]; }
    }
    writeRecord(dir, { projectDir: dir, pbw: path.win32.basename(pbw), sha256: sha256(fs.readFileSync(pbw)), builtAt: Date.now(), inputs, sdk });
}

/** Records that a Build did not succeed (or was cancelled); the record of the last successful one stays. */
export function recordFailedBuild(dir: string): void {
    const record = readRecord(dir);
    if (record && !record.failed) { writeRecord(dir, { ...record, failed: true }); }
}

/** Compares the project's .pbw with the last Build and the sources as they are on disk now. */
export function artifactStatus(project: PebbleProject, sdk?: string): ArtifactStatus {
    const record = readRecord(project.dir);
    const recorded = record && path.win32.join(project.dir, 'build', path.win32.basename(record.pbw));
    const pbw = recorded && fs.existsSync(recorded) ? recorded : findPbw(project.dir, project.app?.uuid);
    if (!pbw) { return { state: 'none', reason: 'This project has no build yet.' }; }
    const data = fs.readFileSync(pbw);
    let info: PbwInfo;
    try {
        info = readPbw(data);
    } catch (e) {
        return { state: 'none', reason: `${path.win32.basename(pbw)} is not a usable Pebble bundle (${(e as Error).message}).` };
    }
    const found = { pbw, sha256: sha256(data), size: data.length, info };
    if (!record || found.sha256 !== record.sha256) {
        return { ...found, state: 'unknown', builtAt: fs.statSync(pbw).mtimeMs, reason: 'This file was not made by Build in Pebble Workbench, so it may not match the sources.' };
    }
    const built = { ...found, builtAt: record.builtAt };
    if (record.failed) { return { ...built, state: 'failed', reason: 'The last build did not succeed. This file is from the build before it.' }; }
    const changes = describeChanges(record.inputs, hashInputs(project.dir));
    if (changes) { return { ...built, state: 'changed', reason: `Changed since the last build: ${changes}.` }; }
    if (record.sdk && sdk && record.sdk !== sdk) { return { ...built, state: 'changed', reason: `Built with SDK ${record.sdk}; SDK ${sdk} is active now.` }; }
    return { ...built, state: 'current', reason: 'The build is up to date.' };
}

/**
 * Whether a source file (Windows path in the project) differs from what this .pbw was built from. Without a
 * record of that build its time decides: the file is newer than `built`, a file the build wrote.
 */
export function sourceChanged(dir: string, pbwSha256: string, file: string, built: string): boolean {
    const record = readRecord(dir);
    const before = record?.sha256 === pbwSha256 ? record.inputs[path.win32.relative(dir, file).replace(/\\/g, '/')] : undefined;
    try {
        return before ? sha256(fs.readFileSync(file)) !== before : fs.statSync(file).mtimeMs > fs.statSync(built).mtimeMs;
    } catch { return true; }
}

/**
 * What the last Build of this IDE takes on each platform. Nothing for a build that failed, came from elsewhere or no
 * longer fits the sources; `justBuilt`: edits since the build started do not matter. Only a C app has its memory in
 * its binaries: an Alloy app's is a small stub that starts the JavaScript in its resources, and a package or plugin has none.
 */
export function builtSizes(project: PebbleProject, sdk: string | undefined, justBuilt: boolean): BuiltSize[] {
    if (project.projectType === 'package' || project.projectType === 'plugin') { return []; }
    const { state, pbw } = artifactStatus(project, sdk);
    if (!pbw || !(state === 'current' || (justBuilt && state === 'changed'))) { return []; }
    const { files } = readZip(fs.readFileSync(pbw), name => /^[a-z]+\/(pebble-(app|worker)\.bin|app_resources\.pbpack)$/.test(name));
    const native = project.projectType === undefined || project.projectType === 'native';
    const memory = (platform: string, name: string) => {
        const elf = path.win32.join(project.dir, 'build', platform, `${name}.elf`), bin = files.get(`${platform}/${name}.bin`);
        return native && bin && fs.existsSync(elf) ? binaryMemory(bin, fs.readFileSync(elf)) : undefined;
    };
    return [...new Set([...files.keys()].map(name => name.split('/')[0]))].sort().map(platform => ({
        platform, memory: memory(platform, 'pebble-app'), worker: memory(platform, 'pebble-worker'), resources: files.get(`${platform}/app_resources.pbpack`)?.length,
    }));
}

export interface ArtifactChoice {
    /** The file the user was shown. */
    sha256: string;
    /** The user was told that it may not match the sources and wants it anyway. */
    acceptOutdated?: boolean;
}

/** The chosen .pbw, if it is still the file the user decided about. */
export function chosenArtifact(project: PebbleProject, choice: ArtifactChoice, sdk?: string): { pbw?: string; error?: string } {
    const status = artifactStatus(project, sdk);
    if (!status.pbw) { return { error: `The built file is gone. ${status.reason}` }; }
    if (status.sha256 !== choice.sha256) { return { error: 'The built file has changed in the meantime.' }; }
    if (status.state !== 'current' && !choice.acceptOutdated) { return { error: status.reason }; }
    return { pbw: status.pbw };
}

const COPY_ERRORS: Record<string, string> = {
    EACCES: 'Windows does not allow writing there', EPERM: 'Windows does not allow writing there', EROFS: 'the drive is read-only',
    EBUSY: 'the file is in use by another program', ENOSPC: 'the drive is full', ENOENT: 'the folder does not exist', EISDIR: 'a folder has that name',
};

/** Copies the chosen .pbw byte for byte. The destination is replaced only once the copy is complete and equal. */
export function exportPbw(project: PebbleProject, destination: string, choice: ArtifactChoice, sdk?: string): OperationResult {
    const fail = (message: string, action?: string): OperationResult => ({ ok: false, diagnostics: [{ severity: 'error', message, action }] });
    if (!path.win32.isAbsolute(destination) || !/\.pbw$/i.test(destination)) { return fail(`Choose a file name that ends in .pbw (got ${destination}).`); }
    const { pbw, error } = chosenArtifact(project, choice, sdk);
    if (!pbw) { return fail(`Nothing was exported. ${error}`, 'Build the project, then export again.'); }
    if (path.win32.normalize(destination).toLowerCase() === path.win32.normalize(pbw).toLowerCase()) { return fail('That is the built file itself.', 'Choose another place.'); }
    const part = `${destination}.${process.pid}.part`;
    try {
        fs.copyFileSync(pbw, part);
        if (sha256(fs.readFileSync(part)) !== choice.sha256) { throw new Error('the copy differs from the built file'); }
        fs.renameSync(part, destination);
        return { ok: true, diagnostics: [], pbw: destination };
    } catch (e) {
        const { code, message } = e as NodeJS.ErrnoException;
        return fail(`Could not export to ${destination}: ${COPY_ERRORS[code ?? ''] ?? message}.`, 'Choose another place, or close the program that uses the file.');
    } finally {
        fs.rmSync(part, { force: true });
    }
}
