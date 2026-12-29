import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ArchiveError, ArchiveFormat, ArchiveProblemCode, archiveFacts, chooseUser, loginUsers, parsePasswd, prepareTar, scanTar } from './runtime-archive.js';
import { CHECKS, CheckReport, FUNCTIONAL_IDS, CheckRequest, CheckRow, userNameProblem } from './runtime-check.js';
import { DISTRO_RE, RuntimeChoice, runtimeConfigPath, runtimeRoot, saveRuntimeChoice } from './runtime-config.js';
import { DiscoveryHost, Marker, ValidationRecord, WslDiscovery, WslRegistration, discoverWsl, discoveryHost, readMarker, runtimeId, samePath, saveValidation, validationFingerprint, validationPath } from './runtime-discovery.js';
import { DownloadError, Transport, downloadVerified, httpsTransport, sha256File } from './runtime-download.js';
import { AptProgress, RowProgress, SdkDownloadProgress, StepProgress } from './runtime-setup-progress.js';
import { redactEvidence, validateRuntime } from './runtime-functional.js';
import * as J from './runtime-setup-journal.js';
import { SetupJournal, SetupStageId } from './runtime-setup-journal.js';
import { ExistingDistro, ManifestPins, ManualInstructions, MissingTool, describeDistros, manualInstructions, missingTools } from './runtime-existing.js';
import { VIRTUALIZATION_HELP, VirtualizationFacts, VirtualizationResult, judgeVirtualization, readVirtualization } from './virtualization.js';
import { buildWslArgs, managedRuntime, startProcess, wslExePath } from './wsl.js';

/**
 * Runtime Setup, fresh mode (RT02): download the pinned Ubuntu Base, verify it, import it as a new WSL 2
 * distribution, provision it with runtime/scripts/provision.sh, validate it with the shared validator, and
 * only then commit it as the runtime in use. It is a state machine in the backend; the renderer only gets
 * snapshots and events and can never set Ready.
 *
 * Every side effect is journaled first (runtime-setup-journal.ts). Cancellation is cooperative. A rollback
 * terminates and unregisters only a distribution that this transaction created and has not committed, and
 * only after its identity was proven right before the command: the registration's install folder is the
 * one this transaction created, that folder holds this transaction's sentinel, the registry id is the one
 * seen after the import, and the in-distro marker (if any) is this installation's. Any doubt and nothing is
 * destroyed; what remains is reported. Existing distributions, the default distribution, .wslconfig and WSL
 * itself are never touched. An interrupted setup is never resumed: the next launch offers to clean it up.
 *
 * Two more modes (RT03) use the same machinery. Import: a local .tar, .tar.gz or .tar.xz that the user chose, saw the
 * SHA-256 of and explicitly trusted becomes a new distribution through the same journal, identity checks and rollback;
 * the archive is only read, its own ownership marker is provenance and never proof, and the host record and the marker
 * that are written belong to the new installation. Existing: a distribution that Pebble Workbench did not create is
 * looked at read-only, validated by the shared validator and, if it passes, selected; nothing in it is installed,
 * configured, stopped or removed, and a failed validation comes back as the list of what is missing and the commands
 * the user can run themselves.
 */

/** `note`: what to expect, said up front for a step that can take minutes (from measured runs). */
export interface StageDefinition { id: SetupStageId; label: string; note?: string }

const NOTE = {
    apt: "Downloads about 280 MB of Ubuntu packages and installs them. This can take 10–20 minutes on a slow connection (14 minutes on a measured run).",
    tools: "Downloads about 300 MB: pebble-tool, the SDK and its compiler and emulator. Usually 2–5 minutes (under 2 on a measured run), longer on a slow connection.",
    validate: "Builds a sample app and starts the emulator: about a minute.",
    archive: "A large archive takes a few minutes to read and unpack (about 1.5 minutes for 536 MB on a measured run).",
};

export const FRESH_STAGES: StageDefinition[] = [
    { id: 'preflight', label: 'Check Windows and WSL' },
    { id: 'download', label: 'Download and verify Ubuntu Base' },
    { id: 'import', label: 'Register the new distribution' },
    { id: 'marker', label: 'Mark it as Pebble Workbench\'s' },
    { id: 'system-packages', label: 'Install system packages', note: NOTE.apt },
    { id: 'user-setup', label: 'Create the pebble user and settings' },
    { id: 'pebble-tools', label: 'Install the Pebble tool and SDK', note: NOTE.tools },
    { id: 'restart', label: 'Apply the distribution settings' },
    { id: 'validate', label: 'Check the tools, build and emulator', note: NOTE.validate },
    { id: 'commit', label: 'Use the new runtime' },
];

export const IMPORT_STAGES: StageDefinition[] = [
    { id: 'preflight', label: 'Check Windows, WSL and the archive file' },
    { id: 'archive', label: 'Read the archive and check its SHA-256', note: NOTE.archive },
    { id: 'inspect', label: 'Check that it is a Linux root file system' },
    { id: 'import', label: 'Register the new distribution' },
    { id: 'marker', label: 'Give it its own Pebble Workbench identity' },
    { id: 'validate', label: 'Check the tools, build and emulator', note: NOTE.validate },
    { id: 'commit', label: 'Use the new runtime' },
];

export const EXISTING_STAGES: StageDefinition[] = [
    { id: 'preflight', label: 'Check Windows and WSL' },
    { id: 'inspect', label: 'Look at the distribution and its users' },
    { id: 'validate', label: 'Check the tools, build and emulator', note: NOTE.validate },
    { id: 'commit', label: 'Use this runtime' },
];

/** A native runtime (native-setup.ts): only what is missing gets installed. */
export const NATIVE_STAGES: StageDefinition[] = [
    { id: 'preflight', label: 'Check this computer' },
    { id: 'uv', label: 'Install uv' },
    { id: 'pebble-tool', label: 'Install the Pebble tool' },
    { id: 'sdk', label: 'Install the Pebble SDK', note: 'Downloads about 240 MB: the SDK with its compiler and emulator. Usually 2–5 minutes, longer on a slow connection.' },
    { id: 'validate', label: 'Check the tools, build and emulator', note: NOTE.validate },
];

export type SetupMode = 'fresh' | 'import' | 'existing' | 'native';

export const STAGES_BY_MODE: Record<SetupMode, StageDefinition[]> = { fresh: FRESH_STAGES, import: IMPORT_STAGES, existing: EXISTING_STAGES, native: NATIVE_STAGES };

export type StageState = 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'cancelled';

export interface StageView {
    id: SetupStageId;
    label: string;
    state: StageState;
    message?: string;
    /** What to expect, shown before and while the step runs (a step that can take minutes). */
    note?: string;
    /** A measured transfer. */
    bytes?: number;
    total?: number;
    bytesPerSecond?: number;
    /** 0..1 of a step that reports its own progress (apt's status, the validator's rows), when it is not a transfer. */
    fraction?: number;
    /** Seconds left, estimated from the progress so far; absent while there is no estimate. */
    etaSeconds?: number;
    /** The latest output line of the running command, for a step without an estimate. */
    lastLine?: string;
    startedAt?: string;
    endedAt?: string;
}

export type SetupState = 'idle' | 'discovering' | 'prerequisites' | 'acquiring' | 'importing' | 'provisioning' | 'validating' | 'committing' | 'ready'
    | 'failed' | 'cancelling' | 'rolling-back' | 'cancelled' | 'cleanup-incomplete' | 'interrupted';

/** The states in which no setup runs (one may still need recovery). */
const SETTLED: readonly SetupState[] = ['idle', 'ready', 'failed', 'cancelled', 'cleanup-incomplete', 'interrupted'];
/** A setup is running now: it will set the runtime when it is ready, so nothing else may set it meanwhile. */
export const setupRunning = (snapshot: { transactionId?: string; state: SetupState }): boolean => !!snapshot.transactionId && !SETTLED.includes(snapshot.state);

export type FailureCode = 'unsupported-host' | 'wsl-missing' | 'wsl-unusable' | 'low-disk' | 'name-collision' | 'path-conflict' | 'network' | 'checksum' | 'download'
    | 'import-failed' | 'provision-failed' | 'restart-failed' | 'validation-failed' | 'commit-failed' | 'ownership-doubt' | 'busy' | 'interrupted-setup' | 'internal'
    // Local archive import
    | 'invalid-request' | 'trust-required' | 'archive-unreadable' | 'archive-unsupported' | 'archive-corrupt' | 'archive-too-large' | 'archive-unsafe' | 'archive-changed'
    | 'not-rootfs' | 'wrong-architecture' | 'no-user' | 'user-choice' | 'marker-failed'
    // Existing distribution
    | 'distro-unavailable';

/** The other ways to get a runtime when this one failed: what RT04's failure screen offers. A mode never offers itself. */
export type SetupFallback = 'fresh' | 'local-archive' | 'existing-distro';

export interface SetupFailure {
    code: FailureCode;
    stage?: SetupStageId;
    message: string;
    /** A few redacted lines (log tail, failing checks). */
    detail?: string[];
    /** Trying again can help (not for a missing WSL or an unsupported PC). */
    retryable: boolean;
    /** Something this setup created is still there; `recover` cleans it up. */
    cleanupNeeded: boolean;
    links?: { label: string; url: string }[];
    fallbacks: SetupFallback[];
    /** Checking again after the user changed something helps (an existing distribution that lacked tools). */
    rescan?: boolean;
    /** The user has to pick one of these and start again. */
    choices?: { kind: 'user'; users: { name: string; home: string }[] };
}

/** What the user is shown about a local archive, before and during an import. The digest is the one that consent is bound to. */
export interface ArchiveSummary {
    file: string;
    name: string;
    bytes?: number;
    sha256: string;
    format?: ArchiveFormat;
    origin: 'local-unverified';
    /** Size of the unpacked tar. */
    tarBytes?: number;
    os?: string;
    architecture?: string;
    /** Accounts the archive offers to develop as. */
    users?: string[];
    user?: string;
    home?: string;
    warnings: string[];
    /** The archive carried an ownership marker; recorded as provenance, never trusted. */
    markerInArchive?: boolean;
}

export interface ExistingSummary {
    distroName: string;
    user?: string;
    home?: string;
    /** Its own default user is root; a non-root account is used regardless. */
    defaultUserIsRoot?: boolean;
    users?: { name: string; home: string; isDefault: boolean }[];
    /** What did not pass, and the manual steps from the manifest. Nothing here is run by Pebble Workbench. */
    missing: MissingTool[];
    manual?: ManualInstructions;
}

export interface CleanupReport {
    ok: boolean;
    removed: string[];
    /** What is still there and why; never claimed removed. */
    remaining: string[];
    notes: string[];
}

export type RecoveryAction = 'clean-up' | 'clean-up-and-restart' | 'finish';

export interface InterruptedSetup {
    transactionId?: string;
    /** The journal could not be used: why. Nothing is removed automatically then. */
    corrupt?: string;
    journalState?: string;
    lastStage?: SetupStageId;
    distroName?: string;
    createdAt?: string;
    lastError?: { code: string; message: string; stage?: string };
    offers: RecoveryAction[];
}

export interface SetupMetrics {
    startedAt: string;
    elapsedMs?: number;
    downloadBytes?: number;
    fromCache?: boolean;
    stageMs: Partial<Record<SetupStageId, number>>;
}

export interface SetupSnapshot {
    transactionId?: string;
    mode: SetupMode;
    state: SetupState;
    distroName: string;
    stages: StageView[];
    /** The last lines of the setup log, redacted. */
    log: string[];
    seq: number;
    failure?: SetupFailure;
    cleanup?: CleanupReport;
    interrupted?: InterruptedSetup;
    /** Another process (or window) holds the setup lock. */
    busyElsewhere?: boolean;
    validation?: { id: string; label?: string; status: string; required: boolean; detail: string }[];
    /** The pebble-tool and SDK versions that the validator found in the runtime (fresh setup installs the latest). */
    installed?: { pebbleTool?: string; sdk?: string };
    metrics?: SetupMetrics;
    archive?: ArchiveSummary;
    existing?: ExistingSummary;
}

export type SetupEvent = { transactionId: string; seq: number; at: string } & (
    | { kind: 'state'; state: SetupState; failure?: SetupFailure; cleanup?: CleanupReport }
    | { kind: 'stage'; stage: StageView }
    | { kind: 'log'; line: string });

type EventBody = SetupEvent extends infer E ? (E extends unknown ? Omit<E, 'transactionId' | 'seq' | 'at'> : never) : never;

/** Something the user has to say before an existing distribution is looked at. Nothing was started. */
export type SetupNeeds = { kind: 'start-consent'; distroName: string; message: string };

export interface SetupResult { ok: boolean; transactionId?: string; failure?: SetupFailure; reason?: string; needs?: SetupNeeds }

/** Importing a local archive. `trust` must be true (the user's explicit consent) and `expectedSha256` is the digest they were shown. */
export interface ImportRequest {
    archivePath: string;
    expectedSha256: string;
    trust: boolean;
    /** Default: the managed runtime's name. A name that exists is refused, never replaced. */
    distroName?: string;
    /** When the archive has several login users and none is `pebble`. */
    user?: string;
}

/** Using a distribution that already exists. `allowStart` is consent to start it if it is stopped. */
export interface ExistingRequest {
    distroName: string;
    user?: string;
    allowStart: boolean;
}

export interface ExistingList { distributions: ExistingDistro[]; error?: string }

/** One line of the read-only preflight that the wizard shows before anything is started. */
export interface PreflightCheck { id: 'cpu' | 'wsl' | 'virtualization' | 'disk' | 'name'; label: string; state: 'ok' | 'warn' | 'fail'; detail: string }

/**
 * What the fresh setup would find right now, from reads only (the architecture, `wsl --version`, the registry, free space).
 * The estimates are the manifest's measurements, labelled as such; nothing here changes anything.
 */
export interface SetupPreflight {
    checks: PreflightCheck[];
    /** The fresh setup's own preflight would pass. */
    ready: boolean;
    wsl: 'ok' | 'missing' | 'unusable';
    /** Microsoft's manual steps, for a missing or unusable WSL and for virtualization that is off. */
    links: { label: string; url: string }[];
    distroName: string;
    /** Where the new distribution's disk goes (fixed in this release). */
    storage?: string;
    freeBytes?: number;
    needBytes: number;
    /** Measured on a reference run; the SDK's npm packages are not in it. */
    downloadBytes?: number;
    /** Disk image size of the finished runtime on that run. */
    diskBytes?: number;
    nameInUse: boolean;
    /** Only for a native runtime: what it has, and what its setup would install. The checks above are then empty. */
    native?: NativePlan;
}

/** What the setup of a native runtime would do, from reads only. The user sees it before anything is installed or removed. */
export interface NativePlan {
    rows: CheckRow[];
    /** The pinned uv release to download; absent when uv is there or pebble-tool and an SDK are. */
    uv?: { version: string; url: string; sha256: string; bytes?: number; folder: string };
    installTool: boolean;
    /** `latest`, or the version of an incomplete active SDK; absent when an SDK can be used. */
    installSdk?: string;
    /** SDKs whose files are incomplete; one of these is removed when it is installed again. */
    incomplete: string[];
    /** What is installed already and stays as it is. */
    kept: string[];
    /** Where SDKs are. */
    sdkFolder: string;
}

type Run = { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; cancelled?: boolean };

/** Everything that reaches outside the process. The real one is `setupHost()`; tests use a stand-in. */
export interface SetupHost {
    pid: number;
    pidAlive(pid: number): boolean;
    /** The PC's native architecture (not the process's): AMD64, ARM64, ... */
    nativeArchitecture(): Promise<string | undefined>;
    /** What Windows says about virtualization; reads only. */
    virtualization(): Promise<VirtualizationFacts>;
    wslInstalled(): boolean;
    wsl(args: string[], options?: { timeoutMs?: number; signal?: AbortSignal; onOutput?(text: string): void }): Promise<Run>;
    registry(): Promise<string>;
    freeBytes(dir: string): Promise<number>;
    transport: Transport;
    sleep(ms: number): Promise<void>;
    /** The shared validator (static and functional) for the managed runtime or a named distribution and user. */
    validate(request: CheckRequest, signal: AbortSignal, onRow: (row: CheckRow) => void): Promise<CheckReport>;
}

const ENV_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment';

export const setupHost = (): SetupHost => ({
    pid: process.pid,
    pidAlive: J.processAlive,
    nativeArchitecture: async () => {
        // The machine's value, not this process's (an x64 process on ARM64 Windows sees AMD64 in its own environment).
        const reg = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe');
        const r = await startProcess(reg, ['query', ENV_KEY, '/v', 'PROCESSOR_ARCHITECTURE'], { timeoutMs: 15_000 }).result.catch(() => undefined);
        return /PROCESSOR_ARCHITECTURE\s+REG_\w+\s+(\S+)/.exec(r?.stdout ?? '')?.[1];
    },
    virtualization: readVirtualization,
    wslInstalled: () => fs.existsSync(wslExePath()),
    wsl: (args, o = {}) => startProcess(wslExePath(), args, { timeoutMs: o.timeoutMs, signal: o.signal, maxOutputBytes: 256 * 1024, onOutput: o.onOutput && (text => o.onOutput!(text)) }).result,
    registry: discoveryHost().registry,
    freeBytes: async dir => {
        let d = dir;
        while (!fs.existsSync(d) && path.dirname(d) !== d) { d = path.dirname(d); }
        const s = await fs.promises.statfs(d);
        return s.bavail * s.bsize;
    },
    transport: httpsTransport,
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    validate: (request, signal, onRow) => validateRuntime(request, { signal, onRow }),
});

export interface SetupOptions {
    host?: SetupHost;
    /** The runtime root (runtimeRoot()). */
    root?: string;
    /** The folder that contains runtime/runtime-manifest.json and runtime/scripts/provision.sh. */
    resources?: string;
    /** runtime.json (runtimeConfigPath()) and the stored validation result (validationPath()). */
    configFile?: string;
    validationFile?: string;
    /** Free space needed on the runtime root's drive before each large phase (default 10 GiB, as create-runtime.ps1). */
    minFreeBytes?: number;
    onEvent?(event: SetupEvent): void;
}

const WSL_INSTALL = { label: 'Install WSL (Microsoft)', url: 'https://learn.microsoft.com/windows/wsl/install' };
const WSL_TROUBLE = { label: 'Troubleshooting WSL (Microsoft)', url: 'https://learn.microsoft.com/windows/wsl/troubleshooting' };
const FALLBACKS_BY_MODE: Record<SetupMode, SetupFallback[]> = { fresh: ['local-archive', 'existing-distro'], import: ['fresh', 'existing-distro'], existing: ['fresh', 'local-archive'], native: [] };

const ARCHIVE_FAILURE: Record<ArchiveProblemCode, FailureCode> = {
    unreadable: 'archive-unreadable', 'not-a-file': 'archive-unreadable', empty: 'archive-unreadable', 'unsupported-format': 'archive-unsupported', corrupt: 'archive-corrupt',
    truncated: 'archive-corrupt', 'too-large': 'archive-too-large', 'not-rootfs': 'not-rootfs', 'wrong-architecture': 'wrong-architecture', 'unsafe-path': 'archive-unsafe', changed: 'archive-changed',
};

/**
 * Writes the ownership marker in the new distribution. Only this fixed text and three validated words (the name, a uuid
 * and a time) reach it; the quotes of the JSON are octal escapes (\042) because arguments never contain a double quote.
 */
const MARKER_SCRIPT = 'set -e; umask 022; mkdir -p /etc/pebble-workbench; '
    + 'printf \'{\\n  \\042owner\\042: \\042pebble-workbench\\042,\\n  \\042distro\\042: \\042%s\\042,\\n  \\042installId\\042: \\042%s\\042,\\n  \\042createdUtc\\042: \\042%s\\042,\\n  \\042origin\\042: \\042local-archive\\042\\n}\\n\' $1 $2 $3 > /etc/pebble-workbench/owner.json';


export class SetupError extends Error {
    constructor(readonly code: FailureCode, message: string, readonly detail?: string[], readonly links?: { label: string; url: string }[], readonly choices?: SetupFailure['choices']) { super(message); }
}
export class Cancelled extends Error { constructor() { super('cancelled'); } }

interface Manifest {
    provisionRevision: number;
    base: { url: string; sha256: string };
    apt: { packages: string[] };
    uv: { version: string; url: string; sha256: string; sizeBytes?: number };
    python: { executable: string };
    /** "latest" or a version; never older than the minimum. */
    pebbleTool: { version: string; minimumVersion: string };
    sdk: { version: string; minimumVersion: string; registry: string };
    measurements?: { downloads?: { measuredTotalMB?: number }; host?: { vhdxOnDisk?: number } };
}

/** provision.sh's `==> ` lines, mapped to stages in the order the script runs them. */
const PROVISION_STEPS: [RegExp, SetupStageId][] = [
    [/^Ownership marker/, 'marker'],
    [/^APT/, 'system-packages'],
    [/^User /, 'user-setup'],
    [/^\/etc\/wsl\.conf/, 'user-setup'],
    [/^(uv |pebble-tool|Pebble SDK|Cleaning|Provisioning complete)/, 'pebble-tools'],
];
const PROVISION_STAGES: SetupStageId[] = ['marker', 'system-packages', 'user-setup', 'pebble-tools'];

const STATE_OF: Record<SetupStageId, SetupState> = {
    preflight: 'prerequisites', download: 'acquiring', archive: 'acquiring', inspect: 'acquiring', import: 'importing', marker: 'provisioning', 'system-packages': 'provisioning',
    'user-setup': 'provisioning', 'pebble-tools': 'provisioning', uv: 'provisioning', 'pebble-tool': 'provisioning', sdk: 'provisioning', restart: 'provisioning', validate: 'validating', commit: 'committing',
};

/** A source checkout: the nearest folder above this module (packages/pebble-core/lib, or the bundled backend) with the runtime manifest. */
function checkoutRoot(): string {
    let dir = __dirname;
    for (let i = 0; i < 6; i++) {
        if (fs.existsSync(path.join(dir, 'runtime', 'runtime-manifest.json'))) { return dir; }
        dir = path.dirname(dir);
    }
    return path.resolve(__dirname, '..', '..', '..');
}

export const GiB = 1024 ** 3;
const now = () => new Date().toISOString();
const clip = (s: string, n = 400) => s.length > n ? `${s.slice(0, n - 1)}…` : s;
const tail = (lines: string[], n = 20) => lines.slice(-n);

export class RuntimeSetup {
    readonly host: SetupHost;
    readonly root?: string;
    readonly distroName: string;
    protected readonly resources: string;
    protected readonly configFile: string;
    protected readonly validationFile: string;
    protected readonly minFreeBytes: number;
    protected readonly listeners = new Set<(e: SetupEvent) => void>();

    protected snap: SetupSnapshot;
    protected journal?: SetupJournal;
    protected controller?: AbortController;
    protected cancelRequested = false;
    protected busy = false;
    protected done?: Promise<SetupSnapshot>;
    protected report?: CheckReport;
    protected tar?: string;
    protected stageStarted = new Map<SetupStageId, number>();
    protected mode: SetupMode = 'fresh';
    /** The distribution this operation is about (the managed one unless an import names another). */
    protected targetName = '';
    protected activeTx?: string;
    protected currentStage?: SetupStageId;
    /** Free space the next phase needs, when it is not the fresh setup's fixed minimum. */
    protected needBytes?: number;
    /** Existing mode: what was found and chosen, for the stages that follow. */
    protected existing?: { reg: WslRegistration; user?: string; home?: string; record?: ValidationRecord };

    constructor(options: SetupOptions = {}) {
        this.host = options.host ?? setupHost();
        this.root = options.root ?? runtimeRoot();
        this.distroName = managedRuntime().distribution;
        this.resources = options.resources ?? process.env.PEBBLE_WORKBENCH_RESOURCES ?? checkoutRoot();
        this.configFile = options.configFile ?? runtimeConfigPath();
        this.validationFile = options.validationFile ?? validationPath(this.configFile);
        this.minFreeBytes = options.minFreeBytes ?? 10 * GiB;
        if (options.onEvent) { this.listeners.add(options.onEvent); }
        this.targetName = this.distroName;
        this.snap = this.emptySnapshot('idle');
    }

    onEvent(listener: (e: SetupEvent) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    snapshot(): SetupSnapshot { return structuredClone(this.snap); }

    /** Settles when the running transaction (or recovery) has finished; for tests and the live check. */
    whenDone(): Promise<SetupSnapshot> { return this.done ?? Promise.resolve(this.snapshot()); }

    // ---- Public operations (the backend exposes exactly these) ----

    /** What there is to show at launch: a running setup, one held by another process, or an interrupted one. Changes nothing. */
    inspect(): SetupSnapshot {
        if (this.busy || !this.root) { return this.snapshot(); }
        const lock = J.readLock(this.root);
        if (lock && this.host.pidAlive(lock.pid)) {
            return { ...this.snapshot(), busyElsewhere: true };
        }
        const read = J.readJournal(this.root);
        if (read.kind === 'none') {
            return this.snap.state === 'interrupted' ? { ...this.emptySnapshot('idle'), seq: this.snap.seq } : this.snapshot();
        }
        if (read.kind === 'corrupt') {
            this.snap = { ...this.emptySnapshot('interrupted'), seq: this.snap.seq, interrupted: { corrupt: read.reason, offers: ['clean-up'] } };
            return this.snapshot();
        }
        const j = read.journal;
        // A setup of this process that failed keeps its failure; anything else found on disk is an interrupted one.
        if (this.snap.transactionId === j.transactionId && this.snap.state === 'failed') { return this.snapshot(); }
        this.mode = j.mode;
        const stages = STAGES_BY_MODE[j.mode].map(s => ({ ...s, state: (j.completedStages.includes(s.id) ? 'succeeded' : s.id === j.currentStage ? 'failed' : 'pending') as StageState }));
        this.snap = {
            ...this.emptySnapshot('interrupted'), seq: this.snap.seq, transactionId: j.transactionId, stages, distroName: j.runtime.distroName,
            interrupted: {
                transactionId: j.transactionId, journalState: j.state, lastStage: j.currentStage, distroName: j.runtime.distroName, createdAt: j.createdAt, lastError: j.lastError,
                offers: j.state === 'committing' && j.validation?.ready ? ['finish'] : j.mode === 'fresh' ? ['clean-up', 'clean-up-and-restart'] : ['clean-up'],
            },
        };
        return this.snapshot();
    }

    // ---- Starting ----

    /** Starts a fresh setup. It returns once the transaction is journaled; progress arrives as events. */
    async startFresh(): Promise<SetupResult> {
        return this.begin('fresh', this.distroName, undefined, () => this.runFresh());
    }

    /**
     * Imports a local archive as a new distribution. The consent is checked before anything is read: `trust` must be
     * true and `expectedSha256` is the digest the user was shown, which the single pass over the file must reproduce.
     */
    async startImport(request: ImportRequest): Promise<SetupResult> {
        const refuse = (code: FailureCode, message: string): SetupResult => ({ ok: false, failure: this.failureOf(new SetupError(code, message), 'import') });
        if (request?.trust !== true) {
            return refuse('trust-required', 'A Linux archive can contain programs that run inside the new environment, and WSL is not a security sandbox. Confirm that you trust this archive before it is imported.');
        }
        const archivePath = request.archivePath;
        if (typeof archivePath !== 'string' || !path.win32.isAbsolute(archivePath) || /[\0\r\n]/.test(archivePath)) { return refuse('invalid-request', 'The archive path must be a full Windows path.'); }
        if (typeof request.expectedSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(request.expectedSha256)) { return refuse('invalid-request', 'The SHA-256 that the user approved is missing.'); }
        const name = request.distroName ?? managedRuntime().distribution;
        if (typeof name !== 'string' || !DISTRO_RE.test(name)) { return refuse('invalid-request', `${JSON.stringify(name)} is not a usable distribution name (letters, digits, ".", "_" and "-"; at most 64 characters).`); }
        if (request.user !== undefined && (typeof request.user !== 'string' || userNameProblem(request.user))) { return refuse('invalid-request', 'The Linux user name is not valid (root cannot be used).'); }
        const user = request.user;
        return this.begin('import', name, { archivePath: path.win32.normalize(archivePath), expectedSha256: request.expectedSha256.toLowerCase() }, () => this.runImport(user));
    }

    /** The wizard's system-requirements page: read-only, never throws, safe to repeat ("Check again"). */
    async preflightInfo(): Promise<SetupPreflight> {
        const checks: PreflightCheck[] = [];
        const links: { label: string; url: string }[] = [];
        const needBytes = this.needBytes ?? this.minFreeBytes;
        const out: SetupPreflight = { checks, ready: false, wsl: 'ok', links, distroName: this.distroName, storage: this.root, needBytes, nameInUse: false };
        const arch = (await this.host.nativeArchitecture().catch(() => undefined))?.toUpperCase();
        checks.push(arch === 'AMD64' ? { id: 'cpu', label: 'Processor', state: 'ok', detail: 'x64 (AMD64)' }
            : { id: 'cpu', label: 'Processor', state: 'fail', detail: arch ? `${arch}: the runtime needs an x64 (AMD64) PC.` : 'The architecture could not be determined; the runtime needs an x64 (AMD64) PC.' });
        const facts = this.host.virtualization().catch(() => undefined);
        let discovery: WslDiscovery | undefined;
        if (!this.host.wslInstalled()) {
            out.wsl = 'missing';
            links.push(WSL_INSTALL);
            checks.push({ id: 'wsl', label: 'WSL 2', state: 'fail', detail: 'WSL is not installed.' });
        } else {
            const version = await this.host.wsl(['--version'], { timeoutMs: 30_000 }).catch(() => undefined);
            if (!version || version.exitCode !== 0) {
                out.wsl = 'unusable';
                links.push(WSL_INSTALL, WSL_TROUBLE);
                checks.push({ id: 'wsl', label: 'WSL 2', state: 'fail', detail: 'WSL did not answer "wsl --version". The Microsoft Store version of WSL is needed.' });
            } else {
                discovery = await discoverWsl(this.discoveryHost()).catch(() => undefined);
                const first = this.lines(version)[0] ?? 'WSL answers';
                checks.push(discovery && !discovery.error ? { id: 'wsl', label: 'WSL 2', state: 'ok', detail: first }
                    : { id: 'wsl', label: 'WSL 2', state: 'fail', detail: `WSL cannot list its distributions${discovery?.error ? `: ${discovery.error}` : '.'}` });
                if (!discovery || discovery.error) { out.wsl = 'unusable'; links.push(WSL_TROUBLE); }
            }
        }
        const virtualization = this.judgeVirtualization(await facts, out.wsl === 'ok', discovery);
        checks.push({ id: 'virtualization', label: 'Virtualization', ...virtualization });
        if (virtualization.state !== 'ok') { links.push(VIRTUALIZATION_HELP); }
        const same = discovery?.distributions.find(d => d.name.toLowerCase() === this.distroName.toLowerCase());
        out.nameInUse = !!same;
        checks.push(same ? { id: 'name', label: 'Distribution name', state: 'fail', detail: `A distribution named ${same.name} already exists. Setup never replaces it: use it as an existing distribution, or remove it yourself first.` }
            : { id: 'name', label: 'Distribution name', state: 'ok', detail: `${this.distroName} is free` });
        let free: number | undefined;
        try { free = this.root ? await this.host.freeBytes(this.root) : undefined; } catch { free = undefined; }
        out.freeBytes = free;
        checks.push(free === undefined ? { id: 'disk', label: 'Free disk space', state: 'warn', detail: 'Could not be measured; setup checks again before it downloads.' }
            : free < needBytes ? { id: 'disk', label: 'Free disk space', state: 'fail', detail: `${(free / GiB).toFixed(1)} GB free; setup needs at least ${(needBytes / GiB).toFixed(1)} GB.` }
                : { id: 'disk', label: 'Free disk space', state: 'ok', detail: `${(free / GiB).toFixed(1)} GB free (at least ${(needBytes / GiB).toFixed(1)} GB needed)` });
        try {
            const m = this.manifest();
            if (m.measurements?.downloads?.measuredTotalMB) { out.downloadBytes = Math.round(m.measurements.downloads.measuredTotalMB * 1_000_000); }
            if (m.measurements?.host?.vhdxOnDisk) { out.diskBytes = m.measurements.host.vhdxOnDisk; }
        } catch { /* the estimates are optional; a broken manifest is reported by the setup itself */ }
        out.ready = checks.every(c => c.state !== 'fail');
        return out;
    }

    /** The WSL registrations to choose from, each with the reason when it cannot be used. Starts no distribution. */
    async listExisting(): Promise<ExistingList> {
        if (!this.host.wslInstalled()) { return { distributions: [], error: 'WSL is not installed.' }; }
        const discovery = await this.discover();
        return { distributions: describeDistros(discovery), error: discovery.error };
    }

    /**
     * Looks at a distribution that exists, read-only, and selects it when the shared validator passes. A stopped
     * distribution is only started with `allowStart` (the answer to the "start-consent" this returns otherwise).
     */
    async startExisting(request: ExistingRequest): Promise<SetupResult> {
        const refuse = (code: FailureCode, message: string): SetupResult => ({ ok: false, failure: this.failureOf(new SetupError(code, message), 'existing') });
        const name = request?.distroName;
        if (typeof name !== 'string' || !DISTRO_RE.test(name)) { return refuse('invalid-request', 'That is not a distribution name that can be used.'); }
        if (request.user !== undefined && (typeof request.user !== 'string' || userNameProblem(request.user))) { return refuse('invalid-request', 'The Linux user name is not valid (root cannot be used).'); }
        if (this.busy) { return refuse('busy', 'A setup is already running.'); }
        if (!this.host.wslInstalled()) { return refuse('wsl-missing', 'WSL is not installed.'); }
        const discovery = await this.discover();
        if (discovery.error) { return refuse('wsl-unusable', `WSL cannot list its distributions: ${discovery.error}`); }
        const registration = discovery.distributions.find(d => d.name === name) ?? discovery.distributions.find(d => d.name.toLowerCase() === name.toLowerCase());
        const info = registration && describeDistros({ ...discovery, distributions: [registration] })[0];
        if (!registration || !info?.selectable) { return refuse('distro-unavailable', registration ? `${registration.name} cannot be used: ${info?.reason}` : `${name} is not registered with WSL.`); }
        // Checking it runs read-only commands in it, which starts it when it is stopped: that needs the user's yes first.
        if (registration.running !== true && request.allowStart !== true) {
            return { ok: false, needs: { kind: 'start-consent', distroName: registration.name, message: `${registration.name} is not running. Checking it starts it and runs read-only commands in it (an account list, tool versions, a sample build and a short emulator test in a temporary folder). Nothing is installed, changed or stopped in it.` } };
        }
        const user = request.user;
        return this.begin('existing', registration.name, undefined, () => this.runExisting(registration.name, user));
    }

    protected async begin(mode: SetupMode, distroName: string, imp: SetupJournal['import'], run: () => Promise<void>): Promise<SetupResult> {
        if (this.busy) { return { ok: false, failure: this.failureOf(new SetupError('busy', 'A setup is already running.'), mode) }; }
        const root = this.root;
        if (!root) { return { ok: false, failure: this.failureOf(new SetupError('internal', 'The runtime folder is unknown (USERPROFILE is not set).'), mode) }; }
        const tx = randomUUID();
        const lock = J.acquireLock(root, tx, this.host.pid, pid => this.host.pidAlive(pid));
        if (!lock.ok) { return { ok: false, failure: this.failureOf(new SetupError('busy', `Setup cannot start: ${lock.reason}.`), mode) }; }
        if (J.readJournal(root).kind !== 'none') {
            J.releaseLock(root, tx, this.host.pid);
            return { ok: false, failure: this.failureOf(new SetupError('interrupted-setup', 'An earlier setup did not finish. Clean it up first.'), mode) };
        }
        this.busy = true;
        this.mode = mode;
        this.targetName = distroName;
        this.activeTx = tx;
        this.needBytes = undefined;
        this.existing = undefined;
        this.cancelRequested = false;
        this.controller = new AbortController();
        this.report = undefined;
        this.tar = undefined;
        this.stageStarted.clear();
        this.snap = { ...this.emptySnapshot('prerequisites'), seq: this.snap.seq, transactionId: tx, metrics: { startedAt: now(), stageMs: {} } };
        // An existing distribution creates nothing, so there is nothing to journal or to roll back. A native runtime keeps what was installed.
        this.journal = mode === 'existing' || mode === 'native' ? undefined : {
            schemaVersion: J.JOURNAL_SCHEMA, transactionId: tx, mode, state: 'running', createdAt: now(), updatedAt: now(), root,
            tempDir: J.tempDirFor(root, tx),
            runtime: { distroName, installPath: J.installPathFor(root, distroName, tx), installId: randomUUID(), preExisting: false },
            import: imp, completedStages: [], committed: false, actions: [],
        };
        try {
            this.save();
        } catch (e) {
            J.releaseLock(root, tx, this.host.pid);
            this.busy = false;
            this.activeTx = undefined;
            return { ok: false, failure: this.failureOf(new SetupError('internal', `The setup journal cannot be written: ${(e as Error).message}`), mode) };
        }
        this.emitState();
        this.done = run().finally(() => {
            J.releaseLock(root, tx, this.host.pid);
            this.busy = false;
            this.controller = undefined;
            this.activeTx = undefined;
        }).then(() => this.snapshot());
        return { ok: true, transactionId: tx };
    }

    /** Cooperative: the current step stops at a safe point, then what this setup created is rolled back. Refused once the commit began. */
    cancel(transactionId: string): SetupResult {
        if (!this.busy || transactionId !== (this.activeTx ?? this.journal?.transactionId)) { return { ok: false, reason: 'No such setup is running.' }; }
        if (this.journal && (this.journal.state === 'committing' || this.journal.committed)) { return { ok: false, reason: 'The new runtime is already being committed; setup will finish.' }; }
        if (this.cancelRequested) { return { ok: true, transactionId }; }
        this.cancelRequested = true;
        if (this.journal) { this.journal.state = 'cancelling'; }
        this.action('cancel', 'intent', 'requested by the user');
        this.setState('cancelling');
        this.log('Cancelling: waiting for the current step to stop safely.');
        this.controller?.abort();
        return { ok: true, transactionId };
    }

    /**
     * Cleans up an interrupted or failed setup (only what it created, after verifying it), optionally starting
     * a new one afterwards; or, for a setup that had passed validation and was committing, finishes the commit.
     */
    async recover(action: RecoveryAction, transactionId?: string): Promise<SetupResult> {
        if (this.busy) { return { ok: false, failure: this.failureOf(new SetupError('busy', 'A setup is running.')) }; }
        const root = this.root;
        if (!root) { return { ok: false, reason: 'The runtime folder is unknown.' }; }
        const read = J.readJournal(root);
        if (read.kind === 'none') {
            return action === 'clean-up-and-restart' ? this.startFresh() : { ok: true, reason: 'There is nothing to clean up.' };
        }
        const tx = read.kind === 'ok' ? read.journal.transactionId : randomUUID();
        if (read.kind === 'ok' && transactionId !== undefined && transactionId !== tx) { return { ok: false, reason: 'That setup is not the interrupted one.' }; }
        if (read.kind === 'ok' && action === 'finish' && !(read.journal.state === 'committing' && read.journal.validation?.ready)) { return { ok: false, reason: 'Only a setup that passed validation can be finished.' }; }
        if (read.kind === 'ok' && action !== 'finish' && read.journal.state === 'committing' && read.journal.validation?.ready) {
            return { ok: false, reason: 'This setup had passed validation and was being committed: finish it instead of removing a working runtime.' };
        }
        const lock = J.acquireLock(root, tx, this.host.pid, pid => this.host.pidAlive(pid));
        if (!lock.ok) { return { ok: false, failure: this.failureOf(new SetupError('busy', `Cannot clean up: ${lock.reason}.`)) }; }
        this.busy = true;
        this.cancelRequested = false;
        this.mode = read.kind === 'ok' ? read.journal.mode : 'fresh';
        this.targetName = read.kind === 'ok' ? read.journal.runtime.distroName : this.distroName;
        this.snap = { ...this.emptySnapshot(action === 'finish' ? 'committing' : 'rolling-back'), seq: this.snap.seq, transactionId: read.kind === 'ok' ? tx : undefined };
        const work = async (): Promise<boolean> => {
            if (read.kind === 'corrupt') { return this.reportCorrupt(read.reason); }
            this.journal = read.journal;
            if (action === 'finish') { return this.finishCommit(); }
            const report = await this.rollback('clean-up');
            return report.ok;
        };
        let ok = false;
        this.done = work().then(r => { ok = r; }, e => { this.log(`Cleanup stopped: ${(e as Error).message}`); this.setState('cleanup-incomplete'); })
            .finally(() => { J.releaseLock(root, tx, this.host.pid); this.busy = false; })
            .then(() => this.snapshot());
        await this.done;
        if (ok && action === 'clean-up-and-restart' && this.mode === 'fresh') { return this.startFresh(); }
        return { ok, transactionId: read.kind === 'ok' ? tx : undefined, reason: ok ? undefined : 'Cleanup did not finish; see what remains.' };
    }

    // ---- The transaction ----

    protected async runFresh(): Promise<void> {
        try {
            await this.stage('preflight', () => this.preflight());
            const tar = await this.stage('download', () => this.acquire());
            await this.stage('import', () => this.importDistro(tar));
            await this.provision();
            await this.stage('restart', () => this.restart());
            await this.stage('validate', () => this.validate());
            this.checkCancel();
            await this.stage('commit', () => this.commit());
            this.finishReady();
        } catch (e) {
            await this.onRunError(e);
        }
    }

    protected async runImport(requestedUser?: string): Promise<void> {
        try {
            await this.stage('preflight', () => this.preflightImport());
            const tar = await this.stage('archive', () => this.prepareArchive());
            await this.stage('inspect', () => this.inspectTar(tar, requestedUser));
            await this.stage('import', () => this.importDistro(tar));
            await this.stage('marker', () => this.writeMarker());
            await this.stage('validate', () => this.validate());
            this.checkCancel();
            await this.stage('commit', () => this.commit());
            this.finishReady();
        } catch (e) {
            await this.onRunError(e);
        }
    }

    protected async runExisting(name: string, requestedUser?: string): Promise<void> {
        try {
            await this.stage('preflight', () => this.preflightExisting(name));
            await this.stage('inspect', () => this.inspectExisting(name, requestedUser));
            await this.stage('validate', () => this.validateExisting(name));
            this.checkCancel();
            await this.stage('commit', async () => this.commitExisting(name));
            this.finishExisting(name);
        } catch (e) {
            await this.onRunError(e);
        }
    }

    protected async onRunError(e: unknown): Promise<void> {
        if (this.mode === 'existing') { return this.failExisting(e); }
        const j = this.journal!;
        if (this.cancelRequested && !j.committed && j.state !== 'committing') {
            await this.rollback('cancel').catch(err => { this.log(`Rollback stopped: ${(err as Error).message}`); this.setState('cleanup-incomplete'); });
        } else {
            await this.fail(e);
        }
    }

    /** What every mode needs from the PC: an x64 host, WSL 2 that answers, and a readable list of distributions. */
    protected async preflightHost(): Promise<WslDiscovery> {
        const arch = await this.host.nativeArchitecture();
        if (arch?.toUpperCase() !== 'AMD64') {
            throw new SetupError('unsupported-host', arch ? `This PC is ${arch}. Pebble Workbench's runtime needs an x64 (AMD64) PC.` : 'The PC\'s architecture could not be determined; setup only runs on x64 (AMD64) PCs.');
        }
        if (!this.host.wslInstalled()) {
            throw new SetupError('wsl-missing', 'WSL is not installed. Install it with Microsoft\'s steps (an administrator PowerShell and a restart), then try again.', undefined, [WSL_INSTALL]);
        }
        const version = await this.host.wsl(['--version'], { timeoutMs: 30_000, signal: this.signal });
        this.checkCancel();
        if (version.exitCode !== 0) {
            throw new SetupError('wsl-unusable', 'WSL did not answer "wsl --version". The Microsoft Store version of WSL is needed: run "wsl --update" (or follow Microsoft\'s steps), then try again.', tail(this.lines(version), 4), [WSL_INSTALL, WSL_TROUBLE]);
        }
        this.log(this.lines(version).slice(0, 2).join('; '));
        const discovery = await this.discover();
        if (discovery.error) { throw new SetupError('wsl-unusable', `WSL cannot list its distributions: ${discovery.error}`, undefined, [WSL_TROUBLE]); }
        return discovery;
    }

    protected judgeVirtualization(facts: VirtualizationFacts | undefined, wsl: boolean, discovery?: WslDiscovery): VirtualizationResult {
        const wsl2 = discovery?.distributions.filter(d => d.wslVersion === 2) ?? [];
        return judgeVirtualization(facts, { wsl, distribution: wsl2.some(d => d.running) ? 'running' : wsl2.length ? 'registered' : 'none' });
    }

    /** Before a new distribution: also whether WSL 2 can run one. An existing distribution is not stopped by this; its own check shows whether it works. */
    protected async preflightNew(): Promise<void> {
        const discovery = await this.preflightHost();
        this.assertNoCollision(discovery);
        const { state, detail } = this.judgeVirtualization(await this.host.virtualization().catch(() => undefined), true, discovery);
        this.checkCancel();
        if (state === 'fail') { throw new SetupError('wsl-unusable', `WSL 2 cannot run on this PC yet. ${detail}`, undefined, [VIRTUALIZATION_HELP, WSL_TROUBLE]); }
        if (state === 'warn') { this.log(`Virtualization: ${detail}`); }
    }

    protected async preflight(): Promise<void> {
        await this.preflightNew();
        this.manifest();
        for (const f of [this.provisionScript()]) { if (!fs.existsSync(f)) { throw new SetupError('internal', `${path.win32.basename(f)} is missing from this installation.`); } }
        await this.ensureSpace();
    }

    // ---- Import ----

    protected async preflightImport(): Promise<void> {
        const j = this.journal!;
        const imp = j.import!;
        await this.preflightNew();
        let stat: fs.Stats;
        try { stat = fs.statSync(imp.archivePath); } catch (e) { throw new SetupError('archive-unreadable', `The archive cannot be read (${(e as NodeJS.ErrnoException).code ?? 'error'}).`); }
        if (!stat.isFile()) { throw new SetupError('archive-unreadable', 'The archive path is not a file.'); }
        if (stat.size === 0) { throw new SetupError('archive-unreadable', 'The archive is empty.'); }
        imp.sourceBytes = stat.size;
        this.snap.archive = { file: imp.archivePath, name: path.win32.basename(imp.archivePath), bytes: stat.size, sha256: imp.expectedSha256, origin: 'local-unverified', warnings: [] };
        this.log(`Archive ${this.snap.archive.name}: ${stat.size} bytes, a local file whose origin Pebble Workbench cannot verify (approved SHA-256 ${imp.expectedSha256}).`);
    }

    /** One read-only pass over the original: its SHA-256 against the approved one, and the plain tar in this transaction's own folder. */
    protected async prepareArchive(): Promise<string> {
        const j = this.journal!;
        const imp = j.import!;
        const facts = await archiveFacts(imp.archivePath).catch(e => { throw this.archiveFailure(e); });
        imp.format = facts.format;
        const size = imp.sourceBytes ?? 0;
        const estimate = facts.uncompressedBytes ?? (facts.format === 'tar' ? size : size * (facts.format === 'tar.gz' ? 5 : 8));
        // The tar in the transaction folder, and room for the new distribution's disk after it.
        this.needBytes = Math.ceil(estimate * 2 + GiB);
        await this.ensureSpace();
        this.action('create-temp', 'intent', j.tempDir);
        fs.mkdirSync(J.setupDir(this.root!), { recursive: true });
        fs.mkdirSync(j.tempDir);
        this.action('create-temp', 'done');
        const tar = path.win32.join(j.tempDir, 'rootfs.tar');
        this.action('prepare-archive', 'intent', `${facts.format}, ${size} bytes: read only, unpacked into this setup's own folder`);
        let last = 0;
        let result: { sha256: string; sourceBytes: number; tarBytes: number };
        try {
            result = await prepareTar(imp.archivePath, tar, {
                format: facts.format, signal: this.signal,
                onProgress: (read, total) => {
                    if (Date.now() - last > 250 || read === total) { last = Date.now(); this.setStage('archive', { bytes: read, total, message: facts.format === 'tar' ? 'Reading the archive' : 'Reading and unpacking the archive' }); }
                },
            });
        } catch (e) {
            this.action('prepare-archive', 'failed', (e as Error).message);
            throw this.archiveFailure(e);
        }
        if (result.sha256 !== imp.expectedSha256) {
            this.action('prepare-archive', 'failed', 'the SHA-256 is not the approved one');
            throw new SetupError('archive-changed', `The archive's SHA-256 is now ${result.sha256}, not the ${imp.expectedSha256} that was approved. The file changed after it was shown, so nothing was imported. Look at it again.`);
        }
        imp.sourceBytes = result.sourceBytes;
        imp.tarBytes = result.tarBytes;
        this.snap.archive = { ...this.snap.archive!, format: facts.format, bytes: result.sourceBytes, sha256: result.sha256, tarBytes: result.tarBytes };
        this.action('prepare-archive', 'done', `sha256 matches the approved one; tar ${result.tarBytes} bytes`);
        this.log(`Archive read (${result.sourceBytes} bytes, sha256 matches what was approved); unpacked tar: ${result.tarBytes} bytes.`);
        return this.tar = tar;
    }

    protected async inspectTar(tar: string, requestedUser?: string): Promise<void> {
        const j = this.journal!;
        const imp = j.import!;
        let scan: Awaited<ReturnType<typeof scanTar>>;
        try { scan = await scanTar(tar, { signal: this.signal }); } catch (e) { throw this.archiveFailure(e); }
        const os = scan.osRelease?.pretty ?? (scan.osRelease?.id ? `${scan.osRelease.id} ${scan.osRelease.versionId ?? ''}`.trim() : undefined);
        const warnings = [...scan.warnings];
        if (scan.osRelease && !(scan.osRelease.id === 'ubuntu' && /^24\./.test(scan.osRelease.versionId ?? ''))) {
            warnings.push(`It is ${os ?? 'not Ubuntu'}, not Ubuntu 24.04 (the tested baseline); the checks that follow decide whether it works.`);
        }
        imp.archiveMarker = scan.archiveMarker;
        const pick = chooseUser(scan.users, requestedUser);
        this.snap.archive = {
            ...this.snap.archive!, os, architecture: scan.architecture, warnings, markerInArchive: !!scan.archiveMarker,
            users: loginUsers(scan.users).map(u => u.name), user: pick.ok ? pick.user.name : undefined, home: pick.ok ? pick.user.home : undefined,
        };
        this.log(`Looks like a Linux root file system: ${os ?? 'unknown distribution'}, ${scan.architecture}, ${scan.entries} entries.`);
        warnings.forEach(w => this.log(w));
        if (!pick.ok) { throw this.userFailure(pick, requestedUser, 'the archive'); }
        imp.user = pick.user.name;
        imp.home = pick.user.home;
        this.log(`Development user: ${imp.user} (${imp.home}). Pebble Workbench does not create accounts in an imported archive.`);
        this.needBytes = Math.ceil((imp.tarBytes ?? 0) * 1.5 + GiB);
        await this.ensureSpace();
    }

    protected userFailure(pick: Extract<ReturnType<typeof chooseUser>, { ok: false }>, requested: string | undefined, where: string): SetupError {
        const users = pick.candidates.map(u => ({ name: u.name, home: u.home }));
        if (pick.reason === 'several') {
            return new SetupError('user-choice', `${where} has several login users (${users.map(u => u.name).join(', ')}). Choose which one to develop as and start again.`, undefined, undefined, { kind: 'user', users });
        }
        if (pick.reason === 'not-usable') {
            return new SetupError('no-user', `${requested} is not a login user in ${where}${users.length ? ` (the ones that qualify: ${users.map(u => u.name).join(', ')})` : ''}.`, undefined, undefined, users.length ? { kind: 'user', users } : undefined);
        }
        const advice = where === 'the archive'
            ? 'Use an archive that has a normal user (an export of Pebble-Dev has "pebble"), or add one yourself and export it again.'
            : 'Create one yourself (for example "sudo adduser <name>" inside it), then check again.';
        return new SetupError('no-user', `${where[0].toUpperCase()}${where.slice(1)} has no login user to develop as: only root and system accounts. Pebble Workbench does not create accounts in a distribution it did not set up. ${advice}`);
    }

    /** Maps what reading the archive found to a failure; a cancel stays a cancel. */
    protected archiveFailure(e: unknown): Error {
        if ((e as Error)?.name === 'AbortError') { return new Cancelled(); }
        if (!(e instanceof ArchiveError)) { return e as Error; }
        return new SetupError(ARCHIVE_FAILURE[e.code], e.message);
    }

    /** Gives the new distribution its own identity: the marker that the host record at commit agrees with. The archive's marker, if any, is overwritten and was recorded as provenance. */
    protected async writeMarker(): Promise<void> {
        const j = this.journal!;
        const { distroName: name, installId } = j.runtime;
        const identity = await this.verifyIdentity(j, { marker: false });
        if (identity.state !== 'owned') { throw new SetupError('ownership-doubt', `The new distribution cannot be confirmed as this setup's: ${identity.state === 'doubt' ? identity.reason : 'it is not registered'}.`); }
        this.checkCancel();
        j.runtime.markerIntent = now();
        this.action('marker', 'intent', 'write /etc/pebble-workbench/owner.json with this installation\'s id, as root, in the new distribution only');
        const r = await this.host.wsl(buildWslArgs({ distribution: name, user: 'root', executable: '/bin/sh', args: ['-c', MARKER_SCRIPT, 'sh', name, installId, now()] }), { timeoutMs: 180_000, signal: this.signal });
        if (r.cancelled) { throw new Cancelled(); }
        if (r.exitCode !== 0) {
            this.action('marker', 'failed', `exit ${r.exitCode}`);
            throw new SetupError('marker-failed', `The new distribution could not be given its identity (exit ${r.exitCode}). Is /bin/sh working in it?`, tail(this.lines(r), 6));
        }
        const marker = await this.readMarker(name);
        if (marker.state !== 'present' || marker.installId !== installId) {
            this.action('marker', 'failed', 'the marker does not read back');
            throw new SetupError('marker-failed', 'The ownership marker was written but does not read back as this installation\'s.');
        }
        j.runtime.markerObserved = true;
        this.action('marker', 'done');
    }

    // ---- Existing distribution ----

    protected async preflightExisting(name: string): Promise<void> {
        const discovery = await this.preflightHost();
        const registration = discovery.distributions.find(d => d.name === name);
        const info = registration && describeDistros({ ...discovery, distributions: [registration] })[0];
        if (!registration || !info?.selectable) { throw new SetupError('distro-unavailable', registration ? `${name} cannot be used: ${info?.reason}` : `${name} is not registered with WSL (any more).`); }
        this.existing = { reg: registration };
        this.snap.existing = { distroName: name, defaultUserIsRoot: info.defaultUserIsRoot, missing: [] };
        this.log(`${name}: WSL ${registration.wslVersion}${registration.running === true ? ', running' : ', not running'}. Nothing in it will be installed, configured, stopped or removed.`);
    }

    protected async inspectExisting(name: string, requestedUser?: string): Promise<void> {
        const reg = this.existing!.reg;
        this.stageMessage('inspect', `Reading the account list of ${name}${reg.running === true ? '' : ' (this starts it)'}`);
        const r = await this.host.wsl(['--distribution', name, '--exec', '/usr/bin/cat', '/etc/passwd'], { timeoutMs: 180_000, signal: this.signal });
        if (r.cancelled) { throw new Cancelled(); }
        if (r.exitCode !== 0) { throw new SetupError('distro-unavailable', `${name} could not be started or has no readable /etc/passwd (exit ${r.exitCode}).`, tail(this.lines(r), 4), [WSL_TROUBLE]); }
        const users = parsePasswd(r.stdout);
        const candidates = loginUsers(users);
        const defaultUser = reg.defaultUid === undefined ? undefined : users.find(u => u.uid === reg.defaultUid);
        this.snap.existing = {
            ...this.snap.existing!, users: candidates.map(u => ({ name: u.name, home: u.home, isDefault: u.uid === reg.defaultUid })),
            defaultUserIsRoot: reg.defaultUid === undefined ? undefined : reg.defaultUid === 0,
        };
        if (reg.defaultUid === 0) { this.log(`The default user of ${name} is root; a non-root account is used for everything.`); }
        const preferred = requestedUser ?? (defaultUser && candidates.some(u => u.name === defaultUser.name) ? defaultUser.name : undefined);
        const pick = chooseUser(users, preferred);
        if (!pick.ok) { throw this.userFailure(pick, preferred, name); }
        this.existing!.user = pick.user.name;
        this.existing!.home = pick.user.home;
        this.snap.existing = { ...this.snap.existing!, user: pick.user.name, home: pick.user.home };
        this.log(`Using the account ${pick.user.name} (${pick.user.home}).`);
    }

    protected async validateExisting(name: string): Promise<void> {
        const ex = this.existing!;
        const user = ex.user!;
        const { report, record, ready } = await this.runValidator({ mode: 'custom', distribution: name, user }, { distro: name, user, guid: ex.reg.guid });
        ex.record = record;
        if (ready) { ex.home = report.choice?.mode === 'custom' ? report.choice.home : ex.home; return; }
        let pins: ManifestPins | undefined;
        try { pins = this.manifest(); } catch { /* no manual steps without the manifest */ }
        this.snap.existing = { ...this.snap.existing!, missing: missingTools(report.rows), manual: pins ? manualInstructions(report.rows, pins, user) : undefined };
        const failing = report.rows.filter(r => r.required && r.status !== 'passed').map(r => `${CHECKS[r.id]?.label ?? r.id}: ${r.status} - ${clip(redactEvidence(r.detail), 200)}`);
        throw new SetupError('validation-failed', `${name} did not pass the required checks. Nothing in it was changed. Install what is missing yourself, then check again.`, failing);
    }

    protected commitExisting(name: string): void {
        const ex = this.existing!;
        try {
            saveValidation(ex.record!, this.validationFile);
            saveRuntimeChoice({ mode: 'custom', distribution: name, user: ex.user!, home: ex.home! }, this.configFile);
        } catch (e) {
            throw new SetupError('commit-failed', `${name} passed, but it could not be saved as the runtime in use: ${(e as Error).message}`);
        }
    }

    protected finishExisting(name: string): void {
        this.snap.metrics!.elapsedMs = Date.now() - Date.parse(this.snap.metrics!.startedAt);
        this.log(`${name} is now the runtime in use (an existing distribution; nothing in it was changed).`);
        this.setState('ready');
    }

    protected failExisting(e: unknown): void {
        if (e instanceof Cancelled || this.cancelRequested) {
            this.snap.cleanup = { ok: true, removed: [], remaining: [], notes: ['Nothing was created, and nothing in the distribution was changed.'] };
            this.log('Cancelled. Nothing was changed.');
            this.setState('cancelled');
            return;
        }
        const failure = this.failureOf(e, 'existing');
        this.log(`Failed: ${failure.message}`);
        this.snap.failure = { ...failure, cleanupNeeded: false, rescan: failure.code === 'validation-failed' || failure.code === 'distro-unavailable' || undefined };
        this.setState('failed');
    }

    protected async acquire(): Promise<string> {
        const j = this.journal!;
        const { url, sha256 } = this.manifest().base;
        j.runtime.baseUrl = url;
        j.runtime.baseSha256 = sha256;
        const name = path.posix.basename(new URL(url).pathname);
        const cached = path.win32.join(this.root!, 'downloads', name);
        if (fs.existsSync(cached)) {
            this.stageMessage('download', 'Checking the copy in the download cache');
            const hash = await sha256File(cached, this.signal).catch(() => '');
            this.checkCancel();
            if (hash === sha256) {
                this.log(`Using the verified copy in the download cache (${fs.statSync(cached).size} bytes, sha256 ${sha256}).`);
                this.snap.metrics!.fromCache = true;
                this.snap.metrics!.downloadBytes = 0;
                return this.tar = cached;
            }
            this.log('The cached copy does not match the pinned SHA-256; it is not used.');
        }
        this.action('create-temp', 'intent', j.tempDir);
        fs.mkdirSync(J.setupDir(this.root!), { recursive: true });
        fs.mkdirSync(j.tempDir);
        this.action('create-temp', 'done');
        const dest = path.win32.join(j.tempDir, name);
        this.action('download', 'intent', url);
        try {
            const result = await downloadVerified({
                url, sha256, dest, signal: this.signal, transport: this.host.transport, sleep: ms => this.host.sleep(ms),
                maxBytes: 512 * 1024 ** 2,
                onProgress: p => this.setStage('download', { bytes: p.bytes, total: p.total, bytesPerSecond: p.bytesPerSecond, message: 'Downloading Ubuntu Base' }),
                onRetry: (attempt, error) => this.log(`Download attempt ${attempt} failed (${error.message}); trying again.`),
            });
            this.snap.metrics!.downloadBytes = result.bytes;
            this.action('download', 'done', `${result.bytes} bytes, sha256 verified, ${result.attempts} attempt(s)`);
            this.log(`Downloaded and verified ${name} (${result.bytes} bytes, sha256 ${result.sha256}).`);
        } catch (e) {
            const error = e as DownloadError;
            this.action('download', 'failed', error.message);
            if (error.code === 'cancelled') { throw new Cancelled(); }
            if (error.code === 'checksum') { throw new SetupError('checksum', error.message); }
            if (error.code === 'disk') { throw new SetupError('download', `The download cannot be saved: ${error.message}`); }
            throw new SetupError(error.code === 'network' || error.code === 'http' ? 'network' : 'download', `Ubuntu Base could not be downloaded: ${error.message}`);
        }
        return this.tar = dest;
    }

    protected async importDistro(tar: string): Promise<void> {
        const j = this.journal!;
        const { distroName, installPath } = j.runtime;
        await this.ensureSpace();
        // Again, right before the import: nothing may have appeared under this name or at this folder since the preflight.
        this.assertNoCollision(await this.discover());
        this.action('create-install-dir', 'intent', installPath);
        fs.mkdirSync(path.win32.dirname(installPath), { recursive: true });
        try { fs.mkdirSync(installPath); } catch (e) { throw new SetupError('path-conflict', `The install folder cannot be created (${(e as NodeJS.ErrnoException).code}).`); }
        j.runtime.installDirCreated = true;
        fs.writeFileSync(path.win32.join(installPath, J.SENTINEL), JSON.stringify({ transactionId: j.transactionId, distroName, createdAt: now() }, undefined, 2) + '\n', { flag: 'wx' });
        this.action('create-install-dir', 'done');
        this.checkCancel();

        j.runtime.importIntent = now();
        this.action('import', 'intent', `wsl --import ${distroName} <install folder> <verified tar> --version 2`);
        this.stageMessage('import', `Importing ${distroName} (WSL 2)`);
        // Not cancelled midway: stopping wsl.exe would not stop the import inside WSL. A cancel waits for it, then rolls back.
        const r = await this.host.wsl(['--import', distroName, installPath, tar, '--version', '2'], { timeoutMs: 20 * 60_000 });
        const after = await this.discover();
        const reg = after.distributions.find(d => d.name.toLowerCase() === distroName.toLowerCase());
        if (reg?.basePath && samePath(reg.basePath, installPath)) {
            j.runtime.guid = reg.guid;
            j.runtime.importResult = 'registered';
            this.action('import', 'done', `registered ${reg.guid ?? '(no registry id)'}`);
            if (r.exitCode !== 0) { this.log(`wsl --import exited with ${r.exitCode}, but the distribution is registered.`); }
            if (reg.wslVersion !== undefined && reg.wslVersion !== 2) { throw new SetupError('import-failed', `${distroName} was registered as WSL ${reg.wslVersion}; WSL 2 is needed.`); }
            // A cancel that arrived during the import: the import is journaled, so the rollback can remove it.
            this.checkCancel();
            return;
        }
        j.runtime.importResult = r.exitCode === 0 || r.timedOut ? 'unknown' : 'failed';
        this.action('import', 'failed', `exit ${r.exitCode}${r.timedOut ? ' (timed out)' : ''}`);
        throw new SetupError('import-failed', r.timedOut ? 'wsl --import did not finish in time.'
            : r.exitCode === 0 ? 'WSL reported success, but the distribution is not registered at the new folder.'
                : `wsl --import failed (exit ${r.exitCode}). If WSL 2 is not available, enable virtualization and the Virtual Machine Platform with Microsoft's steps, then try again.`,
        tail(this.lines(r), 6), [WSL_TROUBLE]);
    }

    protected async provision(): Promise<void> {
        const j = this.journal!;
        const m = this.manifest();
        this.checkCancel();
        let current: SetupStageId = 'marker';
        this.startStage(current);
        try { await this.ensureSpace(); } catch (e) { this.endStage(current, 'failed'); throw e; }
        const env = [
            'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'HOME=/root', 'LANG=C.UTF-8',
            `PW_DISTRO_NAME=${j.runtime.distroName}`, `PW_INSTALL_ID=${j.runtime.installId}`, 'PW_NEW_INSTALL=1',
            `PW_PROVISION_REVISION=${m.provisionRevision}`, `PW_APT_PACKAGES=${m.apt.packages.join(',')}`,
            `PW_UV_VERSION=${m.uv.version}`, `PW_UV_URL=${m.uv.url}`, `PW_UV_SHA256=${m.uv.sha256}`, `PW_PYTHON=${m.python.executable}`,
            `PW_PEBBLE_TOOL_VERSION=${m.pebbleTool.version}`, `PW_PEBBLE_TOOL_MIN=${m.pebbleTool.minimumVersion}`,
            `PW_SDK_VERSION=${m.sdk.version}`, `PW_SDK_MIN=${m.sdk.minimumVersion}`, `PW_SDK_REGISTRY=${m.sdk.registry}`,
        ];
        // The same inputs as create-runtime.ps1; provision.sh checks each against a strict pattern.
        const args = buildWslArgs({ distribution: j.runtime.distroName, user: 'root', cwd: path.win32.dirname(this.provisionScript()), executable: '/usr/bin/env', args: ['-i', ...env, '/bin/bash', './provision.sh'] });
        j.runtime.markerIntent = now();
        this.action('provision', 'intent', 'provision.sh as root in the new distribution (writes the ownership marker first)');
        const all: string[] = [];
        let partial = '';
        const apt = new AptProgress(Date.now());
        const sdk = new SdkDownloadProgress();
        const onLine = (line: string) => {
            // Progress lines: shown in the stage, not added to the log (apt's status and download bars are many).
            if (line.startsWith('@@')) { this.provisionProgress(current, line, apt, sdk); return; }
            all.push(line);
            if (all.length > 400) { all.shift(); }
            this.log(line);
            const step = /^==> (.*)$/.exec(line)?.[1];
            if (!step) { return; }
            const next = PROVISION_STEPS.find(([re]) => re.test(step))?.[1];
            if (next && PROVISION_STAGES.indexOf(next) > PROVISION_STAGES.indexOf(current)) {
                if (current === 'marker') { j.runtime.markerObserved = true; this.action('marker', 'done', 'provision.sh went past the marker step'); }
                this.endStage(current, 'succeeded');
                for (const skipped of PROVISION_STAGES.slice(PROVISION_STAGES.indexOf(current) + 1, PROVISION_STAGES.indexOf(next))) { this.endStage(skipped, 'skipped', 'not reported by provision.sh'); }
                current = next;
                this.startStage(current);
            }
            this.stageMessage(current, clip(step, 160));
        };
        const r = await this.host.wsl(args, {
            signal: this.signal, timeoutMs: 3 * 3600_000,
            onOutput: text => {
                const parts = (partial + text).split(/\r?\n/);
                partial = parts.pop() ?? '';
                parts.forEach(onLine);
            },
        });
        if (partial) { onLine(partial); }
        if (r.cancelled || this.cancelRequested) {
            this.action('provision', 'failed', 'cancelled');
            this.endStage(current, 'cancelled');
            throw new Cancelled();
        }
        if (r.exitCode !== 0) {
            this.action('provision', 'failed', `exit ${r.exitCode}${r.timedOut ? ' (timed out)' : ''}`);
            this.endStage(current, 'failed');
            throw new SetupError('provision-failed', r.timedOut ? 'Provisioning did not finish in time.' : `Provisioning failed at "${FRESH_STAGES.find(s => s.id === current)!.label}" (exit ${r.exitCode}).`,
                tail(all.concat(this.lines({ ...r, stdout: '' })), 20).map(l => redactEvidence(l)));
        }
        if (current === 'marker') { j.runtime.markerObserved = true; }
        this.endStage(current, 'succeeded');
        for (const rest of PROVISION_STAGES.slice(PROVISION_STAGES.indexOf(current) + 1)) { this.endStage(rest, 'skipped', 'not reported by provision.sh'); }
        this.action('provision', 'done');
    }

    /** provision.sh's "@@" lines (see its header) as the running stage's progress. */
    protected provisionProgress(stage: SetupStageId, line: string, apt: AptProgress, sdk: SdkDownloadProgress): void {
        const now = Date.now();
        const body = line.slice(line.indexOf(' ') + 1);
        if (line.startsWith('@@apt ')) {
            const p = apt.feed(body, now);
            if (p) { this.progress(stage, { ...p, lastLine: undefined }); }
            return;
        }
        if (line.startsWith('@@size sdk ')) {
            const [core, toolchain] = body.split(' ').slice(1).map(Number);
            sdk.setSizes(core, toolchain);
            return;
        }
        if (!line.startsWith('@@out ')) { return; }
        const p = sdk.feed(body, now);
        if (p && 'ended' in p) {
            this.progress(stage, { bytes: undefined, total: undefined, bytesPerSecond: undefined, etaSeconds: undefined, fraction: undefined, lastLine: clip(redactEvidence(body), 200) }, true);
        } else if (p) {
            this.progress(stage, { ...p, lastLine: undefined });
        } else if (body.trim() && !/^\s*\d{1,3}%/.test(body)) {
            // Logged too, unless it is a progress bar's line.
            this.log(body);
            this.progress(stage, { lastLine: clip(redactEvidence(body), 200) });
        }
    }

    protected lastProgress = new Map<SetupStageId, number>();

    /** A stage's progress, at most a few times a second unless `force`. */
    protected progress(id: SetupStageId, patch: Partial<StageView> & StepProgress, force = false): void {
        const now = Date.now();
        const stage = this.snap.stages.find(s => s.id === id);
        if (!stage || stage.state !== 'running') { return; }
        Object.assign(stage, patch);
        if (!force && now - (this.lastProgress.get(id) ?? 0) < 400) { return; }
        this.lastProgress.set(id, now);
        this.emit({ kind: 'stage', stage: { ...stage } });
    }

    protected async restart(): Promise<void> {
        const j = this.journal!;
        const name = j.runtime.distroName;
        const identity = await this.verifyIdentity(j);
        if (identity.state !== 'owned') { throw new SetupError('ownership-doubt', `The new distribution cannot be confirmed as this setup's: ${identity.state === 'doubt' ? identity.reason : 'it is not registered'}.`); }
        this.action('terminate', 'intent', `wsl --terminate ${name} (applies /etc/wsl.conf)`);
        const t = await this.host.wsl(['--terminate', name], { timeoutMs: 60_000 });
        this.action('terminate', t.exitCode === 0 ? 'done' : 'failed', `exit ${t.exitCode}`);
        this.checkCancel();
        const who = await this.host.wsl(['--distribution', name, '--exec', '/usr/bin/id', '-un'], { timeoutMs: 120_000, signal: this.signal });
        if (who.cancelled) { throw new Cancelled(); }
        const user = who.stdout.trim().split(/\r?\n/).pop()?.trim();
        if (who.exitCode !== 0 || user !== 'pebble') {
            throw new SetupError('restart-failed', `After the restart the default user is "${user ?? ''}" (exit ${who.exitCode}); "pebble" was expected.`, tail(this.lines(who), 4));
        }
    }

    /** Runs the shared validator and turns its report into the record that a commit stores. Reports every row as it arrives. */
    protected async runValidator(request: CheckRequest, identity: { distro: string; user: string; guid?: string; installId?: string }): Promise<{ report: CheckReport; record: ValidationRecord; ready: boolean }> {
        const rows = new RowProgress(FUNCTIONAL_IDS, Date.now());
        const report = await this.host.validate(request, this.signal, row => {
            this.progress('validate', rows.feed(row.id, row.status, Date.now()));
            this.stageMessage('validate', `${CHECKS[row.id]?.label ?? row.id}: ${row.status}`);
            this.log(`check ${row.id}: ${row.status} - ${clip(this.redact(row.detail), 200)}`);
        });
        this.snap.validation = report.rows.map(r => ({ id: r.id, label: r.label, status: r.status, required: r.required, detail: clip(this.redact(r.detail), 300) }));
        if (this.cancelRequested) { throw new Cancelled(); }
        const ready = report.ready && report.functional;
        const versions: Record<string, string> = {};
        for (const id of ['pebble-tool', 'sdk'] as const) { const v = report.rows.find(r => r.id === id)?.version; if (v) { versions[id] = v; } }
        if (versions['pebble-tool'] || versions.sdk) {
            this.snap.installed = { pebbleTool: versions['pebble-tool'], sdk: versions.sdk };
            this.log(`Versions in the runtime: pebble-tool ${versions['pebble-tool'] ?? 'unknown'}, SDK ${versions.sdk ?? 'unknown'}.`);
        }
        const record: ValidationRecord = {
            runtimeId: runtimeId({ distribution: identity.distro, user: identity.user }), validatedAt: now(), validatorVersion: report.validatorVersion,
            fingerprint: validationFingerprint({ guid: identity.guid, installId: identity.installId, versions, validatorVersion: report.validatorVersion }),
            ready, checks: report.rows.map(r => ({ id: r.id, status: r.status, required: r.required, version: r.version })),
        };
        return { report, record, ready };
    }

    /** What a committed setup selects: the managed runtime, or (an import under another name or user) that distribution and account. */
    protected commitChoice(j: SetupJournal): RuntimeChoice {
        const managed = managedRuntime();
        if (j.mode === 'fresh') { return { mode: 'managed' }; }
        const { user, home } = j.import!;
        if (!user || !home) { throw new SetupError('internal', 'The import has no user.'); }
        return j.runtime.distroName === managed.distribution && user === managed.user && home === managed.home ? { mode: 'managed' } : { mode: 'custom', distribution: j.runtime.distroName, user, home };
    }

    protected async validate(): Promise<void> {
        const j = this.journal!;
        const choice = this.commitChoice(j);
        const user = choice.mode === 'managed' ? managedRuntime().user : choice.user;
        this.action('validate', 'intent');
        const request: CheckRequest = choice.mode === 'managed' ? { mode: 'managed' } : { mode: 'custom', distribution: choice.distribution, user: choice.user };
        const { report, record, ready } = await this.runValidator(request, { distro: j.runtime.distroName, user, guid: j.runtime.guid, installId: j.runtime.installId });
        j.validation = { ready, at: record.validatedAt, record };
        this.action('validate', ready ? 'done' : 'failed');
        if (!ready) {
            const failing = report.rows.filter(r => r.required && r.status !== 'passed').map(r => `${CHECKS[r.id]?.label ?? r.id}: ${r.status} - ${clip(redactEvidence(r.detail), 200)}`);
            throw new SetupError('validation-failed', 'The new runtime did not pass the required checks.', failing);
        }
        this.report = report;
    }

    /** The commit point is this journal write: from here a crash is finished on the next launch, not rolled back. */
    protected async commit(): Promise<void> {
        const j = this.journal!;
        j.state = 'committing';
        this.action('commit', 'intent', 'host record, validation result, runtime choice');
        this.applyCommit(j);
    }

    protected applyCommit(j: SetupJournal): void {
        const recordFile = path.win32.join(j.root, 'state', `${j.runtime.distroName}.json`);
        const choice = this.commitChoice(j);
        let record: Record<string, unknown>;
        if (j.mode === 'import') {
            const imp = j.import!;
            // A new identity: the installId is this import's own. What the archive said about itself is kept as metadata only.
            record = {
                owner: 'pebble-workbench', distro: j.runtime.distroName, installId: j.runtime.installId, installPath: j.runtime.installPath,
                baseUrl: imp.archivePath, baseSha256: imp.expectedSha256, createdUtc: j.createdAt, status: 'provisioned', provisionRevision: null,
                lastProvisionUtc: now(), lastError: null, transactionId: j.transactionId,
                origin: 'local-archive', archive: { format: imp.format, bytes: imp.sourceBytes, importedUtc: now(), markerInArchive: imp.archiveMarker ?? null },
            };
        } else {
            const m = this.manifest();
            record = {
                owner: 'pebble-workbench', distro: j.runtime.distroName, installId: j.runtime.installId, installPath: j.runtime.installPath,
                baseUrl: j.runtime.baseUrl ?? m.base.url, baseSha256: j.runtime.baseSha256 ?? m.base.sha256, createdUtc: j.createdAt,
                status: 'provisioned', provisionRevision: m.provisionRevision, lastProvisionUtc: now(), lastError: null, transactionId: j.transactionId,
            };
        }
        try {
            J.writeAtomic(recordFile, JSON.stringify(record, undefined, 4) + '\n');
            if (j.validation?.record) { saveValidation(j.validation.record, this.validationFile); }
            saveRuntimeChoice(choice, this.configFile);
        } catch (e) {
            this.action('commit', 'failed', (e as Error).message);
            throw new SetupError('commit-failed', `The new runtime passed, but it could not be saved as the runtime in use: ${(e as Error).message}`);
        }
        j.committed = true;
        j.state = 'committed';
        this.action('commit', 'done');
    }

    protected finishReady(): void {
        const j = this.journal!;
        const report: CleanupReport = { ok: true, removed: [], remaining: [], notes: [] };
        this.removeTemp(j, report);
        if (report.remaining.length) { this.log(`Not removed: ${report.remaining.join('; ')}`); }
        J.archiveJournal(j.root);
        this.snap.metrics!.elapsedMs = Date.now() - Date.parse(this.snap.metrics!.startedAt);
        this.log(`${j.runtime.distroName} is ready and is now the runtime in use.`);
        this.setState('ready');
    }

    protected async finishCommit(): Promise<boolean> {
        const j = this.journal!;
        const identity = await this.verifyIdentity(j);
        if (identity.state !== 'owned') {
            this.snap.cleanup = { ok: false, removed: [], remaining: [`${j.runtime.distroName}: ${identity.state === 'doubt' ? identity.reason : 'it is no longer registered'}`], notes: ['The commit was not finished; nothing was removed.'] };
            this.setState('cleanup-incomplete');
            return false;
        }
        this.applyCommit(j);
        this.save();
        this.snap.metrics = { startedAt: j.createdAt, stageMs: {} };
        this.finishReady();
        return true;
    }

    protected async fail(e: unknown): Promise<void> {
        const j = this.journal!;
        const failure = this.failureOf(e);
        j.lastError = { code: failure.code, message: failure.message, stage: failure.stage };
        this.log(`Failed: ${failure.message}`);
        let cleanupNeeded = !!j.runtime.importIntent && j.runtime.importResult !== 'failed';
        if (failure.code === 'commit-failed') {
            cleanupNeeded = true;
        } else if (!cleanupNeeded) {
            // Nothing exists in WSL: clean the host-side files at once.
            const report: CleanupReport = { ok: true, removed: [], remaining: [], notes: [] };
            const discovery = j.runtime.importIntent ? await this.discover().catch(() => undefined) : undefined;
            if (j.runtime.importIntent && (!discovery || discovery.error || discovery.distributions.some(d => d.basePath && samePath(d.basePath, j.runtime.installPath)))) {
                cleanupNeeded = true;
            } else {
                this.removeInstallDir(j, report);
                this.removeTemp(j, report);
                cleanupNeeded = report.remaining.length > 0;
                if (!cleanupNeeded) { J.archiveJournal(j.root); }
            }
        }
        if (cleanupNeeded) {
            // A validated runtime whose commit failed stays "committing": the next launch finishes it rather than removing it.
            if (j.state !== 'committing') { j.state = 'failed'; }
            this.save();
        }
        this.snap.failure = { ...failure, cleanupNeeded };
        this.setState('failed');
    }

    // ---- Rollback ----

    protected async rollback(reason: 'cancel' | 'clean-up'): Promise<CleanupReport> {
        const j = this.journal!;
        const report: CleanupReport = { ok: false, removed: [], remaining: [], notes: [] };
        this.setState('rolling-back');
        if (j.committed) {
            report.notes.push('The setup had already been committed; the runtime was kept.');
            J.archiveJournal(j.root);
            report.ok = true;
            this.snap.cleanup = report;
            this.setState('idle');
            return report;
        }
        j.state = 'rolling-back';
        this.save();
        const name = j.runtime.distroName;
        if (j.runtime.importIntent) {
            const identity = await this.verifyIdentity(j);
            if (identity.state === 'doubt') {
                report.remaining.push(`WSL distribution ${name}: not removed, because ${identity.reason}`);
            } else if (identity.state === 'owned') {
                this.action('terminate', 'intent', `wsl --terminate ${name}`);
                const t = await this.host.wsl(['--terminate', name], { timeoutMs: 60_000 });
                this.action('terminate', t.exitCode === 0 ? 'done' : 'failed', `exit ${t.exitCode}`);
                // Once more, host-side only and right before the command: the registration is still the one this setup made.
                const again = await this.verifyIdentity(j, { marker: false });
                if (again.state !== 'owned') {
                    report.remaining.push(`WSL distribution ${name}: not removed, because ${again.state === 'doubt' ? again.reason : 'it disappeared while cleaning up'}`);
                } else {
                    this.action('unregister', 'intent', `wsl --unregister ${name} (${again.guid ?? 'no registry id'})`);
                    const u = await this.host.wsl(['--unregister', name], { timeoutMs: 5 * 60_000 });
                    const still = (await this.discover()).distributions.some(d => d.name.toLowerCase() === name.toLowerCase());
                    this.action('unregister', still ? 'failed' : 'done', `exit ${u.exitCode}`);
                    if (still) { report.remaining.push(`WSL distribution ${name}: wsl --unregister did not remove it (exit ${u.exitCode})`); } else { report.removed.push(`WSL distribution ${name}`); }
                }
            }
        }
        const registeredHere = j.runtime.installDirCreated && (await this.discover()).distributions.some(d => d.basePath && samePath(d.basePath, j.runtime.installPath));
        if (!registeredHere) { this.removeInstallDir(j, report); } else if (!report.remaining.length) { report.remaining.push(`${j.runtime.installPath}: still registered with WSL`); }
        this.removeTemp(j, report);
        report.ok = report.remaining.length === 0;
        this.snap.cleanup = report;
        if (report.ok) {
            this.action('rollback', 'done');
            J.archiveJournal(j.root);
            this.log(reason === 'cancel' ? 'Setup was cancelled and everything it created was removed.' : 'The incomplete setup was removed.');
            this.setState(reason === 'cancel' ? 'cancelled' : 'idle');
        } else {
            j.state = 'cleanup-incomplete';
            this.action('rollback', 'failed', report.remaining.join('; '));
            this.save();
            this.log(`Cleanup is incomplete: ${report.remaining.join('; ')}`);
            this.setState('cleanup-incomplete');
        }
        return report;
    }

    /**
     * Whether the registration under this transaction's name is the one it created. `owned` needs all of: not
     * committed, the name was free before, the registry's install folder is this transaction's new folder, that
     * folder holds this transaction's sentinel, the registry id (if one was seen) is unchanged, and the marker,
     * when readable, is this installation's.
     */
    protected async verifyIdentity(j: SetupJournal, options: { marker?: boolean } = {}): Promise<{ state: 'owned'; guid?: string } | { state: 'absent' } | { state: 'doubt'; reason: string }> {
        const doubt = (reason: string) => ({ state: 'doubt' as const, reason });
        const { distroName: name, installPath } = j.runtime;
        if (j.committed) { return doubt('the setup was already committed'); }
        if (j.runtime.preExisting) { return doubt(`${name} existed before this setup`); }
        if (!J.isOwnedInstallPath(j.root, installPath, name, j.transactionId)) { return doubt('the journal names a folder that this setup would not have created'); }
        const discovery = await this.discover();
        if (discovery.error) { return doubt(`WSL did not answer (${discovery.error})`); }
        const byName = discovery.distributions.find(d => d.name.toLowerCase() === name.toLowerCase());
        const atPath = discovery.distributions.filter(d => d.basePath && samePath(d.basePath, installPath));
        if (!byName) { return atPath.length ? doubt(`the new folder is registered under another name (${atPath[0].name})`) : { state: 'absent' }; }
        if (!byName.basePath) { return doubt(`WSL does not report where ${name} is installed`); }
        if (!samePath(byName.basePath, installPath)) { return doubt(`${name} is now registered at another folder, so it is not the distribution this setup created`); }
        const sentinel = this.readSentinel(installPath);
        if (sentinel !== j.transactionId) { return doubt('its install folder does not hold this setup\'s sentinel'); }
        if (j.runtime.guid && byName.guid && byName.guid !== j.runtime.guid) { return doubt('its registry id is not the one seen after the import'); }
        if (options.marker !== false) {
            const marker = await this.readMarker(name);
            // An imported archive's own marker is provenance: until this setup wrote its marker, a foreign one is expected.
            const foreignExpected = j.mode === 'import' && !j.runtime.markerObserved;
            if (marker.state === 'present' && marker.installId !== j.runtime.installId && !foreignExpected) { return doubt('its ownership marker belongs to another installation'); }
        }
        return { state: 'owned', guid: byName.guid };
    }

    protected readSentinel(installPath: string): string | undefined {
        try {
            const p = path.win32.join(installPath, J.SENTINEL);
            if (fs.lstatSync(p).isSymbolicLink()) { return undefined; }
            const v = JSON.parse(fs.readFileSync(p, 'utf8')) as { transactionId?: unknown };
            return typeof v.transactionId === 'string' ? v.transactionId : undefined;
        } catch { return undefined; }
    }

    /** Deletes the install folder only when it holds nothing but this transaction's sentinel (the distribution is unregistered). */
    protected removeInstallDir(j: SetupJournal, report: CleanupReport): void {
        const dir = j.runtime.installPath;
        if (!j.runtime.installDirCreated && !fs.existsSync(dir)) { return; }
        if (!fs.existsSync(dir)) { return; }
        if (!J.isOwnedInstallPath(j.root, dir, j.runtime.distroName, j.transactionId) || !J.isPlainDirectory(dir)) { report.remaining.push(`${dir}: not a folder this setup created`); return; }
        const entries = fs.readdirSync(dir);
        if (entries.some(e => e !== J.SENTINEL) || (entries.includes(J.SENTINEL) && this.readSentinel(dir) !== j.transactionId)) {
            report.remaining.push(`${dir}: not removed, it holds ${entries.filter(e => e !== J.SENTINEL).join(', ') || 'another sentinel'}`);
            return;
        }
        this.action('remove-install-dir', 'intent', dir);
        fs.rmSync(path.win32.join(dir, J.SENTINEL), { force: true });
        fs.rmdirSync(dir);
        const gone = !fs.existsSync(dir);
        this.action('remove-install-dir', gone ? 'done' : 'failed');
        (gone ? report.removed : report.remaining).push(dir);
    }

    protected removeTemp(j: SetupJournal, report: CleanupReport): void {
        const dir = j.tempDir;
        if (!fs.existsSync(dir)) { return; }
        if (!J.isOwnedTempDir(j.root, dir, j.transactionId) || !J.isPlainDirectory(dir)) { report.remaining.push(`${dir}: not a folder this setup created`); return; }
        this.action('remove-temp', 'intent', dir);
        fs.rmSync(dir, { recursive: true, force: true });
        const gone = !fs.existsSync(dir);
        this.action('remove-temp', gone ? 'done' : 'failed');
        (gone ? report.removed : report.remaining).push(dir);
    }

    /** A journal that cannot be trusted: nothing is removed. What may be left is listed, and the journal is set aside. */
    protected async reportCorrupt(reason: string): Promise<boolean> {
        const root = this.root!;
        const report: CleanupReport = { ok: false, removed: [], remaining: [], notes: [`The setup journal could not be used (${reason}), so nothing was removed automatically.`] };
        const discovery = await this.discover().catch(() => undefined);
        const wslRoot = path.win32.join(root, 'wsl');
        for (const d of discovery?.distributions ?? []) {
            if (d.basePath && path.win32.normalize(d.basePath).toLowerCase().startsWith(wslRoot.toLowerCase() + '\\') && fs.existsSync(path.win32.join(d.basePath, J.SENTINEL))) {
                report.remaining.push(`WSL distribution ${d.name} at ${d.basePath}: possibly left by an interrupted setup; check it and remove it yourself if it is not needed (wsl --unregister ${d.name} deletes all its data)`);
            }
        }
        for (const e of fs.existsSync(J.setupDir(root)) ? fs.readdirSync(J.setupDir(root)) : []) {
            if (/^tx-/.test(e)) { report.remaining.push(`${path.win32.join(J.setupDir(root), e)}: temporary files of an interrupted setup`); }
        }
        const aside = J.setAsideCorruptJournal(root);
        if (aside) { report.notes.push(`The journal was kept as ${aside}.`); }
        report.ok = report.remaining.length === 0;
        this.snap.cleanup = report;
        this.setState(report.ok ? 'idle' : 'cleanup-incomplete');
        return report.ok;
    }

    // ---- Helpers ----

    protected get signal(): AbortSignal { return this.controller?.signal ?? new AbortController().signal; }

    protected checkCancel(): void { if (this.cancelRequested) { throw new Cancelled(); } }

    protected discover(): Promise<WslDiscovery> {
        return discoverWsl(this.discoveryHost());
    }

    protected discoveryHost(): DiscoveryHost {
        return {
            wslInstalled: () => this.host.wslInstalled(),
            wsl: (args, timeoutMs, signal) => this.host.wsl(args, { timeoutMs, signal }),
            registry: () => this.host.registry(),
            readText: () => undefined,
            env: {},
        };
    }

    protected readMarker(name: string): Promise<Marker> {
        return readMarker(this.discoveryHost(), name, 'root');
    }

    protected assertNoCollision(discovery: WslDiscovery): void {
        const j = this.journal!;
        const { distroName: name, installPath } = j.runtime;
        const same = discovery.distributions.find(d => d.name.toLowerCase() === name.toLowerCase());
        if (same) {
            j.runtime.preExisting = true;
            throw new SetupError('name-collision', `A WSL distribution named ${same.name} already exists. Setup never replaces it: use it as an existing distribution, or remove it yourself first.`);
        }
        if (discovery.distributions.some(d => d.basePath && samePath(d.basePath, installPath)) || fs.existsSync(installPath)) {
            throw new SetupError('path-conflict', `The install folder ${installPath} is already in use.`);
        }
    }

    protected async ensureSpace(): Promise<void> {
        const needed = this.needBytes ?? this.minFreeBytes;
        const free = await this.host.freeBytes(this.root!);
        if (free < needed) {
            throw new SetupError('low-disk', `Only ${(free / GiB).toFixed(1)} GB is free on the drive of ${this.root}; setup needs at least ${(needed / GiB).toFixed(1)} GB. Free some space, then try again.`);
        }
    }

    protected provisionScript(): string { return path.win32.join(this.resources, 'runtime', 'scripts', 'provision.sh'); }

    protected manifestCache?: Manifest;
    protected manifest(): Manifest {
        if (this.manifestCache) { return this.manifestCache; }
        const file = path.join(this.resources, 'runtime', 'runtime-manifest.json');
        let m: Manifest;
        try { m = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { throw new SetupError('internal', `The runtime manifest cannot be read: ${(e as Error).message}`); }
        const ok = /^https:\/\//.test(m?.base?.url ?? '') && /^[0-9a-f]{64}$/.test(m.base.sha256 ?? '') && Number.isInteger(m.provisionRevision) && Array.isArray(m.apt?.packages)
            && typeof m.uv?.url === 'string' && typeof m.pebbleTool?.version === 'string' && typeof m.pebbleTool.minimumVersion === 'string'
            && typeof m.sdk?.version === 'string' && typeof m.sdk.minimumVersion === 'string' && typeof m.sdk.registry === 'string';
        if (!ok) { throw new SetupError('internal', 'The runtime manifest is incomplete.'); }
        return this.manifestCache = m;
    }

    protected lines(r: Pick<Run, 'stdout' | 'stderr'>): string[] {
        return `${r.stdout}\n${r.stderr}`.replace(/\0/g, '').split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(l => clip(this.redact(l), 300));
    }

    /** Takes personal folders out of what is shown and copied. */
    protected redact(text: string): string { return redactEvidence(text); }

    protected save(): void { if (this.journal) { J.saveJournal(this.journal); } }

    protected action(action: string, phase: 'intent' | 'done' | 'failed', detail?: string): void {
        const j = this.journal;
        if (!j) { return; }
        j.actions.push({ at: now(), action, phase, detail: detail && clip(redactEvidence(detail), 300) });
        this.save();
    }

    protected failureOf(e: unknown, mode: SetupMode = this.mode): SetupFailure {
        const error = e instanceof SetupError ? e : new SetupError('internal', `Unexpected error: ${(e as Error)?.message ?? String(e)}`);
        const notRetryable: FailureCode[] = ['unsupported-host', 'wsl-missing', 'name-collision', 'busy', 'interrupted-setup', 'archive-unsupported', 'archive-corrupt', 'archive-too-large', 'archive-unsafe',
            'not-rootfs', 'wrong-architecture', 'no-user', 'invalid-request'];
        const noFallbacks: FailureCode[] = ['busy', 'interrupted-setup', 'trust-required', 'invalid-request', 'user-choice'];
        return {
            code: error.code, stage: this.journal?.currentStage ?? this.currentStage, message: error.message, detail: error.detail, retryable: !notRetryable.includes(error.code),
            cleanupNeeded: false, links: error.links, fallbacks: noFallbacks.includes(error.code) ? [] : FALLBACKS_BY_MODE[mode], choices: error.choices,
        };
    }

    protected emptySnapshot(state: SetupState): SetupSnapshot {
        return { mode: this.mode, state, distroName: this.targetName, stages: STAGES_BY_MODE[this.mode].map(s => ({ ...s, state: 'pending' as StageState })), log: [], seq: this.snap?.seq ?? 0 };
    }

    protected emit(body: EventBody): void {
        const event = { transactionId: this.snap.transactionId ?? '', seq: ++this.snap.seq, at: now(), ...body } as SetupEvent;
        for (const l of this.listeners) { try { l(event); } catch { /* a listener never stops setup */ } }
    }

    protected setState(state: SetupState): void {
        this.snap.state = state;
        this.emitState();
    }

    protected emitState(): void {
        this.emit({ kind: 'state', state: this.snap.state, failure: this.snap.failure, cleanup: this.snap.cleanup });
    }

    protected log(line: string): void {
        const text = clip(this.redact(line.replace(/\0/g, '')), 400);
        this.snap.log.push(text);
        if (this.snap.log.length > 300) { this.snap.log.splice(0, this.snap.log.length - 300); }
        this.emit({ kind: 'log', line: text });
    }

    protected setStage(id: SetupStageId, patch: Partial<StageView>): void {
        const stage = this.snap.stages.find(s => s.id === id)!;
        Object.assign(stage, patch);
        this.emit({ kind: 'stage', stage: { ...stage } });
    }

    protected stageMessage(id: SetupStageId, message: string): void { this.setStage(id, { message }); }

    protected startStage(id: SetupStageId): void {
        this.currentStage = id;
        if (this.journal) { this.journal.currentStage = id; this.save(); }
        this.stageStarted.set(id, Date.now());
        if (this.snap.state !== 'cancelling') { this.snap.state = this.mode === 'existing' && id === 'inspect' ? 'discovering' : STATE_OF[id]; this.emitState(); }
        this.setStage(id, { state: 'running', startedAt: now() });
    }

    protected endStage(id: SetupStageId, state: StageState, message?: string): void {
        const j = this.journal;
        if (j && state === 'succeeded' && !j.completedStages.includes(id)) { j.completedStages.push(id); this.save(); }
        const started = this.stageStarted.get(id);
        if (started !== undefined && this.snap.metrics) { this.snap.metrics.stageMs[id] = Date.now() - started; }
        this.setStage(id, { state, endedAt: now(), ...(message ? { message } : {}) });
    }

    protected async stage<T>(id: SetupStageId, body: () => Promise<T>): Promise<T> {
        this.checkCancel();
        this.startStage(id);
        try {
            const result = await body();
            this.endStage(id, 'succeeded');
            return result;
        } catch (e) {
            this.endStage(id, e instanceof Cancelled || this.cancelRequested ? 'cancelled' : 'failed');
            throw e;
        }
    }
}
