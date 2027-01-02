import * as fs from 'node:fs';
import * as path from 'node:path';
import { usableFolder, usablePlace } from './host-path.js';
import { RUNTIME, RuntimeKind, WslProcess, WslResult, WslRunOptions, startPebbleUserProcess, startProcess, wslExePath } from './wsl.js';
import { PluginFixtures, ensurePluginFixtures, pluginFixturesPath, readPluginFixtures, renewExampleCalendar, resetPluginFixtures, writePluginFixtures } from './plugins.js';
import { forgetContentSizes, rememberContentSize, startContentSize } from './text-sizes.js';
import { PluginForm, pluginForms, pluginReading } from './plugin-forms.js';
import { LoadedPlugin, forgetPlugin, loadedPlugins, pluginPackagePath, verifiedPlugin } from './plugin-library.js';
import { AppConfigPage, AppConfigSession, InstalledApp, pypkjsPort, readInstalledApp } from './app-config.js';
import { ACCEL_LIMIT, ACCEL_PRESET_VALUES, AccelValue, BatteryState, COMPASS_CALIBRATIONS, CompassCalibration, DeviceState, HEART_RATE_QUALITIES, HEART_RATE_RANGE, HeartRateQuality, HeartRateReading, TimeFormat, controlUnavailable, deviceState, pcTimeFormat, pcTimeZone, watchTime, SLEEP_MAX_MINUTES, STEPS_MAX, SleepValue,
    CALORIES_MAX, CONTENT_SIZES, CaloriesValue, ContentSize, DISTANCE_MAX_METERS, contentSizeUnavailable } from './device.js';
import { PLUGIN_LIST, PLUGIN_REMOVE, PLUGIN_SET_READINGS, QemuPacket, accelPackets, appLaunchMessage, buttonPackets, buttonStatePackets, phoneConnectionPackets, pluginRequest, relayToEmulator } from './qemu-relay.js';
import { addHeaderEntries, compileCommandsStale, sourceFiles } from './cpp-context.js';
import { runningPebbleCommands } from './versions.js';
import { AppMessageEntry, PinForm, SEND_NOTIFICATION, TestNotification, appMessageArgs, checkNotification, checkPinId, pinFromForm, pinFromJson, readMessageKeys } from './phone.js';
import { DataLoggingSession, DictationReply, LIST_DATA_LOGGING, MicInput, MicPermissionState, dataLoggingDownloadArgs, dictationArgs, micArgs, micPermissionArgs, micSummary, parseDataLoggingList } from './voice.js';
import { EMULATOR_STORAGE, STORAGE_FULL_ACTION, StorageAction, StorageReport, parseStorage, storageFull } from './emulator-storage.js';
import { screenFileName } from './screen-recording.js';
import { locateNativeTools } from './native-tools.js';
import { SharedWork, WorkflowUse, folderKey } from './shared-work.js';
import { PlatformLimits, PlatformSize, parsePlatformLimits, withLimits } from './app-size.js';
import { ArtifactStatus, artifactStatus, builtSizes, findPbw, hashInputs, recordBuild, recordFailedBuild } from './artifact.js';
import { CrashReport, CrashWatcher, InstalledBuild, explainCrash, installedBuild } from './crash.js';
import { NewProjectOptions, PACKAGE_RUN_MESSAGE, ProjectKind, alloySpaceProblem, newProjectArgs, rewriteTargetPlatforms } from './new-project.js';

/** The tested versions (`testedVersion` in runtime/runtime-manifest.json). */
export const EXPECTED_VERSIONS = { pebbleTool: '5.4.0', sdk: '4.44' } as const;
/** The official instructions for pebble-tool and the SDK. */
export const PEBBLE_INSTALL_URL = 'https://developer.repebble.com/sdk/';
/** From this version on, pebble-tool is used without a warning (`minimumVersion` in the same file). */
export const MINIMUM_PEBBLE_TOOL = '5.3.0';
export const PLATFORMS = ['aplite', 'basalt', 'chalk', 'diorite', 'emery', 'flint', 'gabbro'] as const;
export type Platform = typeof PLATFORMS[number];
export const DEFAULT_PLATFORM: Platform = 'emery';

/**
 * How to set up the runtime. The installed app sets PEBBLE_WORKBENCH_RESOURCES to its resources
 * folder, which contains runtime\scripts and docs\setup.md; a source checkout uses the repository.
 */
function provisionHint(): string {
    if (!RUNTIME.managed) { return `Fix it in ${RUNTIME.distribution}, or choose another runtime with Pebble > Runtime Setup.`; }
    return managedSetupHint();
}

/**
 * How to create Pebble-Dev on this PC. The installed app creates it with Runtime Setup; a source checkout
 * (no PEBBLE_WORKBENCH_RESOURCES) can also run the repository's script, which `command` gives.
 */
export function managedSetupAdvice(): { note: string; command?: string; guide?: string } {
    const resources = process.env.PEBBLE_WORKBENCH_RESOURCES;
    if (!resources) { return { note: 'Provision or repair it from the repository in Windows PowerShell.', command: managedRepairCommand() }; }
    const guide = path.win32.join(resources, 'docs', 'setup.md');
    return { note: `Create it with Pebble > Runtime Setup...: choose Create a new development environment. Details: ${guide}`, guide };
}

/** The same script without an archive: on an existing Pebble-Dev it checks ownership and provisions again. */
export function managedRepairCommand(): string {
    const resources = process.env.PEBBLE_WORKBENCH_RESOURCES;
    const script = resources ? `"${path.win32.join(resources, 'runtime', 'scripts', 'create-runtime.ps1')}"` : 'runtime\\scripts\\create-runtime.ps1';
    return `powershell -NoProfile -ExecutionPolicy Bypass -File ${script}`;
}

/** The one-line form for diagnostics. */
export function managedSetupHint(): string {
    const { note, command } = managedSetupAdvice();
    return command ? `Provision or repair it from the repository with: ${command}` : note;
}

export interface Diagnostic {
    severity: 'error' | 'warning' | 'info';
    message: string;
    /** What the user can do about it. */
    action?: string;
}

export interface RuntimeStatus {
    ready: boolean;
    /** The runtime that was checked. */
    kind?: RuntimeKind;
    /** Where it is, for messages ("in Pebble-Dev", "on this computer"). */
    where?: string;
    distribution?: string;
    user?: string;
    managed?: boolean;
    pebbleTool?: string;
    sdk?: string;
    diagnostics: Diagnostic[];
}

export interface PebbleProject {
    dir: string;
    name: string;
    displayName?: string;
    targetPlatforms?: string[];
    /** pebble.projectType as written: 'package' (a library, built to dist.zip), 'moddable' (Alloy), 'plugin'; undefined for a C app. */
    projectType?: string;
    /** Undefined without a valid "uuid" in package.json. */
    app?: InstalledApp;
}

export interface OperationResult {
    ok: boolean;
    diagnostics: Diagnostic[];
    projectDir?: string;
    pbw?: string;
    /** Windows path of a package's dist.zip, after its Build. */
    dist?: string;
    /** Windows path of a screenshot taken by an emulator command. */
    screenshot?: string;
    /** Windows paths of the screenshots of every platform, or of a downloaded data logging session. */
    files?: string[];
    /** Compiler errors and warnings of a build, with Windows paths (for problem markers). */
    problems?: CompilerProblem[];
    durationMs?: number;
    /** The output channel that has the details of a failure, when it is not the one of the operation (a Run's emulator stages: Pebble Logs). */
    output?: 'build' | 'logs';
    /**
     * A Run, Start or Restart found a running emulator of its platform that this workflow did not start (a
     * terminal's, an earlier session's) and stopped nothing: asked, the user may run again with `replaceForeign`.
     */
    foreignEmulator?: {
        platform: Platform;
        processes: string[];
        /** It belongs to another Workbench window (whose last project is named), which `replaceForeign` then stops it in. */
        otherWindow?: { project?: string };
    };
    /** The app was refused because the storage of this platform's emulator is full; a restart cleans it. */
    storageFull?: Platform;
}

/** How a Run, Start or Restart treats a running emulator of its platform that this workflow did not start, also another window's. */
export interface DeployOptions {
    /** Stop it (the user agreed). Without this the operation ends with `foreignEmulator` and stops nothing. */
    replaceForeign?: boolean;
}

export const BUTTONS = ['back', 'up', 'select', 'down'] as const;
export type WatchButton = typeof BUTTONS[number];

/** Emulator controls: one pebble-tool command each, except buttons and the phone connection (qemu-relay.ts). */
export const TAP_DIRECTIONS = ['x+', 'x-', 'y+', 'y-', 'z+', 'z-'] as const;
export const ACCEL_PRESETS = ['tilt-left', 'tilt-right', 'tilt-forward', 'tilt-back', 'gravity+x', 'gravity-x', 'gravity+y', 'gravity-y', 'gravity+z', 'gravity-z', 'none'] as const;

export type EmulatorCommand =
    /**
     * A click: `durationMs` above the default 100 ms is a long press. With `action` the button is only pressed
     * down or let go, so it can be held for as long as the user holds it.
     */
    | { kind: 'button'; button: WatchButton; durationMs?: number; action?: 'down' | 'up' }
    | { kind: 'battery'; percent: number; charging: boolean }
    /** What the watch shows next (YYYY-MM-DDTHH:MM:SS), or the time now when omitted, in an IANA time zone (this PC's when omitted). */
    | { kind: 'datetime'; local?: string; zone?: string }
    | { kind: 'timeFormat'; format: TimeFormat }
    | { kind: 'bluetooth'; connected: boolean }
    | { kind: 'compass'; heading: number; calibration: CompassCalibration }
    | { kind: 'tap'; direction: typeof TAP_DIRECTIONS[number] }
    /** A motion preset of `pebble emu-accel`, or one position of the accelerometer in milli-g. */
    | { kind: 'accel'; preset: typeof ACCEL_PRESETS[number] }
    | ({ kind: 'accel'; preset?: undefined } & AccelValue)
    | { kind: 'heartRate'; bpm: number; quality: HeartRateQuality }
    | { kind: 'steps'; count: number }
    | { kind: 'sleep'; minutes: number; restfulMinutes: number }
    | { kind: 'distance'; meters: number }
    | { kind: 'calories'; active: number; resting: number }
    | { kind: 'activeTime'; minutes: number }
    /** Shows or hides the timeline Quick View over the watchface, which shrinks the unobstructed area. */
    | { kind: 'quickView'; on: boolean }
    /** The system text size (Settings > Display > Text size on the watch). */
    | { kind: 'contentSize'; size: ContentSize }
    /** Where the phone is, or `null`: looked up from the IP address again, as a new emulator does. */
    | { kind: 'location'; latitude: number; longitude: number }
    | { kind: 'location'; latitude: null; longitude?: undefined }
    | { kind: 'screenshot'; dir: string }
    /** A notification from the simulated phone (libpebble2's Notifications, through the emulator's pypkjs). */
    | ({ kind: 'notification' } & TestNotification)
    /** A timeline pin of the running app, from the pin form or a pin's JSON (`pebble insert-pin`). */
    | { kind: 'insertPin'; form: PinForm; json?: undefined }
    | { kind: 'insertPin'; json: string; form?: undefined }
    | { kind: 'deletePin'; id: string }
    /** An AppMessage to the running app (`pebble send-app-message`); keys by name (the app's message keys) or number. */
    | { kind: 'appMessage'; entries: AppMessageEntry[] }
    /** Answers every dictation session with this reply until it is changed, or `null` stops it (`pebble transcribe`, which runs until then). */
    | { kind: 'dictation'; reply: DictationReply | null }
    /** Plays into the watch's microphone until the input ends, or `null` stops it (`pebble emu-mic`). */
    | { kind: 'mic'; input: MicInput | null }
    /** The running app's microphone permission, as its user would set it in the phone app (`pebble emu-permission`). */
    | { kind: 'micPermission'; state: MicPermissionState }
    /** Lists the watch's data logging sessions (`pebble data-logging list`). */
    | { kind: 'dataLogging' }
    /** Downloads one data logging session into a new file in `dir` (`pebble data-logging download`). */
    | { kind: 'dataLogDownload'; sessionId: number; dir: string };

const MIN_PRESS_MS = 100, HOLD_LIMIT_MS = 30_000, RELEASE_RETRY_MS = 500;
const err = (message: string, action?: string): Diagnostic => ({ severity: 'error', message, action });
const olderThan = (version: string | undefined, tested: string) => !!version && version.localeCompare(tested, 'en', { numeric: true }) < 0;

// Strips ANSI colour codes that pebble-tool writes even when not attached to a terminal.
// eslint-disable-next-line no-control-regex
export const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');

/** Checks WSL, the runtime in use (for Pebble-Dev also its ownership marker) and pebble-tool, in that order. */
export async function detectRuntime(): Promise<RuntimeStatus> {
    const { kind, distribution, user, managed, where } = RUNTIME;
    return { ...await probeRuntime(), kind, distribution, user, managed, where };
}

async function probeRuntime(): Promise<RuntimeStatus> {
    if (RUNTIME.configError) {
        return { ready: false, diagnostics: [err(RUNTIME.configError, 'Choose a runtime again with Pebble > Runtime Setup.')] };
    }
    if (RUNTIME.kind === 'native') { return probeNative(); }
    if (!fs.existsSync(wslExePath())) {
        return { ready: false, diagnostics: [err('WSL is not installed.', 'Install WSL 2 (run "wsl --install" in an administrator terminal, then restart Windows). ' + provisionHint())] };
    }
    const list = await startProcess(wslExePath(), ['--list', '--quiet'], { timeoutMs: 30_000 }).result;
    if (list.exitCode !== 0) {
        const detail = (list.stdout + list.stderr).trim();
        // An empty distro list makes wsl.exe exit non-zero too.
        return { ready: false, diagnostics: [err(`WSL did not list distributions (exit ${list.exitCode}): ${detail}`, 'Check WSL with "wsl --status". ' + provisionHint())] };
    }
    const names = list.stdout.split(/\r?\n/).map(s => s.replace(/\0/g, '').trim());
    if (!names.includes(RUNTIME.distribution)) {
        return { ready: false, diagnostics: [err(RUNTIME.managed ? `The managed runtime "${RUNTIME.distribution}" is not installed.` : `The distribution "${RUNTIME.distribution}" is not installed.`, provisionHint())] };
    }
    // Only Pebble-Dev has to be ours; a distribution the user selected is theirs and is not marked.
    const marker = RUNTIME.managed && await startPebbleUserProcess('/usr/bin/test', ['-f', RUNTIME.ownerMarker], undefined, { timeoutMs: 60_000 }).result;
    if (marker && marker.exitCode !== 0) {
        return {
            ready: false, diagnostics: [err(
                `"${RUNTIME.distribution}" exists but has no Pebble Workbench ownership marker (${RUNTIME.ownerMarker}); it is not used.`,
                'If you created it yourself, rename or remove it, then provision the managed runtime. ' + provisionHint())]
        };
    }
    return pebbleToolStatus(provisionHint());
}

/** The same for a native runtime; what is missing on the computer is in its checks (runtime-check.ts). */
async function probeNative(): Promise<RuntimeStatus> {
    await locateNativeTools();
    const install = 'Use Pebble > Runtime Setup.';
    if (!fs.existsSync(RUNTIME.pebbleTool)) {
        return { ready: false, diagnostics: [err(`pebble-tool was not found (${RUNTIME.pebbleTool}).`, install)] };
    }
    return pebbleToolStatus(install);
}

/** pebble-tool and its active SDK; `hint` is what to do when one is missing. */
async function pebbleToolStatus(hint: string): Promise<RuntimeStatus> {
    const version = await startPebbleUserProcess(RUNTIME.pebbleTool, ['--version'], undefined, { timeoutMs: 60_000 }).result;
    const match = /Pebble Tool v(\S+)(?: \(active SDK: v([^)]+)\))?/.exec(version.stdout);
    if (version.exitCode !== 0 || !match) {
        return { ready: false, diagnostics: [err(`pebble-tool did not run (exit ${version.exitCode}): ${(version.stderr || version.stdout).trim()}`, hint)] };
    }
    const status: RuntimeStatus = { ready: true, pebbleTool: match[1], sdk: match[2], diagnostics: [] };
    if (!status.sdk) {
        status.ready = false;
        status.diagnostics.push(err(`No Pebble SDK is active ${RUNTIME.where}.`, hint));
    } else if (olderThan(status.pebbleTool, MINIMUM_PEBBLE_TOOL) || olderThan(status.sdk, EXPECTED_VERSIONS.sdk)) {
        // Only an older version is worth a warning; a newer one can be used.
        status.diagnostics.push({
            severity: 'warning',
            message: `Runtime has pebble-tool ${status.pebbleTool} / SDK ${status.sdk}; Pebble Workbench was tested with ${EXPECTED_VERSIONS.pebbleTool} / ${EXPECTED_VERSIONS.sdk}.`,
        });
    }
    return status;
}

/** Reads a standard Pebble project (package.json with a "pebble" section) from a folder of this computer. */
export function readProject(dir: string): { project?: PebbleProject; diagnostic?: Diagnostic } {
    if (!usableFolder(dir)) {
        return { diagnostic: err(`Projects must be ${usablePlace()}${RUNTIME.kind === 'wsl' ? ' (for example C:\\...)' : ''}; got ${dir}`) };
    }
    const pkgPath = path.join(dir, 'package.json');
    if (!fs.existsSync(pkgPath)) {
        if (fs.existsSync(path.join(dir, 'appinfo.json'))) {
            return { diagnostic: err('This is an old appinfo.json project.', 'Convert it with "pebble convert-project" (in a terminal in the runtime), then reopen it.') };
        }
        return { diagnostic: err(`No Pebble project in ${dir} (package.json not found).`, 'Open a Pebble project folder (File > Open Folder) or create one (Pebble > New Project).') };
    }
    let pkg: { name?: unknown; pebble?: Record<string, unknown> };
    try {
        pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    } catch (e) {
        return { diagnostic: err(`package.json is not valid JSON: ${(e as Error).message}`, 'Fix package.json and try again.') };
    }
    if (!pkg.pebble || typeof pkg.pebble !== 'object') {
        return { diagnostic: err(`${pkgPath} has no "pebble" section, so this is not a Pebble project.`, 'Open a Pebble project folder or create one (Pebble > New Project).') };
    }
    const name = typeof pkg.name === 'string' ? pkg.name : path.basename(dir);
    return {
        project: {
            dir,
            name,
            displayName: typeof pkg.pebble.displayName === 'string' ? pkg.pebble.displayName : undefined,
            targetPlatforms: Array.isArray(pkg.pebble.targetPlatforms) ? pkg.pebble.targetPlatforms.filter((p): p is string => typeof p === 'string') : undefined,
            projectType: typeof pkg.pebble.projectType === 'string' ? pkg.pebble.projectType : undefined,
            app: readInstalledApp(pkg.pebble, name),
        }
    };
}

/** The path for the runtime's tools: converted with the distro's own wslpath (no string rewriting); a native runtime has the same paths. */
export async function toLinuxPath(windowsPath: string): Promise<string> {
    if (RUNTIME.kind === 'native') { return windowsPath; }
    const r = await startPebbleUserProcess('/usr/bin/wslpath', ['-u', windowsPath], undefined, { timeoutMs: 30_000 }).result;
    const out = r.stdout.trim();
    if (r.exitCode !== 0 || !out.startsWith('/')) {
        throw new Error(`wslpath could not convert ${windowsPath}: ${r.stderr.trim() || out}`);
    }
    return out;
}

/** First compiler errors and the waf summary from a failed build. */
export interface CompilerProblem {
    /** Path on this computer (with WSL a drive path, or a \\wsl.localhost UNC path for SDK headers). */
    file: string;
    /** 1-based. */
    line: number;
    column: number;
    severity: 'error' | 'warning' | 'info';
    message: string;
}

/** Maps a path from gcc/waf output (relative to <project>/build, or absolute) to this computer: from WSL /mnt/<drive>/... or /home/pebble/... to Windows. */
export function toWindowsPath(file: string, projectDir: string): string {
    if (RUNTIME.kind === 'native') { return path.resolve(projectDir, 'build', file); }
    const mnt = /^\/mnt\/([a-z])\/(.*)$/.exec(file);
    if (mnt) { return `${mnt[1].toUpperCase()}:\\${mnt[2].replace(/\//g, '\\')}`; }
    if (file.startsWith('/')) { return `\\\\wsl.localhost\\${RUNTIME.distribution}${file.replace(/\//g, '\\')}`; }
    return path.win32.resolve(projectDir, 'build', file);
}

/**
 * gcc diagnostics (`file:line:col: error|warning|note: message`) from a build. waf compiles once per
 * target platform, so identical diagnostics are reported once.
 */
export function parseCompilerProblems(output: string, projectDir: string): CompilerProblem[] {
    const seen = new Set<string>();
    const problems: CompilerProblem[] = [];
    for (const line of stripAnsi(output).split(/\r?\n/)) {
        const m = /^(.+?):(\d+):(\d+): (fatal error|error|warning|note): (.*)$/.exec(line.trim());
        if (!m) { continue; }
        const severity = m[4] === 'warning' ? 'warning' : m[4] === 'note' ? 'info' : 'error';
        const p: CompilerProblem = { file: toWindowsPath(m[1], projectDir), line: Number(m[2]), column: Number(m[3]), severity, message: m[5] };
        const key = `${p.file}|${p.line}|${p.column}|${p.severity}|${p.message}`;
        if (!seen.has(key)) { seen.add(key); problems.push(p); }
    }
    return problems;
}

export function summarizeBuildFailure(output: string, exitCode: number | null): Diagnostic {
    const lines = stripAnsi(output).split(/\r?\n/);
    const errors = lines.filter(l => /:\d+(:\d+)?: (fatal )?error: /.test(l));
    if (errors.length > 0) {
        const first = errors[0].replace(/^(\.\.\/)+/, '');
        return err(`Build failed with ${errors.length} compiler error${errors.length > 1 ? 's' : ''}. First: ${first}`, 'Fix the error shown in the Pebble Build output, then build again.');
    }
    const tail = lines.filter(l => l.trim()).slice(-3).join(' | ');
    return err(`Build failed (exit ${exitCode}). ${tail}`, 'See the Pebble Build output for details.');
}

/**
 * The `pebble` user's emulator processes in the managed runtime (QEMU, pypkjs, websockify), as
 * "pid name" lines. Exact process names / module arguments only, so editors or shells are not matched.
 */
export async function findEmulatorProcesses(): Promise<string[]> {
    return (await listEmulatorProcesses()).map(p => p.id);
}

/** An emulator process: "pid name" as findEmulatorProcesses lists it, and its command line. */
export interface EmulatorProcess { id: string; command: string }

/** findEmulatorProcesses with each process's command line. */
export async function listEmulatorProcesses(): Promise<EmulatorProcess[]> {
    const r = await startPebbleUserProcess('/usr/bin/pgrep', ['-u', RUNTIME.user, '-a', '-f', '^(qemu-pebble |[^ ]*python[^ ]* -m (pypkjs|websockify) )'], undefined, { timeoutMs: 30_000 }).result;
    if (r.exitCode === 1) { return []; }
    if (r.exitCode !== 0) { throw new Error(`Could not list emulator processes (pgrep exit ${r.exitCode}): ${r.stderr.trim()}`); }
    return r.stdout.split('\n').filter(l => l.trim()).map(l => {
        const [pid, ...cmd] = l.trim().split(' ');
        const name = cmd[0].endsWith('qemu-pebble') ? 'qemu-pebble' : cmd[cmd.indexOf('-m') + 1];
        return { id: `${pid} ${name}`, command: cmd.join(' ') };
    });
}

/**
 * The emulator processes that one start of this workflow launched, told apart from every other emulator of
 * the user: the QEMU that the QEMU wrapper started on VNC display `vnc` (allocated free for that start, the
 * wrapper's last argument), and the pypkjs that pebble-tool connected to that QEMU (`--qemu localhost:<port>`,
 * one of the QEMU's `-serial` ports: `tcp:127.0.0.1:<port>,...` from the wrapper, `tcp::<port>,...` from
 * pebble-tool alone). Empty when that QEMU is not running.
 */
export function launchedOnDisplay(processes: EmulatorProcess[], vnc: number): string[] {
    const qemu = processes.find(p => p.id.endsWith(' qemu-pebble') && new RegExp(`(^| )-vnc 127\\.0\\.0\\.1:${vnc}( |$)`).test(p.command));
    if (!qemu) { return []; }
    const ports = [...qemu.command.matchAll(/(?:^| )tcp:(?:127\.0\.0\.1)?:(\d+),/g)].map(m => m[1]);
    const pypkjs = processes.filter(p => p.id.endsWith(' pypkjs') && ports.includes(/(?:^| )--qemu localhost:(\d+)( |$)/.exec(p.command)?.[1] ?? ''));
    return [qemu.id, ...pypkjs.map(p => p.id)];
}

/**
 * Removes pebble-tool's emulator state file (`/tmp/pb-emulator.json`, internal to pebble-tool 5.3.0)
 * when no emulator process of the pebble user is running, so every entry in it is stale. pebble-tool
 * probes stale PIDs with os.kill(pid, 0) and handles only ESRCH; when WSL has reused such a PID for
 * a root-owned process it raises PermissionError and `pebble install` fails (upstream
 * issue candidate). Does nothing while an emulator runs.
 */
export async function clearStaleEmulatorState(): Promise<void> {
    if ((await findEmulatorProcesses()).length > 0) { return; }
    await startPebbleUserProcess('/usr/bin/rm', ['-f', '/tmp/pb-emulator.json'], undefined, { timeoutMs: 30_000 }).result;
}

/**
 * How Workbench shows an emulator. pebble-tool's --vnc mode allows one emulator only (fixed VNC
 * display :1 and websockify 6080; it kills every other VNC emulator), so Workbench runs pebble-tool without
 * --vnc. There pebble-tool keeps one emulator per platform, with its own ports and data, but shows it in an
 * SDL window. PEBBLE_QEMU_PATH, which pebble-tool reads, names QEMU_VNC_WRAPPER: the same QEMU command with
 * its display on a VNC display of its own on loopback instead, and its serial, debugger and monitor ports, which
 * pebble-tool opens on every network interface, on loopback too. A websockify per emulator (pebble-tool's own
 * module) gives the panel that display, on loopback too.
 */
export interface EmulatorDisplay {
    /** QEMU's VNC display number: it listens on 127.0.0.1:5900+vnc. */
    vnc: number;
    /** websockify's port on 127.0.0.1. */
    wsPort: number;
}
export const displayEndpoint = (d: EmulatorDisplay) => `ws://127.0.0.1:${d.wsPort} (websockify) -> 127.0.0.1:${5900 + d.vnc} (QEMU VNC display :${d.vnc})`;

/** Most emulators that run at once; each takes about 160 MB in the runtime (QEMU, pypkjs, websockify). */
export const MAX_EMULATORS = 4;

/**
 * For PEBBLE_QEMU_PATH: drops -display, mutes audio, keeps the TCP ports on loopback and adds the VNC display in
 * PEBBLE_WORKBENCH_VNC; other calls (--version) pass through.
 */
export const QEMU_VNC_WRAPPER = [
    '#!/bin/sh',
    '# Pebble Workbench: pebble-tool\'s QEMU command with its display on the local VNC display in $PEBBLE_WORKBENCH_VNC (127.0.0.1:N) instead of a window, and its ports on 127.0.0.1 only.',
    'set -eu',
    'case " $* " in *" -machine "*) ;; *) exec qemu-pebble "$@" ;; esac',
    'vnc=${PEBBLE_WORKBENCH_VNC:?PEBBLE_WORKBENCH_VNC is not set}',
    'prev=',
    'for a do',
    '  shift',
    '  case $prev in',
    '    -display) prev=; continue ;;',
    '    -audio) a=$(printf %s "$a" | sed "s/driver=[a-z]*/driver=none/") ;;',
    '    -serial|-gdb|-monitor) case $a in tcp::*) a=tcp:127.0.0.1:${a#tcp::} ;; esac ;;',
    '  esac',
    '  prev=$a',
    '  [ "$a" = -display ] && continue',
    '  set -- "$@" "$a"',
    'done',
    'bios=$(dirname "$(command -v qemu-pebble)")/../lib/pc-bios',
    'exec qemu-pebble "$@" -L "$bios" -vnc "$vnc"',
].join('\n') + '\n';

/** Writes the wrapper next to the plugin data (on Windows, LF line ends) and returns its Linux path. */
export async function qemuVncWrapper(): Promise<string> {
    const file = path.join(path.dirname(pluginFixturesPath()), 'qemu-vnc.sh');
    const fresh = !fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== QEMU_VNC_WRAPPER;
    if (fresh) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, QEMU_VNC_WRAPPER);
    }
    const linux = await toLinuxPath(file);
    // Drives mounted with metadata keep Linux modes; without, every file is executable and this changes nothing.
    if (fresh) { await startPebbleUserProcess('/usr/bin/chmod', ['755', linux], undefined, { timeoutMs: 30_000 }).result; }
    return linux;
}

/** Picks a VNC display (11-99, none of `used`) and a websockify port that are free on loopback in the runtime. */
const DISPLAY_PROBE = [
    'import socket, sys',
    'used = {int(a) for a in sys.argv[1:]}',
    'def free(port):',
    '    s = socket.socket()',
    '    try:',
    "        s.bind(('127.0.0.1', port)); return True",
    '    except OSError:',
    '        return False',
    '    finally:',
    '        s.close()',
    'vnc = next(n for n in range(11, 100) if n not in used and free(5900 + n))',
    "s = socket.socket(); s.bind(('127.0.0.1', 0)); ws = s.getsockname()[1]; s.close()",
    'print(vnc, ws)',
].join('\n');

async function allocateDisplay(used: number[]): Promise<EmulatorDisplay> {
    const r = await startPebbleUserProcess(RUNTIME.pebbleToolPython, ['-c', DISPLAY_PROBE, ...used.map(String)], undefined, { timeoutMs: 30_000 }).result;
    const m = /^(\d+) (\d+)$/.exec(r.stdout.trim());
    if (r.exitCode !== 0 || !m) { throw new Error(`No free local display for the emulator (exit ${r.exitCode}): ${(r.stderr || r.stdout).trim()}`); }
    return { vnc: Number(m[1]), wsPort: Number(m[2]) };
}

/** Whether an RFB server greets at ws://127.0.0.1:port within timeoutMs (WSL forwards loopback ports to Windows). */
async function displayAnswers(wsPort: number, timeoutMs: number): Promise<boolean> {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
        const greeted = await new Promise<boolean>(resolve => {
            const ws = new WebSocket(`ws://127.0.0.1:${wsPort}/`, ['binary']);
            ws.binaryType = 'arraybuffer';
            const timer = setTimeout(() => { ws.close(); resolve(false); }, 2000);
            ws.onmessage = e => { clearTimeout(timer); ws.close(); resolve(Buffer.from(e.data as ArrayBuffer).toString('latin1').startsWith('RFB ')); };
            ws.onerror = () => { clearTimeout(timer); resolve(false); };
        });
        if (greeted) { return true; }
        await new Promise(resolve => setTimeout(resolve, 300));
    }
    return false;
}

export interface EmulatorSession {
    version: string;
    /** pebble-tool's --vnc mode (display :1); Workbench's own emulators run without it. */
    vnc: boolean;
    summary: string;
    /** QEMU, pypkjs and websockify as findEmulatorProcesses lists them ("pid name"). */
    processes: string[];
    /** The port that pebble-tool chose for pypkjs. */
    port?: number;
}

/**
 * pebble-tool's recorded emulators of one platform, from its state file (internal to pebble-tool 5.3.0,
 * see clearStaleEmulatorState). Recorded PIDs may be stale; findEmulatorProcesses lists the live ones.
 */
export async function emulatorSessions(platform: string): Promise<EmulatorSession[]> {
    const r = await startPebbleUserProcess('/usr/bin/cat', ['/tmp/pb-emulator.json'], undefined, { timeoutMs: 30_000 }).result;
    if (r.exitCode !== 0) { return []; }
    type Entry = { qemu?: { pid?: number; vnc?: boolean }; pypkjs?: { pid?: number; port?: number }; websockify?: { pid?: number } } | null;
    const versions = (JSON.parse(r.stdout) as Record<string, Record<string, Entry>>)[platform] ?? {};
    return Object.entries(versions).filter((e): e is [string, NonNullable<Entry>] => !!e[1]).map(([version, v]) => ({
        version, vnc: v.qemu?.vnc === true, port: v.pypkjs?.port,
        processes: [`${v.qemu?.pid} qemu-pebble`, `${v.pypkjs?.pid} pypkjs`, ...(v.websockify ? [`${v.websockify.pid} websockify`] : [])],
        summary: `${platform} ${version}: QEMU pid ${v.qemu?.pid} (${v.qemu?.vnc ? 'pebble-tool VNC :1' : 'no pebble-tool VNC'}), pypkjs pid ${v.pypkjs?.pid} port ${v.pypkjs?.port}`
            + (v.websockify ? `, websockify pid ${v.websockify.pid}` : ''),
    }));
}

/** The SDK that pebble-tool would use now, from `pebble --version`. */
async function currentSdk(): Promise<string | undefined> {
    const r = await startPebbleUserProcess(RUNTIME.pebbleTool, ['--version'], undefined, { timeoutMs: 60_000 }).result;
    return /\(active SDK: v([^)]+)\)/.exec(r.stdout)?.[1];
}

export type Operation ='none' | 'creating' | 'building' | 'cleaning' | 'installing' | 'stopping' | 'versions' | 'screenshots';

/** A running emulator of this workflow, as the panel lists it. */
export interface EmulatorInfo {
    /** Stays the same for one start of the emulator; a restart gives a new one. */
    id: string;
    platform: Platform;
    sdk: string;
    /** Name of the app last installed into it. */
    app?: string;
    /** A Run or Restart is installing into it now. */
    installing: boolean;
}

export interface WorkflowState {
    operation: Operation;
    /** True while the emulator the panel shows (the active one) runs: the panel connects to its display. */
    emulatorRunning: boolean;
    /** The platform of the active emulator (while one starts, of the one starting), not the one selected for the next Run. */
    platform?: Platform;
    projectDir?: string;
    /** The app of the active emulator's last install. */
    app?: InstalledApp;
    /** What was last sent to the active emulator. */
    device?: DeviceState;
    /** Id of the open app settings page, if any (see openAppConfig). */
    configSession?: string;
    /** Every emulator of this workflow, in pebble-tool's platform order. Selecting one only changes the active one. */
    emulators?: EmulatorInfo[];
    /** Id of the active emulator. */
    activeEmulator?: string;
    /** WebSocket URL of the active emulator's display (loopback websockify). */
    display?: string;
}

export interface WorkflowEvents {
    onOutput(channel: 'build' | 'logs', text: string): void;
    onState(state: WorkflowState): void;
    /** An app crashed; its log lines are in the 'logs' output already. The same crash of one install is reported once. */
    onCrash?(report: CrashReport): void;
}

interface OpenConfig { abort: AbortController; device: string; session?: AppConfigSession }

/** An emulator this workflow started, identified by its processes in pebble-tool's record and not by a port. */
interface OwnedEmulator {
    id: string;
    runtime: string;
    platform: Platform;
    sdk: string;
    /** QEMU and pypkjs ("pid name" as findEmulatorProcesses lists them). */
    processes: string[];
    display: EmulatorDisplay;
    /** The display's websockify: its Linux PID and the wsl.exe process that runs it. */
    websockify?: { pid: number; proc: WslProcess };
    /** The log stream of its last install, or `pebble logs`. */
    logs?: WslProcess;
    app?: InstalledApp;
    lastInstall?: { pbw: string; app?: InstalledApp };
    /** The build that is on the watch, while an installation from here is known to have succeeded. */
    installed?: InstalledBuild;
    phoneConnected: boolean;
    timeFormat: TimeFormat;
    battery?: BatteryState;
    accel?: AccelValue;
    heartRate?: HeartRateReading;
    /** What emu-compass last sent. */
    compass?: { heading: number; calibration: CompassCalibration };
    steps?: number;
    sleep?: SleepValue;
    distance?: number;
    calories?: CaloriesValue;
    activeMinutes?: number;
    quickView?: boolean;
    contentSize?: ContentSize;
    /** The message keys of the app last installed, from its build; the ids of the pins inserted from here and not deleted. */
    messageKeys?: Record<string, number>;
    pins?: string[];
    /** Ids of pins deleted since the emulator started. */
    deletedPins?: string[];
    /** `pebble transcribe` and `pebble emu-mic` while they run for this emulator, with what they answer or play. */
    dictation?: { proc: WslProcess; reply: DictationReply };
    mic?: { proc: WslProcess; input: MicInput };
    /** The running app's microphone permission as last set from here; the data logging sessions last listed. */
    micPermission?: MicPermissionState;
    dataLogs?: DataLoggingSession[];
    /** The buttons held down from here, when that was sent, and the order their packets go out in. */
    held?: Set<WatchButton>;
    heldSince?: number;
    holdQueue?: Promise<unknown>;
    holdTimer?: ReturnType<typeof setTimeout>;
    /** pypkjs's port, once it was needed. */
    port?: number;
    /** Built-in plugin readings this emulator's pypkjs was sent, which replace the file's until the file changes. */
    readings?: { stamp: number; sources: PluginFixtures };
}

/** A plugin on an emulator's simulated phone, as pypkjs lists it (`pebble plugins list`). */
export interface EmulatorPlugin { uuid: string; name: string; kind: 'builtin' | 'plugin' | 'app'; sources: string[]; actions: string[] }

export interface PluginState {
    /** The emulator this describes; without one, the forms describe the plugin data file. */
    emulator?: string;
    platform?: Platform;
    forms: PluginForm[];
    /** The third-party plugins on that emulator, installed from here or not; absent when it could not be asked. */
    installed?: EmulatorPlugin[];
    /** What the user loaded into Workbench. */
    library: LoadedPlugin[];
    /** Why the plugin data or the emulator's list could not be read. */
    error?: string;
}

/** Deletes the cached copies of one plugin bundle from every emulator's data, only where the bytes are that bundle. */
const REMOVE_CACHED_PLUGIN = [
    'import glob, hashlib, os, sys',
    'from pebble_tool.util import get_persist_dir',
    'uuid, *digests = sys.argv[1:]',
    "for f in glob.glob(os.path.join(glob.escape(get_persist_dir()), '*', '*', 'app_cache', uuid + '.pbw')):",
    "    if hashlib.sha256(open(f, 'rb').read()).hexdigest() in digests:",
    '        os.remove(f)',
    '        print(os.path.basename(os.path.dirname(os.path.dirname(f))))',
].join('\n');
const runtimeId = () => `${RUNTIME.user}@${RUNTIME.distribution}`;

/** The last line of a command's output that says something: not pebble-tool's notice that a newer version of it or of the SDK exists. */
export function lastLine(output: string): string {
    return stripAnsi(output).split(/\r?\n/).map(l => l.trim())
        .filter(l => l && !/^A new (pebble-tool|SDK) is available: |^Update with: (uv tool upgrade|pebble sdk install) /.test(l)).pop() ?? '';
}

/** The last line of a failed command's output that says why. */
export const toolError = (r: Pick<WslResult, 'stdout' | 'stderr'>): string => lastLine(`${r.stdout}\n${r.stderr}`) || 'no output';

/** Pin files written by this process: two windows may write one in the same millisecond. */
let pinFiles = 0;
/**
 * Prints "other" when a program listens on port argv[1] and the process argv[2] does not: compares the
 * listening sockets of /proc/net with the open files of the process. Prints nothing without /proc.
 */
const PORT_OWNER = `
import os, sys
port, pid = int(sys.argv[1]), sys.argv[2]
sockets = set()
for table in ('/proc/net/tcp', '/proc/net/tcp6'):
    try:
        with open(table) as lines:
            for line in list(lines)[1:]:
                f = line.split()
                if f[3] == '0A' and int(f[1].rsplit(':', 1)[1], 16) == port: sockets.add('socket:[' + f[9] + ']')
    except OSError: pass
own = set()
for fd in os.listdir('/proc/' + pid + '/fd') if sockets else []:
    try: own.add(os.readlink('/proc/' + pid + '/fd/' + fd))
    except OSError: pass
if sockets and not sockets & own: print('other')
`;
const INSTALL_TIMEOUT_MS = 180_000;
/** Every platform's emulator in turn, each started, installed and stopped: about 30 s each, seven at most. */
const SCREENSHOTS_TIMEOUT_MS = 900_000;
const BUILD_TIMEOUT_MS = 600_000;
const ok = (): OperationResult => ({ ok: true, diagnostics: [] });

/**
 * Project create/build/clean/run/stop against the managed runtime. One foreground operation at a time.
 * Each window has its own workflow; what they have in common (one emulator per platform, project folders) is in
 * SharedWork. Emulators: one per platform, all running at once; the panel shows the active one. A Run installs into the
 * emulator of its platform and starts one first only when there is none to use again. Each emulator keeps
 * its log stream until it stops or gets the next install.
 */
export class PebbleWorkflow {
    protected current: WslProcess | undefined;
    protected _state: WorkflowState = { operation: 'none', emulatorRunning: false };
    protected stopRequested = false;

    constructor(protected readonly events: WorkflowEvents, protected readonly shared = new SharedWork()) { shared.workflows.add(this); }

    /** The folder key of the running operation, and whether nothing may run beside it in any window. */
    protected folder: string | undefined;
    protected alone = false;

    /** What the workflows of other windows must leave alone. */
    get use(): WorkflowUse {
        const emulators = [...this.emulators.values()];
        return {
            operation: this._state.operation, exclusive: this.alone, folder: this.folder,
            platforms: PLATFORMS.filter(p => this.emulators.has(p) || this.target === p || this.launched.has(p)),
            emulators: emulators.length,
            processes: emulators.flatMap(e => [...e.processes, ...(e.websockify ? [`${e.websockify.pid} websockify`] : [])]),
            displays: [...emulators.map(e => e.display.vnc), ...this.launched.values()],
        };
    }
    /** Folder name of the last project worked on, to tell the windows apart. */
    get projectName(): string | undefined { return this._state.projectDir && path.basename(this._state.projectDir); }

    protected emulators = new Map<Platform, OwnedEmulator>();
    /** The platform of the emulator the panel shows (it may be starting). */
    protected active: Platform | undefined;
    /** The platform a Run, Restart or Add is starting or installing into. */
    protected target: Platform | undefined;
    /**
     * The VNC display of each start that has not become an emulator of this workflow yet (starting, cancelled,
     * failed): what it launched is found by it (launchedOnDisplay), so that only that is stopped.
     */
    protected launched = new Map<Platform, number>();
    protected nextId = 0;
    /** Last chosen clock format; every new emulator starts with it, because the emulator does not keep it reliably. */
    protected timeFormat: TimeFormat = pcTimeFormat();
    /** The emulator whose log output came last, so that a change of source is marked when several run. */
    protected lastLogSource: Platform | undefined;
    protected wrapper: Promise<string> | undefined;

    get state(): WorkflowState {
        const a = this.active && this.emulators.get(this.active);
        const installing = this._state.operation === 'installing' ? this.target : undefined;
        return {
            ...this._state,
            emulatorRunning: !!a,
            platform: a ? a.platform : this._state.platform,
            app: a ? a.app : undefined,
            device: a ? deviceState(a.platform, a.phoneConnected, a.timeFormat, { ...a, dictationReply: a.dictation?.reply, micPlaying: a.mic && micSummary(a.mic.input) }) : undefined,
            emulators: PLATFORMS.flatMap(p => {
                const e = this.emulators.get(p);
                return e ? [{ id: e.id, platform: p, sdk: e.sdk, app: e.app?.name, installing: installing === p }] : [];
            }),
            activeEmulator: a ? a.id : undefined,
            display: a ? `ws://127.0.0.1:${a.display.wsPort}` : undefined,
        };
    }

    protected setState(patch: Partial<WorkflowState>): void {
        this._state = { ...this._state, ...patch };
        this.events.onState(this.state);
    }

    /** Shows another emulator in the panel; the settings page belongs to the app of the one shown. */
    protected setActive(platform: Platform | undefined): void {
        if (this.active === platform) { return; }
        this.active = platform;
        this.dropConfig();
    }

    protected find(id: string): OwnedEmulator | undefined {
        return [...this.emulators.values()].find(e => e.id === id);
    }

    /** Shows this running emulator in the panel. Nothing is started, stopped or installed. */
    selectEmulator(id: string): OperationResult {
        const e = this.find(id);
        if (!e) { return { ok: false, diagnostics: [err('That emulator is no longer running.')] }; }
        this.setActive(e.platform);
        this.setState({});
        return ok();
    }

    /** Starts an emulator of `platform` beside the running ones, without an app, and shows it; shows the running one if there is. */
    startEmulator(platform: Platform, options: DeployOptions = {}): Promise<OperationResult> {
        return this.guarded('installing', undefined, async () => {
            if (!PLATFORMS.includes(platform)) { return { ok: false, diagnostics: [err(`Unknown platform ${platform}.`)] }; }
            return this.deployShown(platform, undefined, options);
        });
    }

    protected busy(): OperationResult | undefined {
        if (this._state.operation === 'none') { return undefined; }
        return { ok: false, diagnostics: [err(`Pebble is busy (${this._state.operation}).`, 'Wait for it to finish or use Stop.')] };
    }

    /** Runs one pebble-tool command as the foreground operation, streaming to the build channel. */
    protected async runTool(args: string[], cwd: string, timeoutMs: number): Promise<WslResult> {
        this.events.onOutput('build', `> pebble ${args.join(' ')}   (in ${cwd})\n`);
        const proc = startPebbleUserProcess(RUNTIME.pebbleTool, args, cwd, {
            timeoutMs,
            onOutput: text => this.events.onOutput('build', text),
        });
        this.current = proc;
        try {
            const r = await proc.result;
            this.events.onOutput('build', `[exit ${r.exitCode}${r.timedOut ? ', timed out' : ''}${r.cancelled ? ', cancelled' : ''} in ${(r.durationMs / 1000).toFixed(1)} s]\n`);
            return r;
        } finally {
            this.current = undefined;
        }
    }

    /** `claim`: the folder that no other window may work in meanwhile (else `projectDir`), or that every other window must be idle. */
    protected async guarded(operation: Operation, projectDir: string | undefined, body: () => Promise<OperationResult>, claim: { folder?: string; alone?: boolean } = {}): Promise<OperationResult> {
        const dir = claim.folder ?? projectDir, folder = dir && folderKey(dir), alone = claim.alone === true;
        // Checked and noted without an await between, so that two windows cannot both start.
        const busy = this.busy() ?? this.shared.refusal(this, alone, folder);
        if (busy) { return busy; }
        this.folder = folder;
        this.alone = alone;
        this.stopRequested = false;
        this.setState({ operation, projectDir: projectDir ?? this._state.projectDir });
        try {
            // waf must not run twice in one project; the operation counts as started meanwhile.
            await this.cppQueue;
            await (alone ? Promise.all(this.shared.refreshes.values()) : folder && this.shared.refreshes.get(folder));
            // Stop or Cancel came while it waited: there was nothing to kill, and nothing has started.
            if (this.stopRequested) { return { ok: false, diagnostics: [{ severity: 'info', message: 'Cancelled.' }] }; }
            return await body();
        } catch (e) {
            return { ok: false, diagnostics: [err((e as Error).message)] };
        } finally {
            this.target = undefined;
            this.folder = undefined;
            this.alone = false;
            this.setState({ operation: 'none' });
        }
    }

    /** Stops a version change that runs. */
    protected versionAbort: AbortController | undefined;

    /**
     * An SDK or pebble-tool change as the foreground operation: no build, Run or second change beside it, and
     * only while no emulator and no pebble command runs. Stop cancels it.
     */
    versionChange(body: (onOutput: (text: string) => void, signal: AbortSignal) => Promise<OperationResult>): Promise<OperationResult> {
        return this.guarded('versions', undefined, async () => {
            const refuse = (message: string, action: string): OperationResult => ({ ok: false, diagnostics: [err(message, action)] });
            if (this.emulators.size > 0) { return refuse('Emulators are running, so nothing was changed.', 'Stop them first.'); }
            const abort = this.versionAbort = new AbortController();
            try {
                const [emulators, commands] = await Promise.all([findEmulatorProcesses(), runningPebbleCommands()]);
                if (emulators.length > 0) {
                    return refuse(`An emulator that this window did not start is running ${RUNTIME.where} (${emulators.join(', ')}), so nothing was changed.`, 'Stop it first.');
                }
                if (commands.length > 0) {
                    return refuse(`A pebble command is running ${RUNTIME.where} (${commands.join('; ')}), so nothing was changed.`, 'Wait for it or stop it first.');
                }
                if (abort.signal.aborted) { return { ok: false, diagnostics: [{ severity: 'info', message: 'Cancelled; nothing was changed.' }] }; }
                return await body(text => this.events.onOutput('build', text), abort.signal);
            } finally {
                this.versionAbort = undefined;
            }
        }, { alone: true });
    }

    /** Cancels a version change only. */
    cancelVersionChange(): void {
        if (this._state.operation === 'versions') { this.stopRequested = true; }
        this.versionAbort?.abort();
    }

    /**
     * Creates a project with pebble-tool's own template (`new-project`, or `new-package` for a package) from an
     * allowlisted argument array. Then, only when the chosen list differs from the template's, it rewrites
     * `pebble.targetPlatforms` and nothing else in the new package.json; if that fails the project stays, with a warning.
     */
    createProject(parentDir: string, name: string, kind: ProjectKind = 'c', options: NewProjectOptions = {}): Promise<OperationResult> {
        return this.guarded('creating', undefined, async () => {
            const plan = newProjectArgs(kind, name, options);
            if ('error' in plan) {
                return { ok: false, diagnostics: [err(plan.error)] };
            }
            if (!usableFolder(parentDir) || !fs.existsSync(parentDir)) {
                return { ok: false, diagnostics: [err(`Parent folder must be an existing folder ${usablePlace()}: ${parentDir}`)] };
            }
            const dir = path.join(parentDir, name);
            if (fs.existsSync(dir)) {
                return { ok: false, diagnostics: [err(`${dir} already exists.`, 'Choose another name or parent folder.')] };
            }
            const r = await this.runTool(plan.args, parentDir, 120_000);
            const created = readProject(dir);
            if (r.exitCode !== 0 || !created.project) {
                return { ok: false, diagnostics: [err(`pebble ${plan.args[0]} failed (exit ${r.exitCode}): ${(r.stderr || r.stdout).trim()}`, 'See the Pebble Build output.')] };
            }
            const diagnostics: Diagnostic[] = [];
            if (options.targetPlatforms) {
                const pkgPath = path.join(dir, 'package.json');
                try {
                    const text = fs.readFileSync(pkgPath, 'utf8');
                    const edit = rewriteTargetPlatforms(text, options.targetPlatforms);
                    if ('error' in edit) { throw new Error(edit.error); }
                    if (edit.text !== text) {
                        fs.writeFileSync(pkgPath, edit.text);
                        this.events.onOutput('build', `[package.json: targetPlatforms set to ${readProject(dir).project?.targetPlatforms?.join(', ')}]\n`);
                    }
                } catch (e) {
                    diagnostics.push({
                        severity: 'warning', message: `${name} was created, but its target platforms could not be set: ${(e as Error).message}`,
                        action: 'Edit pebble.targetPlatforms in package.json.',
                    });
                }
            }
            // Give clangd a compile database right away (the new project is pebble-tool's own template).
            diagnostics.push(...await this.updateCompileCommands(dir, true));
            return { ok: true, diagnostics, projectDir: dir };
        }, { folder: path.join(String(parentDir), String(name)) });
    }

    build(projectDir: string): Promise<OperationResult> {
        return this.guarded('building', projectDir, () => this.doBuild(projectDir));
    }

    /** The platform whose flags clangd gets: the one selected for Run. */
    protected cppPlatform: Platform = DEFAULT_PLATFORM;
    /** Refreshes of compile_commands.json, one after another. */
    protected cppQueue: Promise<unknown> = Promise.resolve();

    /**
     * Brings compile_commands.json up to date for the selected platform, without building: on opening a
     * project and when the target changes. It does nothing while an operation runs (a build does it itself),
     * also one of another window in this folder.
     * It runs the project's wscript, so the caller must trust the folder.
     */
    refreshCppContext(projectDir: string, platform: Platform): Promise<OperationResult> {
        if (!PLATFORMS.includes(platform)) { return Promise.resolve({ ok: false, diagnostics: [err(`Unknown platform ${platform}.`)] }); }
        this.cppPlatform = platform;
        const next = this.cppQueue.then(async (): Promise<OperationResult> => {
            const { refreshes } = this.shared, folder = folderKey(projectDir);
            while (refreshes.has(folder)) { await refreshes.get(folder); }
            if (this.busy() || this.shared.blocked() || this.shared.folderInUse(this, folder)) { return ok(); }
            const refresh = this.updateCompileCommands(projectDir, false);
            refreshes.set(folder, refresh.catch(() => undefined));
            const diagnostics = await refresh.finally(() => refreshes.delete(folder));
            return { ok: diagnostics.length === 0, diagnostics };
        }).catch((e: Error): OperationResult => ({ ok: false, diagnostics: [err(e.message)] }));
        this.cppQueue = next;
        return next;
    }

    /** The SDK that builds now, as of the last runtime check; undefined when that is not known. The same for every window. */
    get activeSdk(): string | undefined { return this.shared.activeSdk; }
    set activeSdk(sdk: string | undefined) { this.shared.activeSdk = sdk; }

    /** The project's .pbw and whether it matches the sources on disk. */
    artifactStatus(projectDir: string): ArtifactStatus {
        const { project, diagnostic } = readProject(projectDir);
        return project ? artifactStatus(project, this.activeSdk) : { state: 'none', reason: diagnostic!.message };
    }

    /** The limits last read, and the runtime and SDK they are of. */
    protected limits: { of: string; platforms: Record<string, PlatformLimits> } | undefined;

    protected async platformLimits(): Promise<Record<string, PlatformLimits>> {
        const sdk = this.activeSdk, of = `${RUNTIME.user}@${RUNTIME.distribution} ${sdk}`;
        if (sdk && this.limits?.of === of) { return this.limits.platforms; }
        const file = `${RUNTIME.sdkData}/SDKs/${sdk ?? 'current'}/sdk-core/pebble/common/tools/pebble_sdk_platform.py`;
        const r = await startPebbleUserProcess('/usr/bin/cat', [file], undefined, { timeoutMs: 30_000 }).result;
        const platforms = r.exitCode === 0 ? parsePlatformLimits(r.stdout) : {};
        if (sdk && Object.keys(platforms).length) { this.limits = { of, platforms }; }
        return platforms;
    }

    /**
     * How much of each watch the last build takes; empty when that is not known. Not a part of the build, which is
     * finished by then. `justBuilt`: asked after a build of this window, else when a project is opened (see builtSizes).
     */
    async appSize(projectDir: string, justBuilt: boolean): Promise<PlatformSize[]> {
        try {
            const { project } = readProject(projectDir);
            const sizes = project ? builtSizes(project, this.activeSdk, justBuilt) : [];
            return sizes.length ? withLimits(sizes, await this.platformLimits()) : [];
        } catch (e) {
            console.warn(`The app size of ${projectDir} is not known: ${(e as Error).message}`);
            return [];
        }
    }

    protected async doBuild(projectDir: string): Promise<OperationResult> {
        const { project, diagnostic } = readProject(projectDir);
        if (!project) { return { ok: false, diagnostics: [diagnostic!] }; }
        const inputs = hashInputs(projectDir);
        const result = await this.runBuild(project);
        if (result.ok) {
            if (result.pbw) { recordBuild(projectDir, result.pbw, inputs, this.activeSdk); }
        } else { recordFailedBuild(projectDir); }
        return result;
    }

    /** Cancels a running build only; unlike stop() it leaves the emulator alone. */
    cancelBuild(): void {
        if (this._state.operation === 'building') {
            this.stopRequested = true;
            this.current?.kill();
        }
    }

    protected async runBuild(project: PebbleProject): Promise<OperationResult> {
        const projectDir = project.dir;
        const r = await this.runTool(['build'], projectDir, BUILD_TIMEOUT_MS);
        if (r.cancelled) { return { ok: false, diagnostics: [{ severity: 'info', message: 'Build cancelled.' }] }; }
        if (r.timedOut) { return { ok: false, diagnostics: [err(`Build timed out after ${BUILD_TIMEOUT_MS / 1000} s.`, 'See the Pebble Build output.')] }; }
        const problems = parseCompilerProblems(r.stdout + '\n' + r.stderr, projectDir);
        if (r.exitCode !== 0) {
            const space = alloySpaceProblem(project);
            return { ok: false, diagnostics: [space ? err(`Build failed (exit ${r.exitCode}). ${space}`, 'See the Pebble Build output for details.') : summarizeBuildFailure(r.stdout + '\n' + r.stderr, r.exitCode)], problems };
        }
        if (project.projectType === 'package') {
            // A package (library) builds to dist.zip for npm, not to a .pbw.
            const dist = path.join(projectDir, 'dist.zip');
            if (!fs.existsSync(dist)) { return { ok: false, diagnostics: [err('The package build succeeded but produced no dist.zip.', 'Check the Pebble Build output.')], problems }; }
            const diagnostics = await this.updateCompileCommands(projectDir, false);
            return { ok: true, diagnostics, projectDir, dist, problems };
        }
        const pbw = findPbw(projectDir, project.app?.uuid);
        if (!pbw) { return { ok: false, diagnostics: [err('The build succeeded but produced no .pbw in the build folder.', 'Check the Pebble Build output.')], problems }; }
        const diagnostics = await this.updateCompileCommands(projectDir, false);
        return { ok: true, diagnostics, projectDir, pbw, problems };
    }

    /**
     * Writes compile_commands.json for clangd with `pebble compile-commands` (about 2 s) when it no longer
     * fits the project, SDK and selected platform, or always when `force`, and adds entries for headers.
     * Not a foreground operation, so Stop and Cancel do not reach it. Failures only warn.
     */
    protected async updateCompileCommands(projectDir: string, force: boolean): Promise<Diagnostic[]> {
        const { project } = readProject(projectDir);
        // Only waf projects with C sources have a database to write.
        if (!project || !fs.existsSync(path.join(projectDir, 'wscript')) || sourceFiles(projectDir, '.c').length === 0) { return []; }
        const targets = project.targetPlatforms;
        const platform = !targets || targets.includes(this.cppPlatform) ? this.cppPlatform : targets.includes('emery') ? 'emery' : targets[0];
        const reason = force ? 'new project' : compileCommandsStale(projectDir, { platform, sdk: this.activeSdk, home: RUNTIME.kind === 'native' ? RUNTIME.sdkData : RUNTIME.home });
        if (reason) {
            this.events.onOutput('build', `> pebble compile-commands --platform ${platform}   (${reason})\n`);
            const r = await startPebbleUserProcess(RUNTIME.pebbleTool, ['compile-commands', '--platform', platform], projectDir, { timeoutMs: 120_000 }).result;
            if (r.exitCode !== 0) {
                this.events.onOutput('build', `${r.stdout}${r.stderr}[exit ${r.exitCode}${r.timedOut ? ', timed out' : ''}]\n`);
                return [{
                    severity: 'warning', message: `pebble compile-commands failed (exit ${r.exitCode}); C code intelligence may show false errors.`,
                    action: 'See the Pebble Build output, then build again.',
                }];
            }
            this.events.onOutput('build', `[C code intelligence now uses ${platform}]\n`);
        }
        addHeaderEntries(projectDir);
        return [];
    }

    /**
     * Screenshots of the built app on every platform it targets (`pebble screenshot --all-platforms`, into
     * screenshots/ of the project). pebble-tool starts an emulator of each platform in turn, installs the app,
     * sets 10:10, takes the screenshot and kills that emulator, also one it found running. So this runs only
     * while no emulator runs in the runtime, and as the foreground operation: no Run starts one meanwhile.
     */
    screenshotAllPlatforms(projectDir: string): Promise<OperationResult> {
        return this.guarded('screenshots', projectDir, async () => {
            const refuse = (message: string, action: string): OperationResult => ({ ok: false, diagnostics: [err(message, action)] });
            if (this.emulators.size > 0) { return refuse('Emulators of this window are running, and pebble-tool would stop them.', 'Stop them first: this starts and stops an emulator of each platform itself.'); }
            const running = await findEmulatorProcesses();
            if (running.length > 0) { return refuse(`An emulator is running ${RUNTIME.where} (${running.join(', ')}), and pebble-tool would stop it.`, 'Stop it first.'); }
            const { project, diagnostic } = readProject(projectDir);
            if (!project) { return { ok: false, diagnostics: [diagnostic!] }; }
            if (!findPbw(projectDir, project.app?.uuid)) { return refuse('The app has not been built.', 'Build it first.'); }
            const dir = path.join(projectDir, 'screenshots');
            const before = new Set(fs.existsSync(dir) ? fs.readdirSync(dir) : []);
            this.wrapperPath = await (this.wrapper ??= qemuVncWrapper().catch(e => { this.wrapper = undefined; throw e; }));
            // One emulator at a time, each on this display (none of its own runs), so no window opens.
            const display = await allocateDisplay([]);
            const platforms = project.targetPlatforms ?? [];
            await this.cleanStorage(platforms);
            if (this.stopRequested) { return { ok: false, diagnostics: [{ severity: 'info', message: 'Cancelled.' }] }; }
            const args = ['screenshot', '--all-platforms', '--no-open'];
            this.events.onOutput('build', `> pebble ${args.join(' ')}   (in ${projectDir})\n`);
            const proc = this.current = startPebbleUserProcess('/usr/bin/env', ['PYTHONUNBUFFERED=1', `TZ=${pcTimeZone().tz}`, ...this.displayEnv({ display }), RUNTIME.pebbleTool, ...args], projectDir, {
                timeoutMs: SCREENSHOTS_TIMEOUT_MS, onOutput: text => this.events.onOutput('build', text),
            });
            const r = await proc.result.finally(() => { this.current = undefined; });
            this.events.onOutput('build', `[exit ${r.exitCode}${r.timedOut ? ', timed out' : ''}${r.cancelled ? ', cancelled' : ''} in ${(r.durationMs / 1000).toFixed(1)} s]\n`);
            const files = (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter(f => !before.has(f) && f.endsWith('.png')).map(f => path.join(dir, f));
            // Cancelled or failed between two platforms, pebble-tool leaves that emulator running.
            const left = r.exitCode === 0 ? [] : await findEmulatorProcesses().catch(() => []);
            const leftover = left.length ? [{ severity: 'warning' as const, message: `pebble-tool left an emulator running (${left.join(', ')}).`, action: 'Stop Emulator ends it.' }] : [];
            if (r.cancelled) { return { ok: false, diagnostics: [{ severity: 'info', message: `Cancelled after ${files.length} screenshot${files.length === 1 ? '' : 's'}.` }, ...leftover], files }; }
            if (r.exitCode !== 0) {
                return { ok: false, diagnostics: [err(`pebble screenshot --all-platforms failed (exit ${r.exitCode}${r.timedOut ? ', timed out' : ''}): ${toolError(r)}`, 'See the Pebble Build output.'), ...leftover], files };
            }
            // Every emulator started. After a failure the backups stay, for the next start of each platform.
            for (const platform of platforms) { await this.storageStarted(platform, true); }
            return { ok: true, diagnostics: [], files, durationMs: r.durationMs };
        }, { alone: true });
    }

    clean(projectDir: string): Promise<OperationResult> {
        return this.guarded('cleaning', projectDir, async () => {
            const { project, diagnostic } = readProject(projectDir);
            if (!project) { return { ok: false, diagnostics: [diagnostic!] }; }
            const r = await this.runTool(['clean'], projectDir, 120_000);
            return r.exitCode === 0
                ? { ok: true, diagnostics: [], projectDir }
                : { ok: false, diagnostics: [err(`pebble clean failed (exit ${r.exitCode}).`, 'See the Pebble Build output.')] };
        });
    }

    /**
     * Builds, then installs into the emulator of `platform` and shows it. That emulator is used again when it is
     * healthy and has the same runtime and SDK; otherwise a new one starts. Emulators of other platforms keep running.
     */
    run(projectDir: string, platform: Platform = DEFAULT_PLATFORM, options: DeployOptions = {}): Promise<OperationResult> {
        return this.guarded('building', projectDir, async () => {
            if (!PLATFORMS.includes(platform)) { return { ok: false, diagnostics: [err(`Unknown platform ${platform}.`)] }; }
            if (readProject(projectDir).project?.projectType === 'package') { return { ok: false, diagnostics: [err(`${PACKAGE_RUN_MESSAGE}.`)] }; }
            const built = await this.doBuild(projectDir);
            if (!built.ok) { return built; }
            // A Stop after the compiler ended has no process to kill; the emulator of another window must not be stopped for this Run.
            if (this.stopRequested) { return { ok: false, diagnostics: [{ severity: 'info', message: 'Run cancelled.' }], problems: built.problems }; }
            const { project } = readProject(projectDir);
            const diagnostics: Diagnostic[] = [];
            if (project?.targetPlatforms && !project.targetPlatforms.includes(platform)) {
                diagnostics.push({ severity: 'warning', message: `${platform} is not in this project's targetPlatforms; pebble-tool may refuse the install.` });
            }
            this.setState({ operation: 'installing' });
            const result = await this.deployShown(platform, { pbw: built.pbw!, app: project?.app }, options);
            return { ...result, diagnostics: [...diagnostics, ...built.diagnostics, ...result.diagnostics], pbw: built.pbw, problems: built.problems };
        });
    }

    /** deploy() into the emulator of `platform`, shown while it starts; when none could be started, the panel shows the one it showed before. */
    protected async deployShown(platform: Platform, artifact: { pbw: string; app?: InstalledApp } | undefined, options: DeployOptions = {}): Promise<OperationResult> {
        const holder = this.shared.holderOf(platform, this);
        if (holder && !options.replaceForeign) { return this.usedElsewhere(platform, holder); }
        const previous = this.active;
        // From here the platform is this window's: another one that wants it has to ask.
        this.target = platform;
        this.setActive(platform);
        this.setState({ platform });
        const result = (holder && await this.takeOver(platform, holder)) ?? await this.deploy(platform, artifact, false, options);
        if (!this.emulators.has(platform) && this.active === platform && previous && this.emulators.has(previous)) {
            this.setActive(previous);
            this.setState({});
        }
        return result;
    }

    /** Another window has or starts the emulator of this platform: nothing is stopped, and the user is asked. */
    protected usedElsewhere(platform: Platform, holder: PebbleWorkflow): OperationResult {
        this.events.onOutput('logs', `[another Workbench window uses the ${platform} emulator; it is stopped only if you agree]\n`);
        return {
            ok: false, foreignEmulator: { platform, processes: holder.emulators.get(platform)?.processes ?? [], otherWindow: { project: holder.projectName } },
            diagnostics: [{ severity: 'info', message: `Another Workbench window uses the ${platform} emulator; it was left running.` }],
        };
    }

    /** The user agreed: the other window stops its emulator of `platform`. Undefined when this window can go on. */
    protected async takeOver(platform: Platform, holder: PebbleWorkflow): Promise<OperationResult | undefined> {
        this.events.onOutput('logs', `[stopping the ${platform} emulator of another Workbench window]\n`);
        const stopped = await holder.yieldEmulator(platform);
        if (!stopped.ok) { return stopped; }
        return this.stopRequested ? { ok: false, diagnostics: [{ severity: 'info', message: 'Run cancelled.' }] } : undefined;
    }

    /** Stops this window's emulator of `platform`, and a Run that installs into it, because the user wants it in another window. */
    yieldEmulator(platform: Platform): Promise<OperationResult> {
        this.events.onOutput('logs', `[the ${platform} emulator is stopped: another Workbench window starts its own]\n`);
        return this._state.operation !== 'none' && this.target === platform ? this.stop() : this.killEmulator(platform);
    }

    /** Stops the active emulator, starts a new one of the same platform and installs its last app again (no build). */
    restart(options: DeployOptions = {}): Promise<OperationResult> {
        const pbw = this.active && this.emulators.get(this.active)?.lastInstall?.pbw;
        return this.guarded('installing', undefined, async () => {
            const e = this.active && this.emulators.get(this.active);
            if (!e) { return { ok: false, diagnostics: [err('No emulator is attached.', 'Run the app first.')] }; }
            // Another window may be taking this emulator over just now.
            const holder = this.shared.holderOf(e.platform, this);
            if (holder && !options.replaceForeign) { return this.usedElsewhere(e.platform, holder); }
            this.target = e.platform;
            return (holder && await this.takeOver(e.platform, holder)) ?? await this.deploy(e.platform, e.lastInstall, true, options);
            // The bundle is in the project's build folder, which another window must not build meanwhile.
        }, { folder: pbw && path.dirname(path.dirname(pbw)) });
    }

    /**
     * Puts an app into the emulator of `platform`, starting one first when there is none to use again. A running
     * emulator of that platform that this workflow did not start is stopped only with `replaceForeign`.
     */
    protected async deploy(platform: Platform, artifact: { pbw: string; app?: InstalledApp } | undefined, restart: boolean, options: DeployOptions = {}): Promise<OperationResult> {
        const cancelled: OperationResult = { ok: false, diagnostics: [{ severity: 'info', message: 'Run cancelled.' }] };
        let stage = 'prepare paths';
        let result: OperationResult;
        let reconnected = false;
        try {
            result = await (async () => {
                // Restart after Clean: the new emulator starts without the app.
                const pbw = artifact && (!restart || fs.existsSync(artifact.pbw)) ? artifact.pbw : undefined;
                const pbwLinux = pbw && await this.linuxPath(pbw);
                const fixturesLinux = await this.linuxFixtures();
                stage = 'check the running emulator';
                const replace = restart ? 'Restart Emulator' : await this.replaceReason(platform);
                if (this.stopRequested) { return cancelled; }
                // A control that is being applied finishes first; later ones for this emulator are refused until the install ends.
                await this.emulatorQueue;
                let e = this.emulators.get(platform);
                if (replace) {
                    stage = 'stop the previous emulator';
                    // What an earlier start of this platform left (a cancelled or failed one) is this workflow's own.
                    const leftover = await this.stopLaunched(platform);
                    if (leftover.length > 0) { return this.reportRunFailure(stage, platform, this.stillRunning(leftover), {}); }
                    // One of this platform that Workbench did not start (a terminal, an earlier session) has to go, so that
                    // pypkjs starts with our plugin data and the display is ours; only when the user agrees. Emulators of
                    // other platforms stay.
                    const foreign = await this.recordedProcesses(platform);
                    if (foreign.length > 0 && !options.replaceForeign) {
                        this.events.onOutput('logs', `[a ${platform} emulator that this window did not start is running (${foreign.join(', ')}); it is stopped only if you agree]\n`);
                        return {
                            ok: false, foreignEmulator: { platform, processes: foreign },
                            diagnostics: [{ severity: 'info', message: `A ${platform} emulator that this window did not start is running; it was left running.` }],
                        };
                    }
                    this.events.onOutput('logs', `[starting a new ${platform} emulator: ${replace}]\n`);
                    if (e) {
                        const stopped = await this.stopOwned(e, true);
                        if (!stopped.ok) { return this.reportRunFailure(stage, platform, stopped, {}); }
                    }
                    if (foreign.length > 0) {
                        this.events.onOutput('logs', `[replacing a ${platform} emulator that this window did not start: ${foreign.join(', ')}]\n`);
                        const left = await this.killProcesses(foreign);
                        if (left.length > 0) { return this.reportRunFailure(stage, platform, this.stillRunning(left), {}); }
                    }
                    const started = await this.shared.startAlone(this, () => this.stopRequested,
                        () => this.events.onOutput('logs', '[waiting: another Workbench window is starting an emulator]\n'), async () => {
                            await this.clearStaleState();
                            if (this.shared.emulatorCount >= MAX_EMULATORS) {
                                const elsewhere = this.emulators.size < MAX_EMULATORS;
                                return { failure: { ok: false, diagnostics: [err(`${MAX_EMULATORS} emulators are running already${elsewhere ? ' in all Workbench windows together' : ''}, the most Workbench starts at once.`, 'Close one in the Emulator panel, then try again.')] } };
                            }
                            if (this.stopRequested) { return { failure: cancelled }; }
                            stage = 'start the emulator';
                            return this.boot(platform, fixturesLinux);
                        });
                    if (!started) { return cancelled; }
                    if (!started.emulator) { return started.failure!; }
                    e = started.emulator;
                    if (this.stopRequested) { return cancelled; }
                } else {
                    e = e!;
                    this.events.onOutput('logs', `[using the running ${platform} emulator (${e.processes.join(', ')})]\n`);
                    if (!e.phoneConnected) {
                        // An install needs the phone connection.
                        stage = 'reconnect the phone';
                        await this.relay(e, phoneConnectionPackets(true));
                        e.phoneConnected = true;
                        reconnected = true;
                        this.setState({});
                        await new Promise(resolve => setTimeout(resolve, 2000));
                    }
                }
                if (this.stopRequested) { return cancelled; }
                if (!pbwLinux) {
                    stage = 'attach to the emulator';
                    return await this.keepEmulator(e) ? ok() : { ok: false, diagnostics: [err('The new emulator is not running.', 'See the Pebble Logs output.')] };
                }
                stage = 'install the app';
                e.lastInstall = artifact;
                e.messageKeys = readMessageKeys(artifact?.pbw);
                e.micPermission = undefined;
                // The running log stream belongs to the previous install, and its settings page to that app start.
                this.killLogs(e);
                if (this.config?.device === e.id) { this.dropConfig(); }
                this.setState({});
                const installed = await this.install(e, pbwLinux, fixturesLinux, artifact!.app);
                if (installed.ok && reconnected && artifact?.app) {
                    // After a reconnect the watch takes the app but often does not start it (9 of 10 Runs on emery
                    // stayed on the watchface). Start it as the installer does; the watch ignores this if it already runs.
                    stage = 'start the app';
                    try { await this.relay(e, [appLaunchMessage(artifact.app.uuid)]); } catch (ex) {
                        this.events.onOutput('logs', `[could not start the app after reconnecting the phone: ${(ex as Error).message}]\n`);
                    }
                }
                return installed;
            })();
        } catch (ex) {
            result = await this.reportRunFailure(stage, platform, { ok: false, diagnostics: [err(`Run failed (${stage}): ${(ex as Error).message}`, 'See the Pebble Logs output.')] }, { error: ex });
        }
        const e = this.emulators.get(platform);
        if (!result.ok && !result.foreignEmulator && !result.storageFull && !this.stopRequested && e && await this.keepEmulator(e)) {
            this.events.onOutput('logs', `[the ${platform} emulator is still running]\n`);
            result = { ...result, diagnostics: [...result.diagnostics, { severity: 'info', message: `The ${platform} emulator is still running. If it does not respond, use Restart Emulator.` }] };
        }
        return result;
    }

    protected clearStaleState(): Promise<void> { return clearStaleEmulatorState(); }

    /** The Linux path of the plugin data file that pypkjs reads. */
    protected async linuxFixtures(): Promise<string> {
        return this.linuxPath(await ensurePluginFixtures());
    }

    /** pebble-tool's emulator of `platform` without --vnc whose QEMU and pypkjs are alive. */
    protected async identify(platform: Platform): Promise<{ sdk: string; processes: string[] } | undefined> {
        const [sessions, live] = await Promise.all([emulatorSessions(platform), findEmulatorProcesses()]);
        const s = sessions.find(e => !e.vnc && e.processes.slice(0, 2).every(p => live.includes(p)));
        return s && { sdk: s.version, processes: s.processes.slice(0, 2) };
    }

    /**
     * Stops what a start of `platform` launched that has not become an emulator of this workflow (cancelled,
     * failed, without a pebble-tool record), found by its display; returns the processes still running. Nothing
     * else is stopped: with `logOthers`, emulator processes this workflow cannot show it started are only logged.
     */
    protected async stopLaunched(platform: Platform, logOthers = false): Promise<string[]> {
        const vnc = this.launched.get(platform);
        if (vnc === undefined) { return []; }
        const mine = await this.launchedProcesses(vnc);
        const left = mine.length > 0 ? await this.killProcesses(mine) : [];
        if (left.length === 0) { this.launched.delete(platform); }
        if (logOthers) {
            const owned = [...this.emulators.values()].flatMap(e => [...e.processes, ...(e.websockify ? [`${e.websockify.pid} websockify`] : [])]);
            const others = (await this.emulatorProcesses()).filter(p => !owned.includes(p) && !mine.includes(p));
            this.events.onOutput('logs', `[${mine.length ? `stopped what this start of the ${platform} emulator launched: ${mine.join(', ')}` : `no process of this start of the ${platform} emulator was found`}`
                + `${others.length ? `; left running, not shown to be started here: ${others.join(', ')}` : ''}]\n`);
        }
        return left;
    }

    /** The processes running now that the start on VNC display `vnc` launched (launchedOnDisplay). */
    protected async launchedProcesses(vnc: number): Promise<string[]> {
        return launchedOnDisplay(await listEmulatorProcesses(), vnc);
    }

    /** Live emulator processes of the user ("pid name"). */
    protected emulatorProcesses(): Promise<string[]> {
        return findEmulatorProcesses();
    }

    /** Live processes in pebble-tool's record of `platform` that are not this workflow's emulator. */
    protected async recordedProcesses(platform: Platform): Promise<string[]> {
        const [sessions, live] = await Promise.all([emulatorSessions(platform), findEmulatorProcesses()]);
        const ours = this.emulators.get(platform)?.processes ?? [];
        return [...new Set(sessions.flatMap(s => s.processes))].filter(p => live.includes(p) && !ours.includes(p));
    }

    /** Whether this emulator still runs: the same QEMU and pypkjs, not merely one on the same ports. */
    protected async ownedAlive(e: OwnedEmulator): Promise<boolean> {
        if (e.runtime !== runtimeId() || this.emulators.get(e.platform) !== e) { return false; }
        const now = await this.identify(e.platform);
        return !!now && now.sdk === e.sdk && e.processes.every(p => now.processes.includes(p));
    }

    /** Why a Run for `platform` cannot use the running emulator of that platform, or undefined when it can. */
    protected async replaceReason(platform: Platform): Promise<string | undefined> {
        const e = this.emulators.get(platform);
        if (!e) { return `none of this window runs ${platform}`; }
        if (!await this.ownedAlive(e)) { return 'the previous one is no longer running'; }
        const sdk = await currentSdk();
        return sdk === e.sdk ? undefined : `the active SDK changed from ${e.sdk} to ${sdk ?? 'unknown'}`;
    }

    /** After a failure: publishes the emulator that still runs, with a log stream, so that it is neither lost nor left unseen. */
    protected async keepEmulator(e: OwnedEmulator): Promise<boolean> {
        const alive = await this.ownedAlive(e).catch(() => false);
        if (!alive) {
            await this.stopOwned(e).catch(() => undefined);
            return false;
        }
        if (!e.logs) { this.followLogs(e); }
        this.setState({});
        return true;
    }

    /** Output of an emulator's log stream; a line names the emulator when the source changes while several run. */
    protected logOutput(platform: Platform): (text: string) => void {
        return text => {
            if (this.emulators.size > 1 && this.lastLogSource !== platform) { this.events.onOutput('logs', `[${platform} emulator]\n`); }
            this.lastLogSource = platform;
            this.events.onOutput('logs', text);
        };
    }

    /** Explains the crashes in the text of a log stream that it is given after `output` showed it. */
    protected watchCrashes(e: OwnedEmulator, output: (text: string) => void): CrashWatcher {
        const build = e.installed;
        return new CrashWatcher(output, report => this.events.onCrash?.(report), crash => explainCrash(crash, build, e.platform));
    }

    /** `pebble logs` for an emulator that runs without an install's own log stream. */
    protected followLogs(e: OwnedEmulator): void {
        const args = ['logs', '--emulator', e.platform];
        this.events.onOutput('logs', `> pebble ${args.join(' ')}   (in ${RUNTIME.home})\n`);
        const output = this.logOutput(e.platform);
        const crashes = this.watchCrashes(e, output);
        const proc = e.logs = this.startTool(args, { onOutput: text => { output(text); crashes.push(stripAnsi(text)); } }, this.displayEnv(e));
        proc.result.then(r => {
            if (e.logs !== proc) { return; }
            e.logs = undefined;
            this.events.onOutput('logs', `[${e.platform} log stream ended: exit ${r.exitCode}]\n`);
            crashes.end();
            if (!r.cancelled) { void this.logStreamEnded(e); }
        }, ex => this.events.onOutput('logs', `[log stream failed: ${ex}]\n`));
    }

    /** The log stream ended on its own: the emulator is gone, unless its processes are still there. */
    protected async logStreamEnded(e: OwnedEmulator): Promise<void> {
        const alive = await this.ownedAlive(e).catch(() => false);
        // A Run, Restart or Stop in the meantime has taken over.
        if (this.emulators.get(e.platform) !== e || e.logs) { return; }
        if (alive) {
            this.events.onOutput('logs', `[the ${e.platform} emulator still runs; the next Run attaches its logs again]\n`);
            return;
        }
        await this.stopOwned(e).catch(() => undefined);
        await this.explainLostEmulator(e.platform);
    }

    /**
     * Writes what a failed emulator stage of a Run needs for a diagnosis to Pebble Logs, with a pointer in
     * Pebble Build, where the Run started: time, stage, runtime, command, exit, output, emulator processes,
     * pebble-tool's recorded session and the display endpoint. Never environment values: pypkjs's command
     * line can hold an account token, so processes are listed by PID and name only.
     */
    protected async reportRunFailure(stage: string, platform: Platform, failure: OperationResult, detail: {
        command?: string[]; result?: WslResult; output?: string; timeoutMs?: number; waitedFor?: string; error?: unknown; display?: EmulatorDisplay;
    }): Promise<OperationResult> {
        const lines = [`[Run failed] ${new Date().toISOString()}, stage: ${stage}, platform: ${platform}`];
        failure.diagnostics.forEach(d => lines.push(`  ${d.severity}: ${d.message}`));
        lines.push(`  Runtime: ${RUNTIME.distribution} as ${RUNTIME.user} (${RUNTIME.managed ? 'managed' : 'selected'}), working directory ${RUNTIME.home}`);
        if (detail.command) { lines.push(`  Command: pebble ${detail.command.join(' ')}`); }
        const r = detail.result;
        if (r) {
            lines.push(`  Result: exit ${r.exitCode}${r.timedOut ? `, timed out after ${(detail.timeoutMs ?? 0) / 1000} s` : ''}${r.cancelled ? ', cancelled' : ''}, ${(r.durationMs / 1000).toFixed(1)} s`);
        } else if (detail.timeoutMs) {
            lines.push(`  Result: no answer within ${detail.timeoutMs / 1000} s; the command was ended`);
        }
        if (detail.waitedFor) { lines.push(`  Readiness: waited for "${detail.waitedFor}" in the command's output; not seen`); }
        const output = stripAnsi(detail.output ?? (r ? r.stdout + r.stderr : '')).split(/\r?\n/).filter(l => l.trim());
        if (output.length) { lines.push(`  Output (last ${Math.min(20, output.length)} of ${output.length} lines):`, ...output.slice(-20).map(l => `    ${l}`)); }
        else if (detail.command) { lines.push('  Output: none'); }
        try {
            const processes = await findEmulatorProcesses();
            lines.push(`  Emulator processes of ${RUNTIME.user}: ${processes.join(', ') || 'none'}`);
            const sessions = await emulatorSessions(platform);
            lines.push(`  pebble-tool session: ${sessions.map(s => s.summary).join('; ') || 'none recorded'}`);
        } catch (e) {
            lines.push(`  Emulator processes: could not be listed: ${(e as Error).message}`);
        }
        const display = detail.display ?? this.emulators.get(platform)?.display;
        lines.push(`  Display: ${display ? displayEndpoint(display) : 'none allocated'}`);
        const others = [...this.emulators.values()].filter(e => e.platform !== platform).map(e => e.platform);
        if (others.length) { lines.push(`  Other emulators of this window (left running): ${others.join(', ')}`); }
        if (detail.error !== undefined) {
            const e = detail.error as Error;
            lines.push(`  Exception: ${e?.stack ?? String(e)}`.replace(/\n/g, '\n    '));
        }
        this.events.onOutput('logs', lines.join('\n') + '\n');
        this.events.onOutput('build', `[Run failed after the build, stage: ${stage}. Details are in the Pebble Logs output.]\n`);
        return { ...failure, output: 'logs' };
    }

    /** Windows path to the WSL path, through wslpath in the runtime. Tests replace it, so they need no WSL. */
    protected linuxPath(windowsPath: string): Promise<string> { return toLinuxPath(windowsPath); }

    /**
     * pebble-tool with this PC's time zone, which it gives to a new emulator and to emu-set-time. Unbuffered:
     * to a pipe Python buffers print(), and `install --logs` flushes only when the app logs a line, so
     * "App install succeeded." of an app that logs nothing would never arrive while the log stream runs.
     */
    protected startTool(args: string[], options: WslRunOptions, env: string[] = []): WslProcess {
        return startPebbleUserProcess('/usr/bin/env', ['PYTHONUNBUFFERED=1', `TZ=${pcTimeZone().tz}`, ...env, RUNTIME.pebbleTool, ...args], RUNTIME.home, options);
    }

    /** Environment of every pebble-tool command for an emulator: the QEMU wrapper and the emulator's display, which only a new QEMU uses. */
    protected displayEnv(e: { display: EmulatorDisplay }, wrapper = this.wrapperPath): string[] {
        return [`PEBBLE_QEMU_PATH=${wrapper}`, `PEBBLE_WORKBENCH_VNC=127.0.0.1:${e.display.vnc}`];
    }
    protected wrapperPath = '';

    /**
     * Starts a new emulator with a known state before the app runs: this PC's time and time zone (pebble-tool
     * sets them when it starts QEMU), the chosen clock format, a connected phone and its own display.
     */
    protected async boot(platform: Platform, fixturesLinux: string): Promise<{ emulator?: OwnedEmulator; failure?: OperationResult }> {
        const cancelled: OperationResult = { ok: false, diagnostics: [{ severity: 'info', message: 'Run cancelled.' }] };
        await renewExampleCalendar();
        this.wrapperPath = await (this.wrapper ??= qemuVncWrapper().catch(e => { this.wrapper = undefined; throw e; }));
        const display = await allocateDisplay(this.shared.displays);
        // Until it is ours, what this start launches is known only by its display (Stop, a failure, closing the IDE).
        this.launched.set(platform, display.vnc);
        await this.cleanStorage([platform]);
        if (this.stopRequested) { return { failure: cancelled }; }
        const args = ['emu-time-format', '--format', this.timeFormat, '--emulator', platform];
        this.events.onOutput('logs', `> pebble ${args.join(' ')}   (in ${RUNTIME.home}, display ${displayEndpoint(display)})\n`);
        // pypkjs reads PYPKJS_PLUGIN_FIXTURES when the emulator starts.
        const r = await this.startWithRetry(platform, display.vnc, args, [`PYPKJS_PLUGIN_FIXTURES=${fixturesLinux}`, ...this.displayEnv({ display })]);
        // The Stop that cancelled it stops what it launched.
        if (r.cancelled) { return { failure: cancelled }; }
        if (r.exitCode !== 0) {
            const tail = toolError(r);
            const failure = await this.reportRunFailure('start the emulator', platform, {
                ok: false, diagnostics: [err(r.timedOut ? `The ${platform} emulator did not start within ${INSTALL_TIMEOUT_MS / 1000} s.` : `The ${platform} emulator did not start (exit ${r.exitCode}): ${tail}`, 'See the Pebble Logs output; Stop, then run again.')]
            }, { command: args, result: r, timeoutMs: INSTALL_TIMEOUT_MS, display });
            await this.stopLaunched(platform).catch(() => undefined);
            await this.storageStarted(platform, false);
            return { failure };
        }
        const identity = await this.identify(platform);
        if (this.stopRequested) {
            // Stopped after pebble-tool ended: it must not become this window's emulator any more.
            await this.stopLaunched(platform).catch(() => undefined);
            return { failure: cancelled };
        }
        if (!identity) {
            const failure = await this.reportRunFailure('start the emulator', platform, { ok: false, diagnostics: [err(`The ${platform} emulator started, but pebble-tool has no live record of it.`, 'See the Pebble Logs output.')] }, { command: args, result: r, display });
            await this.stopLaunched(platform, true).catch(() => undefined);
            return { failure };
        }
        this.launched.delete(platform);
        await this.storageStarted(platform, true);
        // Ours from here, so that Stop and a failure clean it up.
        const e: OwnedEmulator = { id: `${platform}-${++this.nextId}`, runtime: runtimeId(), platform, sdk: identity.sdk, processes: identity.processes, display, phoneConnected: true, timeFormat: this.timeFormat };
        e.contentSize = startContentSize(e);
        this.emulators.set(platform, e);
        const shown = await this.startDisplay(e);
        if (!shown.ok) {
            await this.stopOwned(e, true).catch(() => undefined);
            return { failure: await this.reportRunFailure('start the display', platform, shown, { display }) };
        }
        this.setState({});
        return { emulator: e };
    }

    /** Starts an emulator, and once more when it lost one of its ports to another program. */
    protected async startWithRetry(platform: Platform, vnc: number, args: string[], env: string[]): Promise<WslResult> {
        const r = await this.bootTool(platform, args, env);
        if (this.stopRequested || !(r.portLost || r.exitCode !== 0 && /Address already in use/.test(r.stdout + r.stderr))) { return r; }
        this.events.onOutput('logs', `[another program took a network port that pebble-tool had chosen for the ${platform} emulator; starting it again]\n`);
        if ((await this.stopLaunched(platform)).length > 0) { return r; }
        // Stop was pressed meanwhile: as if it had cancelled the start.
        if (this.stopRequested) { return { ...r, cancelled: true }; }
        this.launched.set(platform, vnc);
        return this.bootTool(platform, args, env);
    }

    /**
     * One start of an emulator by pebble-tool. It chooses each port by opening and closing it, so another program
     * can take the port before QEMU or pypkjs does. QEMU then ends with an error, but when pypkjs cannot
     * listen, pebble-tool 5.5.1 waits for an answer of that other program without a limit: `portLost`.
     */
    private async bootTool(platform: Platform, args: string[], env: string[]): Promise<WslResult & { portLost?: boolean }> {
        const proc = this.startTool(args, { timeoutMs: INSTALL_TIMEOUT_MS, onOutput: this.logOutput(platform) }, env);
        this.current = proc;
        let portLost = false, checking = false;
        const watch = setInterval(async () => {
            if (checking || portLost) { return; }
            checking = true;
            try {
                if (await this.phoneSimulatorLost(platform) && this.current === proc && !this.stopRequested) { portLost = true; proc.kill(); }
            } catch { /* The next check, or the time limit, finds it. */ } finally { checking = false; }
        }, this.bootCheckMs);
        try {
            const r = await proc.result;
            return portLost ? { ...r, exitCode: null, cancelled: false, portLost } : r;
        } finally {
            clearInterval(watch);
            this.current = undefined;
        }
    }
    /** A start takes about 6 s, so most starts are never checked. */
    protected bootCheckMs = 10_000;

    /** pebble-tool has recorded an emulator of `platform` whose QEMU runs, and whose pypkjs has ended or does not have its port: another program listens there. */
    protected async phoneSimulatorLost(platform: Platform): Promise<boolean> {
        const [sessions, live] = await Promise.all([emulatorSessions(platform), findEmulatorProcesses()]);
        const starting = sessions.find(s => !s.vnc && live.includes(s.processes[0]));
        if (!starting) { return false; }
        const pypkjs = starting.processes[1];
        if (!live.includes(pypkjs)) { return true; }
        const r = await this.startPython(['-c', PORT_OWNER, String(starting.port), pypkjs.split(' ')[0]], { timeoutMs: 10_000 }).result;
        return r.exitCode === 0 && r.stdout.trim() === 'other';
    }

    /** Runs EMULATOR_STORAGE; tests replace it. */
    protected async storage(action: StorageAction, platforms: string[]): Promise<StorageReport[]> {
        const r = await this.startPython(['-c', EMULATOR_STORAGE, action, ...platforms], { timeoutMs: 30_000 }).result;
        const reports = parseStorage(r.stdout);
        return reports.length > 0 ? reports : platforms.map(platform => ({ platform, state: 'error', error: stripAnsi(r.stderr).trim().split('\n').pop() || `exit ${r.exitCode}` }));
    }

    /** Platforms whose storage was cleaned and waits for a start that works. */
    protected readonly cleanedStorage = new Set<string>();
    /** Platforms whose emulator did not start after a cleaning: not cleaned again by this window. */
    protected readonly keepStorage = new Set<string>();

    /** Before an emulator starts: frees the space of deleted apps when little is left (emulator-storage.ts). Never prevents the start. */
    protected async cleanStorage(platforms: string[]): Promise<void> {
        const wanted = platforms.filter(p => !this.keepStorage.has(p));
        if (wanted.length === 0) { return; }
        try {
            for (const r of await this.storage('clean', wanted)) {
                if (r.state === 'cleaned' || r.state === 'pending') { this.cleanedStorage.add(r.platform); }
                if (r.state === 'cleaned') { this.events.onOutput('logs', `[freed ${(r.freed! / 256).toFixed(0)} MB of deleted apps in the storage of the ${r.platform} emulator]\n`); }
                if (r.state === 'error') { this.events.onOutput('logs', `[the storage of the ${r.platform} emulator was not checked: ${r.error}]\n`); }
            }
        } catch (e) {
            this.events.onOutput('logs', `[the emulator storage was not checked: ${(e as Error).message}]\n`);
        }
    }

    /** The emulator started and answered, so the backup of a cleaning is not needed any more; or it did not start, and gets its old storage back. */
    protected async storageStarted(platform: string, ok: boolean): Promise<void> {
        if (!this.cleanedStorage.has(platform)) { return; }
        try {
            const [r] = await this.storage(ok ? 'done' : 'undo', [platform]);
            if (r.state === 'done' || r.state === 'undone' || r.state === 'none') { this.cleanedStorage.delete(platform); }
            if (r.state === 'undone') {
                this.keepStorage.add(platform);
                this.events.onOutput('logs', `[the storage of the ${platform} emulator is again as it was before the start]\n`);
            }
        } catch (e) {
            this.events.onOutput('logs', `[the backup of the ${platform} emulator storage was kept: ${(e as Error).message}]\n`);
        }
    }

    /** `failure` of an install, or, when the emulator's storage is full, what to do about that. */
    protected async explainInstall(platform: Platform, failure: OperationResult): Promise<OperationResult> {
        const [report] = await this.storage('check', [platform]).catch(() => []);
        if (!storageFull(report)) { return failure; }
        return { ok: false, storageFull: platform, diagnostics: [err(`The app was not installed: the storage of the ${platform} emulator is full.`, STORAGE_FULL_ACTION)] };
    }

    /** The emulator's websockify on loopback; done when Windows gets the RFB greeting of its QEMU through it. */
    protected async startDisplay(e: OwnedEmulator): Promise<OperationResult> {
        const { vnc, wsPort } = e.display;
        const forward = [`127.0.0.1:${wsPort}`, `127.0.0.1:${5900 + vnc}`];
        this.events.onOutput('logs', `> websockify ${forward.join(' ')}   (display of the ${e.platform} emulator)\n`);
        let out = '';
        let found: (pid: number | undefined) => void = () => undefined;
        const pid = new Promise<number | undefined>(resolve => { found = resolve; });
        // Python prints its PID, then becomes websockify (execv, same PID), so that Stop can signal exactly this process.
        const exec = "import os, sys; print(os.getpid(), flush=True); os.execv(sys.executable, [sys.executable, '-m', 'websockify'] + sys.argv[1:])";
        const proc = startPebbleUserProcess(RUNTIME.pebbleToolPython, ['-c', exec, '--heartbeat=30', ...forward], RUNTIME.home, {
            onOutput: text => {
                if (out.length > 4096) { return; }
                out += text;
                const m = /^(\d+)\r?\n/.exec(out);
                if (m) { found(Number(m[1])); }
            },
        });
        proc.result.then(r => {
            found(undefined);
            if (e.websockify?.proc === proc && this.emulators.get(e.platform) === e) { this.events.onOutput('logs', `[display of the ${e.platform} emulator ended: exit ${r.exitCode}]\n`); }
        }, () => found(undefined));
        const linuxPid = await Promise.race([pid, new Promise<undefined>(resolve => setTimeout(resolve, 15_000))]);
        if (!linuxPid) {
            proc.kill();
            return { ok: false, diagnostics: [err(`The display of the ${e.platform} emulator (websockify) did not start: ${stripAnsi(out).trim().split('\n').pop() ?? 'no output'}`)] };
        }
        e.websockify = { pid: linuxPid, proc };
        if (!await displayAnswers(wsPort, 15_000)) {
            return { ok: false, diagnostics: [err(`The display of the ${e.platform} emulator does not answer at ws://127.0.0.1:${wsPort}: ${stripAnsi(out).trim().split('\n').slice(1).pop() ?? 'no output'}`, 'See the Pebble Logs output; another program may use that port.')] };
        }
        return ok();
    }

    protected async relay(e: OwnedEmulator, packets: (QemuPacket | Uint8Array<ArrayBuffer>)[]): Promise<void> {
        e.port ??= await pypkjsPort(e.platform);
        await relayToEmulator(e.port, packets);
    }

    protected install(e: OwnedEmulator, pbwLinux: string, fixturesLinux: string, app: InstalledApp | undefined): Promise<OperationResult> {
        const platform = e.platform;
        // Neutral cwd so the project folder is not locked. pypkjs reads PYPKJS_PLUGIN_FIXTURES when the emulator starts (ignored when it is reused).
        const args = ['install', '--emulator', platform, '--logs', pbwLinux];
        this.events.onOutput('logs', `> pebble ${args.join(' ')}   (in ${RUNTIME.home})\n`);
        const ready = 'App install succeeded';
        const output = this.logOutput(platform);
        // Read now, because a later build replaces the file. Until this install succeeds, the watch may have another build.
        const build = e.lastInstall && installedBuild(e.lastInstall.pbw);
        e.installed = undefined;
        let crashes: CrashWatcher | undefined;
        let seen = '';
        return new Promise<OperationResult>(resolve => {
            let settled = false;
            const settle = (r: OperationResult | Promise<OperationResult>) => { if (!settled) { settled = true; clearTimeout(timer); resolve(r); } };
            const proc = this.startTool(args, {
                onOutput: text => {
                    output(text);
                    const clean = stripAnsi(text);
                    crashes?.push(clean);
                    seen = (seen + clean).slice(-8192);
                    // Output still arriving from a stream that Stop or a newer install replaced changes nothing.
                    if (!settled && e.logs === proc && seen.includes(ready)) {
                        e.app = app;
                        e.installed = build;
                        crashes = this.watchCrashes(e, output);
                        crashes.push(seen.slice(seen.indexOf(ready)));
                        this.setState({});
                        settle(ok());
                    }
                },
            }, [`PYPKJS_PLUGIN_FIXTURES=${fixturesLinux}`, ...this.displayEnv(e)]);
            e.logs = proc;
            const timer = setTimeout(() => {
                if (e.logs === proc) { this.killLogs(e); }
                settle(this.reportRunFailure('install the app', platform,
                    { ok: false, diagnostics: [err(`Install did not finish within ${INSTALL_TIMEOUT_MS / 1000} s.`, 'See the Pebble Logs output.')] },
                    { command: args, output: seen, timeoutMs: INSTALL_TIMEOUT_MS, waitedFor: `${ready}.` }));
            }, INSTALL_TIMEOUT_MS);
            proc.result.then(r => {
                // Ended by us: Stop, the next Run, the timeout or shutdown all kill it first.
                const ours = r.cancelled || e.logs !== proc;
                if (e.logs === proc) { e.logs = undefined; }
                this.events.onOutput('logs', `[${platform} log stream ended: exit ${r.exitCode}]\n`);
                crashes?.end();
                if (settled) {
                    if (!ours) { void this.logStreamEnded(e); }
                    return;
                }
                const tail = seen.split(/\r?\n/).filter(l => l.trim()).slice(-3).join(' | ');
                settle(r.cancelled
                    ? { ok: false, diagnostics: [{ severity: 'info', message: 'Run cancelled.' }] }
                    : this.explainInstall(platform, { ok: false, diagnostics: [err(`Install failed (exit ${r.exitCode}): ${tail}`, 'See the Pebble Logs output.')] })
                        .then(failure => this.reportRunFailure('install the app', platform, failure, { command: args, result: r })));
            }, ex => settle(this.reportRunFailure('install the app', platform, { ok: false, diagnostics: [err(String(ex))] }, { command: args, output: seen, error: ex })));
        });
    }

    /**
     * The emulator went away without Stop: a crash, a kill in a terminal, or a pebble-tool command for its
     * platform with --vnc, which replaces it with pebble-tool's single VNC emulator. Says what is recorded now.
     */
    protected async explainLostEmulator(platform: Platform): Promise<void> {
        let detail = '';
        try {
            const [sessions, processes] = await Promise.all([emulatorSessions(platform), findEmulatorProcesses()]);
            const vnc = sessions.filter(s => s.vnc && s.processes.slice(0, 2).every(p => processes.includes(p)));
            detail = vnc.length ? ` It was replaced by pebble-tool's VNC emulator (${vnc.map(s => s.summary).join('; ')}): a pebble command with --vnc does this, for example in a terminal.`
                : ` Emulator processes now: ${processes.join(', ') || 'none'}.`;
        } catch { /* only the explanation is lost */ }
        this.events.onOutput('logs', `[${new Date().toISOString()}] The ${platform} emulator stopped without Stop.${detail} Run starts it again.\n`);
    }

    /** Ends the emulator's log stream only; the emulator and its state stay. */
    protected killLogs(e: OwnedEmulator): void {
        const logs = e.logs;
        e.logs = undefined;
        logs?.kill();
    }

    /**
     * Stops exactly this emulator: its QEMU, pypkjs and websockify, by PID and name. Unless `keepSelection`
     * (it is replaced), the panel then shows the first remaining emulator in platform order, or none.
     */
    protected async stopOwned(e: OwnedEmulator, keepSelection = false): Promise<OperationResult> {
        this.killLogs(e);
        // Before the emulator: a pebble command that finds no emulator would start one.
        await this.stopBackground(e);
        clearTimeout(e.holdTimer);
        if (this.config?.device === e.id) { this.dropConfig(); }
        const left = await this.killProcesses([...e.processes, ...(e.websockify ? [`${e.websockify.pid} websockify`] : [])]);
        e.websockify?.proc.kill();
        if (left.length > 0) { return this.stillRunning(left); }
        if (this.emulators.get(e.platform) === e) { this.emulators.delete(e.platform); }
        if (!keepSelection && this.active === e.platform) { this.setActive(PLATFORMS.find(p => this.emulators.has(p))); }
        this.setState({});
        return ok();
    }

    /** Cancels the foreground operation and stops the emulator it was starting or installing into, else the active one. Other emulators keep running. */
    async stop(): Promise<OperationResult> {
        // Closing the IDE during a Stop has to wait for that Stop.
        if (this._state.operation === 'stopping') { return this.killing ?? ok(); }
        // No emulator can be running then; `pebble kill` must not run into a half-replaced tool.
        if (this._state.operation === 'versions') { this.cancelVersionChange(); return ok(); }
        // A foreground operation resets the state itself once its cancelled process exits.
        const foreground = this._state.operation !== 'none';
        // Idle without an emulator of its own, Stop is the Stop Emulator answer to one left from an earlier session.
        const platform = foreground ? this.target ?? this.active : this.active && this.emulators.has(this.active) ? this.active : undefined;
        this.stopRequested = foreground;
        this.current?.kill();
        // Cancelling a build, Create or Clean while no emulator of this window runs or starts: nothing to stop.
        // The emulators of this user (a terminal's, an earlier session's) are not this Stop's to end.
        if (foreground && platform === undefined) { return ok(); }
        if (!foreground) { this.setState({ operation: 'stopping' }); }
        try {
            return await this.killEmulator(platform);
        } finally {
            if (!foreground) { this.setState({ operation: 'none' }); }
        }
    }

    /** Cancels the foreground operation and stops every emulator of this workflow, one by one by its own processes (closing the IDE). */
    async stopAll(): Promise<OperationResult> {
        if (this._state.operation === 'versions') { this.cancelVersionChange(); return ok(); }
        const foreground = this._state.operation !== 'none';
        const platforms = [...new Set([...(foreground && this.target ? [this.target] : []), ...this.emulators.keys()])];
        this.stopRequested = foreground;
        this.current?.kill();
        if (!foreground) { this.setState({ operation: 'stopping' }); }
        try {
            for (const platform of platforms) {
                const r = await this.killEmulator(platform);
                if (!r.ok) { return r; }
            }
            return ok();
        } finally {
            if (!foreground) { this.setState({ operation: 'none' }); }
        }
    }

    /** Closes one emulator (its × in the panel). A Run that is installing into it is cancelled; one for another emulator goes on. */
    async stopEmulator(id: string): Promise<OperationResult> {
        const e = this.find(id);
        if (!e) { return ok(); }
        if (this._state.operation !== 'none' && this.target === e.platform) { return this.stop(); }
        return this.killEmulator(e.platform);
    }

    /**
     * Stops emulators, one request after another. For a platform: this workflow's emulator of it by its own
     * processes, and what a start of it launched that never became that emulator (one that Stop cancelled),
     * by its display; other emulators of this user keep running, also ones of that platform. With no target
     * and no emulator of its own (the Stop Emulator answer to an emulator left from an earlier session): that
     * one (stopLeftover). With 'all' (Reset, while the other windows are idle): its own ones, then killAll.
     */
    protected killEmulator(target?: Platform | 'all'): Promise<OperationResult> {
        // The same request while it runs (Stop during a Run that is replacing that emulator) shares it.
        if (this.killing && this.killingTarget === target) { return this.killing; }
        const next = (this.killing ?? Promise.resolve(ok())).catch(() => undefined).then(() => this.doKillEmulator(target));
        this.killing = next;
        this.killingTarget = target;
        next.finally(() => { if (this.killing === next) { this.killing = undefined; this.killingTarget = undefined; } }).catch(() => undefined);
        return next;
    }
    protected killing: Promise<OperationResult> | undefined;
    protected killingTarget: Platform | 'all' | undefined;

    protected async doKillEmulator(target?: Platform | 'all'): Promise<OperationResult> {
        // A pebble-tool command that finds no emulator starts one, so none may be left running for the target.
        const control = this.control && (target === 'all' || this.controlTarget === target) ? this.control : undefined;
        control?.kill();
        const current = target === 'all' || target === this.target ? this.current : undefined;
        await Promise.all([control, current].flatMap(p => p ? [p.result.catch(() => undefined)] : []));
        if (target !== 'all') {
            const e = target && this.emulators.get(target);
            // An unreadable record must not keep Stop from working.
            if (e) {
                const stopped = await this.stopOwned(e);
                if (!stopped.ok) { return stopped; }
            }
            if (target) {
                const still = await this.stopLaunched(target).catch(() => []);
                return still.length ? this.stillRunning(still) : ok();
            }
            return this.emulators.size > 0 ? ok() : this.stopLeftover();
        }
        for (const e of [...this.emulators.values()]) {
            const stopped = await this.stopOwned(e);
            if (!stopped.ok) { return stopped; }
        }
        return this.killAll();
    }

    /** Stops the emulators that no window started; while another window has emulators, by PID, so that those go on. */
    protected async stopLeftover(): Promise<OperationResult> {
        if (this.shared.startingElsewhere(this)) {
            return { ok: false, diagnostics: [err('Another Workbench window is starting an emulator, so nothing was stopped.', 'Try again when it has started.')] };
        }
        return (await this.shared.startAlone(this, () => false, () => undefined, async () => {
            const { processes, displays } = this.shared.othersEmulators(this);
            if (processes.length + displays.length === 0) { return this.killAll(); }
            const left = await this.killProcesses(await this.leftoverProcesses());
            return left.length > 0 ? this.stillRunning(left) : ok();
        }))!;
    }

    /** Live emulator processes that are not another window's. */
    protected async leftoverProcesses(): Promise<string[]> {
        const before = this.shared.othersEmulators(this);
        const list = await this.listProcesses();
        const after = this.shared.othersEmulators(this);
        const displays = [...before.displays, ...after.displays];
        // websockify runs one more process per connected panel, so it is told by the display it serves.
        const serving = list.filter(p => p.id.endsWith(' websockify') && displays.some(vnc => p.command.endsWith(` 127.0.0.1:${5900 + vnc}`))).map(p => p.id);
        const theirs = new Set([...before.processes, ...after.processes, ...serving, ...displays.flatMap(vnc => launchedOnDisplay(list, vnc))]);
        return list.map(p => p.id).filter(p => !theirs.has(p));
    }
    protected listProcesses(): Promise<EmulatorProcess[]> { return listEmulatorProcesses(); }

    /** `pebble kill`, verified, escalated once to `pebble kill --force` (SIGKILL); what is left after that is killed by PID. */
    protected async killAll(): Promise<OperationResult> {
        for (const args of [['kill'], ['kill', '--force']]) {
            this.events.onOutput('logs', `> pebble ${args.join(' ')}   (in ${RUNTIME.home})\n`);
            const r = await startPebbleUserProcess(RUNTIME.pebbleTool, args, RUNTIME.home, { timeoutMs: 60_000 }).result;
            this.events.onOutput('logs', r.stdout + r.stderr + `[pebble ${args.join(' ')}: exit ${r.exitCode}]\n`);
            if ((await findEmulatorProcesses()).length === 0) { return ok(); }
        }
        const unrecorded = await findEmulatorProcesses();
        if (unrecorded.length > 0) {
            this.events.onOutput('logs', `> kill -KILL ${unrecorded.join(', ')}   (not recorded by pebble-tool)\n`);
            await startPebbleUserProcess('/usr/bin/kill', ['-KILL', ...unrecorded.map(p => p.split(' ')[0])], undefined, { timeoutMs: 30_000 }).result;
            await new Promise(resolve => setTimeout(resolve, 500));
        }
        const left = await findEmulatorProcesses();
        return left.length === 0 ? ok() : this.stillRunning(left);
    }

    /** SIGTERM, then SIGKILL, to exactly these emulator processes ("pid name"); returns those still running. */
    protected async killProcesses(processes: string[]): Promise<string[]> {
        if (processes.length === 0) { return []; }
        // Matched by PID and name again, so that a reused PID is not signalled.
        const running = async () => (await findEmulatorProcesses()).filter(p => processes.includes(p));
        for (const signal of ['-TERM', '-KILL']) {
            const live = await running();
            if (live.length === 0) { return []; }
            this.events.onOutput('logs', `> kill ${signal} ${live.join(', ')}\n`);
            await startPebbleUserProcess('/usr/bin/kill', [signal, ...live.map(p => p.split(' ')[0])], undefined, { timeoutMs: 30_000 }).result;
            await new Promise(resolve => setTimeout(resolve, 500));
        }
        return running();
    }

    protected stillRunning(left: string[]): OperationResult {
        return {
            ok: false, diagnostics: [err(`Emulator processes are still running ${RUNTIME.where} after kill -KILL: ${left.join('; ')}`,
                `Stop them from a terminal: ${RUNTIME.kind === 'wsl' ? `wsl.exe --distribution ${RUNTIME.distribution} --user ${RUNTIME.user} --exec ` : ''}/usr/bin/pkill -KILL -u ${RUNTIME.user} -f qemu-pebble`)]
        };
    }

    /**
     * Stops every emulator, wipes the data of the active SDK (`pebble wipe`: installed apps and settings
     * of all platforms) and restores the default plugin data. The next Run boots a fresh emulator.
     */
    resetEmulator(): Promise<OperationResult> {
        return this.guarded('stopping', undefined, async () => {
            // The wipe removes the data of every emulator, so none may keep running.
            const killed = await this.killEmulator('all');
            if (!killed.ok) { return killed; }
            this.events.onOutput('logs', `> pebble wipe   (in ${RUNTIME.home})\n`);
            const r = await startPebbleUserProcess(RUNTIME.pebbleTool, ['wipe'], RUNTIME.home, { timeoutMs: 60_000 }).result;
            this.events.onOutput('logs', r.stdout + r.stderr + `[pebble wipe: exit ${r.exitCode}]\n`);
            if (r.exitCode !== 0) { return { ok: false, diagnostics: [err(`pebble wipe failed (exit ${r.exitCode}).`, 'See the Pebble Logs output.')] }; }
            forgetContentSizes(runtimeId(), await currentSdk().catch(() => undefined));
            await resetPluginFixtures();
            return ok();
        }, { alone: true });
    }

    protected config: OpenConfig | undefined;

    /**
     * Asks the app running in the active emulator for its phone-side settings page (Clay or a custom page).
     * One at a time: the page belongs to that emulator and app start, and `state.configSession` is cleared
     * when either ends or another emulator is shown, after which closeAppConfig refuses its answer.
     */
    async openAppConfig(): Promise<OperationResult & { config?: AppConfigPage }> {
        const e = this.active && this.emulators.get(this.active);
        const app = e?.app;
        if (!e || !app || this._state.operation !== 'none') { return { ok: false, diagnostics: [err('No app is running in the emulator.', 'Run the app first.')] }; }
        const unavailable = controlUnavailable('settings', e.platform, e.phoneConnected);
        if (unavailable) { return { ok: false, diagnostics: [err(unavailable)] }; }
        if (this.config) { return { ok: false, diagnostics: [err('The app settings are already open.')] }; }
        const config: OpenConfig = this.config = { abort: new AbortController(), device: e.id };
        try {
            const session = await AppConfigSession.open(await pypkjsPort(e.platform), app, reason => {
                if (this.config !== config) { return; }
                this.events.onOutput('logs', `[app settings closed: ${reason}]\n`);
                this.dropConfig();
                this.setState({});
            }, config.abort.signal);
            if (this.config !== config) { session.close(); throw new Error('The emulator session ended.'); }
            config.session = session;
            this.setState({ configSession: session.id });
            return { ok: true, diagnostics: [], config: { id: session.id, url: session.url, app } };
        } catch (ex) {
            if (this.config === config) { this.config = undefined; }
            return { ok: false, diagnostics: [err((ex as Error).message)] };
        }
    }

    /** Ends that settings page: sends what it returned to the app, or a cancel (undefined or empty). */
    async closeAppConfig(id: string, response?: string): Promise<OperationResult> {
        // From the frontend: anything but text (an array would go out as raw bytes) is refused.
        if (response !== undefined && typeof response !== 'string') { return { ok: false, diagnostics: [err('The settings page answer must be text; nothing was sent.')] }; }
        const session = this.config?.session;
        if (!session || session.id !== id) {
            // A cancel has nothing to lose; an answer from an ended session must not reach a newer one.
            return response ? { ok: false, diagnostics: [err('The emulator session of this settings page has ended, so the settings were not sent.', 'Run the app and open its settings again.')] } : ok();
        }
        this.config = undefined;
        this.setState({ configSession: undefined });
        try {
            await session.respond(response);
            return ok();
        } catch (e) {
            return { ok: false, diagnostics: [err((e as Error).message)] };
        }
    }

    /** Forgets the settings page without telling the app; the host closes its window on the state change. */
    protected dropConfig(): void {
        const config = this.config;
        this.config = undefined;
        this._state.configSession = undefined;
        config?.abort.abort();
        config?.session?.close();
    }

    protected emulatorQueue: Promise<unknown> = Promise.resolve();
    /** The pebble-tool process of the control that is being applied, and the platform of its emulator. */
    protected control: WslProcess | undefined;
    protected controlTarget: Platform | undefined;

    /**
     * Applies one control to one emulator: the one with id `emulator`, else the active one when the control is
     * sent. pebble-tool (--emulator <platform>) or the relay apply it. Controls are serialized so that they
     * reach an emulator in order, and one whose emulator has stopped or restarted by its turn is refused.
     * Success means that the emulator took the command: the watch does not confirm it.
     */
    emulatorCommand(command: EmulatorCommand, emulator?: string): Promise<OperationResult> {
        const e = emulator ? this.find(emulator) : this.active && this.emulators.get(this.active);
        const ended: OperationResult = { ok: false, diagnostics: [err('The emulator stopped before this was applied.')] };
        // Letting go of a button of an emulator that is gone has nothing left to do.
        if (command.kind === 'button' && command.action === 'up' && !e) { return Promise.resolve({ ok: true, diagnostics: [] }); }
        if (command.kind === 'button' && command.action && e) { return this.holdButton(e, command.button, command.action); }
        const run = async (): Promise<OperationResult> => {
            if (!e) {
                return emulator ? { ok: false, diagnostics: [err('That emulator is no longer running, so this was not sent.')] }
                    : { ok: false, diagnostics: [err('No emulator is attached.', 'Run the app first.')] };
            }
            const platform = e.platform;
            if (this.emulators.get(platform) !== e) { return { ok: false, diagnostics: [err(`The ${platform} emulator was restarted or closed, so this was not sent to it.`, 'Apply it again.')] }; }
            if (this._state.operation === 'installing' && this.target === platform) { return { ok: false, diagnostics: [err('The app is being installed, so this was not sent.', 'Apply it again when Run has finished.')] }; }
            const unavailable = controlUnavailable(command.kind, platform, e.phoneConnected, e.battery?.charging);
            if (unavailable) { return { ok: false, diagnostics: [err(unavailable)] }; }
            const started = Date.now();
            let args: string[];
            const env: string[] = [];
            let screenshot: string | undefined;
            let pinFile: { path: string; json: string } | undefined, pinId: string | undefined;
            let download: string | undefined;
            /** A command that goes first. */
            let before: string[] | undefined;
            switch (command.kind) {
                case 'button': {
                    if (!BUTTONS.includes(command.button)) { throw new Error(`Unknown button ${command.button}.`); }
                    const ms = command.durationMs ?? 100;
                    if (!Number.isInteger(ms) || ms < 50 || ms > 10_000) { throw new Error('Press duration must be 50 to 10000 ms.'); }
                    await this.relay(e, buttonPackets(command.button, ms));
                    return { ok: true, diagnostics: [], durationMs: Date.now() - started };
                }
                case 'bluetooth':
                    if (typeof command.connected !== 'boolean') { throw new Error('Phone connection must be true or false.'); }
                    await this.relay(e, phoneConnectionPackets(command.connected));
                    if (this.emulators.get(platform) === e) {
                        e.phoneConnected = command.connected;
                        // Either change restarts the phone's side of the app, so an open settings page has lost its app.
                        if (this.config?.device === e.id) { this.dropConfig(); }
                        this.setState({});
                    }
                    return { ok: true, diagnostics: [], durationMs: Date.now() - started };
                case 'datetime': {
                    // emu-set-time gives the watch the zone in TZ, so the watch shows `local`.
                    const time = watchTime(command.local, command.zone);
                    args = ['emu-set-time', String(time.seconds)];
                    env.push(`TZ=${time.tz}`);
                    break;
                }
                case 'compass':
                    if (!Number.isInteger(command.heading) || command.heading < 0 || command.heading > 359) { throw new Error('Heading must be 0 to 359 degrees.'); }
                    if (!COMPASS_CALIBRATIONS.includes(command.calibration)) { throw new Error(`Unknown compass calibration ${command.calibration}.`); }
                    args = ['emu-compass', '--heading', String(command.heading), `--${command.calibration}`];
                    // The firmware tells apps about a new calibration only together with a new heading: turn there from the other side.
                    if ((e.compass?.heading ?? 0) === command.heading && e.compass?.calibration !== command.calibration) {
                        before = ['emu-compass', '--heading', String((command.heading + 180) % 360), `--${command.calibration}`];
                    }
                    break;
                case 'tap':
                    if (!TAP_DIRECTIONS.includes(command.direction)) { throw new Error(`Unknown tap direction ${command.direction}.`); }
                    args = ['emu-tap', '--direction', command.direction];
                    break;
                case 'accel': {
                    if (command.preset !== undefined) {
                        if (!ACCEL_PRESETS.includes(command.preset)) { throw new Error(`Unknown accelerometer preset ${command.preset}.`); }
                        args = ['emu-accel', command.preset];
                        break;
                    }
                    const { x, y, z } = command;
                    if (![x, y, z].every(v => Number.isInteger(v) && Math.abs(v) <= ACCEL_LIMIT)) { throw new Error(`Accelerometer values must be whole numbers from -${ACCEL_LIMIT} to ${ACCEL_LIMIT} milli-g.`); }
                    await this.relay(e, accelPackets({ x, y, z }));
                    if (this.emulators.get(platform) === e) {
                        e.accel = { x, y, z };
                        this.setState({});
                    }
                    return { ok: true, diagnostics: [], durationMs: Date.now() - started };
                }
                case 'heartRate':
                    if (!Number.isInteger(command.bpm) || command.bpm < HEART_RATE_RANGE.min || command.bpm > HEART_RATE_RANGE.max) { throw new Error(`Heart rate must be ${HEART_RATE_RANGE.min} to ${HEART_RATE_RANGE.max} BPM.`); }
                    if (!HEART_RATE_QUALITIES.includes(command.quality)) { throw new Error(`Unknown signal quality ${command.quality}.`); }
                    args = ['emu-heart-rate', String(command.bpm), '--quality', command.quality];
                    break;
                case 'steps':
                    if (!Number.isInteger(command.count) || command.count < 0 || command.count > STEPS_MAX) { throw new Error(`Steps must be a whole number from 0 to ${STEPS_MAX}.`); }
                    args = ['emu-steps', String(command.count)];
                    break;
                case 'sleep': {
                    const { minutes, restfulMinutes } = command;
                    if (!Number.isInteger(minutes) || minutes < 0 || minutes > SLEEP_MAX_MINUTES) { throw new Error(`Sleep must be 0 to ${SLEEP_MAX_MINUTES} minutes.`); }
                    if (!Number.isInteger(restfulMinutes) || restfulMinutes < 0 || restfulMinutes > minutes) { throw new Error('Restful sleep must be 0 minutes up to the total sleep.'); }
                    args = ['emu-sleep', String(minutes), '--restful', String(restfulMinutes)];
                    break;
                }
                case 'distance':
                    if (!Number.isInteger(command.meters) || command.meters < 0 || command.meters > DISTANCE_MAX_METERS) { throw new Error(`Distance must be a whole number of meters from 0 to ${DISTANCE_MAX_METERS}.`); }
                    args = ['emu-distance', String(command.meters)];
                    break;
                case 'calories': {
                    const { active, resting } = command;
                    if (![active, resting].every(v => Number.isInteger(v) && v >= 0 && v <= CALORIES_MAX)) { throw new Error(`Calories must be whole numbers from 0 to ${CALORIES_MAX} kcal.`); }
                    args = ['emu-calories', String(active), '--resting', String(resting)];
                    break;
                }
                case 'activeTime':
                    if (!Number.isInteger(command.minutes) || command.minutes < 0 || command.minutes > SLEEP_MAX_MINUTES) { throw new Error(`Active time must be 0 to ${SLEEP_MAX_MINUTES} minutes.`); }
                    args = ['emu-active-time', String(command.minutes)];
                    break;
                case 'quickView':
                    if (typeof command.on !== 'boolean') { throw new Error('Quick View must be on or off.'); }
                    args = ['emu-set-timeline-quick-view', command.on ? 'on' : 'off'];
                    break;
                case 'contentSize': {
                    if (!CONTENT_SIZES.includes(command.size)) { throw new Error(`Unknown text size ${command.size}.`); }
                    const reason = contentSizeUnavailable(command.size, platform);
                    if (reason) { throw new Error(reason); }
                    args = ['emu-set-content-size', command.size];
                    break;
                }
                case 'location':
                    if (command.latitude === null) { args = ['emu-set-location', '--clear']; break; }
                    if (typeof command.latitude !== 'number' || typeof command.longitude !== 'number' || !(Math.abs(command.latitude) <= 90) || !(Math.abs(command.longitude) <= 180)) { throw new Error('Latitude must be -90 to 90 and longitude -180 to 180.'); }
                    args = ['emu-set-location', String(command.latitude), String(command.longitude)];
                    break;
                case 'battery':
                    if (!Number.isInteger(command.percent) || command.percent < 0 || command.percent > 100) { throw new Error('Battery must be 0 to 100 %.'); }
                    args = ['emu-battery', '--percent', String(command.percent), ...(command.charging ? ['--charging'] : [])];
                    break;
                case 'timeFormat':
                    if (command.format !== '12h' && command.format !== '24h') { throw new Error('Time format must be 12h or 24h.'); }
                    args = ['emu-time-format', '--format', command.format];
                    break;
                case 'screenshot': {
                    if (!usableFolder(command.dir)) { throw new Error(`Screenshot folder must be ${usablePlace()}: ${command.dir}`); }
                    fs.mkdirSync(command.dir, { recursive: true });
                    screenshot = path.join(command.dir, screenFileName(platform, 'png'));
                    args = ['screenshot', '--no-open', await this.linuxPath(screenshot)];
                    break;
                }
                case 'notification':
                    return this.sendNotification(e, checkNotification(command));
                case 'insertPin': {
                    const pin = command.form ? pinFromForm(command.form) : pinFromJson(String(command.json));
                    pinId = pin.id as string;
                    // pypkjs drops it without an error.
                    if (e.deletedPins?.includes(pinId)) { throw new Error(`A pin with the id ${pinId} was deleted, and the emulator does not take that id again. Use another id.`); }
                    const uuid = this.runningAppUuid(e);
                    const file = await this.pinFile();
                    pinFile = { path: file.windows, json: JSON.stringify(pin, undefined, 2) };
                    args = ['insert-pin', file.linux, '--app-uuid', uuid];
                    break;
                }
                case 'deletePin':
                    args = ['delete-pin', `--id=${pinId = checkPinId(command.id)}`];
                    break;
                case 'appMessage':
                    args = appMessageArgs(command.entries, e.messageKeys, this.runningAppUuid(e));
                    break;
                case 'dictation':
                    return this.runBackground(e, 'dictation', command.reply && dictationArgs(command.reply, platform), command.reply);
                case 'mic': {
                    const input = command.input;
                    let file: string | undefined;
                    if (input?.source === 'file') {
                        if (typeof input.file !== 'string' || !usableFolder(input.file) || !fs.existsSync(input.file)) { throw new Error(`Choose a WAV file ${usablePlace()}.`); }
                        file = await this.linuxPath(input.file);
                    }
                    return this.runBackground(e, 'mic', input && [...micArgs(input, file), '--emulator', platform], input);
                }
                case 'micPermission':
                    args = micPermissionArgs(command.state, this.runningAppUuid(e));
                    break;
                case 'dataLogging':
                    return this.listDataLogs(e);
                case 'dataLogDownload': {
                    if (!usableFolder(command.dir)) { throw new Error(`The data logging folder must be ${usablePlace()}: ${command.dir}`); }
                    fs.mkdirSync(command.dir, { recursive: true });
                    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
                    download = path.join(command.dir, `${platform}-session-${command.sessionId}-${stamp}.bin`);
                    // pebble-tool appends to the file.
                    if (fs.existsSync(download)) { throw new Error(`${download} exists already.`); }
                    args = dataLoggingDownloadArgs(command.sessionId, await this.linuxPath(download));
                    break;
                }
                default:
                    throw new Error('Unknown emulator command.');
            }
            if (this.emulators.get(platform) !== e) { return ended; }
            args.push('--emulator', platform);
            if (pinFile) { fs.mkdirSync(path.dirname(pinFile.path), { recursive: true }); fs.writeFileSync(pinFile.path, pinFile.json, 'utf8'); }
            const send = (a: string[]) => {
                this.controlTarget = platform;
                const control = this.control = this.startTool(a, { timeoutMs: 60_000 }, [...this.displayEnv(e), ...env]);
                return control.result.finally(() => {
                    this.control = undefined; this.controlTarget = undefined;
                    if (pinFile) { fs.rmSync(pinFile.path, { force: true }); }
                });
            };
            if (before) {
                const first = await send([...before, '--emulator', platform]);
                if (first.cancelled || this.emulators.get(platform) !== e) { return ended; }
            }
            const r = await send(args);
            if (r.cancelled) { return ended; }
            if (r.exitCode !== 0) {
                this.events.onOutput('logs', `> pebble ${args.join(' ')}\n${r.stdout + r.stderr}[exit ${r.exitCode}]\n`);
                return { ok: false, diagnostics: [err(`pebble ${args[0]} failed (exit ${r.exitCode}): ${toolError(r)}`, 'See the Pebble Logs output.')] };
            }
            if (screenshot && !fs.existsSync(screenshot)) {
                return { ok: false, diagnostics: [err(`pebble screenshot reported success but ${screenshot} was not written.`)] };
            }
            if (download) {
                const said = stripAnsi(r.stdout).trim().split('\n').pop() ?? '';
                // "Session N has no data" or "not found" exit 0 and write nothing.
                if (!fs.existsSync(download)) { return { ok: false, diagnostics: [err(said || `Nothing was downloaded from session ${(command as { sessionId: number }).sessionId}.`)] }; }
                return { ok: true, diagnostics: [], files: [download], durationMs: r.durationMs };
            }
            if (command.kind === 'battery' && this.emulators.get(platform) === e) {
                e.battery = { percent: command.percent, charging: !!command.charging };
                this.setState({});
            }
            if (command.kind === 'accel' && command.preset !== undefined && this.emulators.get(platform) === e) {
                e.accel = ACCEL_PRESET_VALUES[command.preset];
                this.setState({});
            }
            if (command.kind === 'compass') { e.compass = { heading: command.heading, calibration: command.calibration }; }
            if (command.kind === 'heartRate' && this.emulators.get(platform) === e) {
                e.heartRate = { bpm: command.bpm, quality: command.quality };
                this.setState({});
            }
            if (command.kind === 'steps' && this.emulators.get(platform) === e) {
                e.steps = command.count;
                this.setState({});
            }
            if (command.kind === 'sleep' && this.emulators.get(platform) === e) {
                e.sleep = { minutes: command.minutes, restfulMinutes: command.restfulMinutes };
                this.setState({});
            }
            if (this.emulators.get(platform) === e) {
                const sent = command.kind === 'distance' ? { distance: command.meters }
                    : command.kind === 'calories' ? { calories: { active: command.active, resting: command.resting } }
                        : command.kind === 'activeTime' ? { activeMinutes: command.minutes }
                            : command.kind === 'quickView' ? { quickView: command.on }
                                : command.kind === 'contentSize' ? { contentSize: command.size }
                                    : command.kind === 'micPermission' ? { micPermission: command.state }
                                    : command.kind === 'insertPin' ? { pins: [...(e.pins ?? []).filter(id => id !== pinId), pinId!] }
                                        : command.kind === 'deletePin' ? { pins: (e.pins ?? []).filter(id => id !== pinId), deletedPins: [...e.deletedPins ?? [], pinId!] } : undefined;
                if (sent) {
                    Object.assign(e, sent);
                    this.setState({});
                }
            }
            if (command.kind === 'contentSize') { rememberContentSize(e, command.size); }
            if (command.kind === 'timeFormat') {
                this.timeFormat = command.format;
                if (this.emulators.get(platform) === e) {
                    e.timeFormat = command.format;
                    this.setState({});
                }
            }
            return { ok: true, diagnostics: [], screenshot, durationMs: r.durationMs };
        };
        const next = this.emulatorQueue.then(run, run).catch(ex => ({ ok: false, diagnostics: [err((ex as Error).message)] }) as OperationResult);
        this.emulatorQueue = next;
        return next;
    }

    /**
     * Starts `pebble transcribe` or `pebble emu-mic` for `e` in place of the one that runs (`args` null: only
     * stops it). Both run until they are stopped; emu-mic also ends with its input. Started means connected:
     * emu-mic says so, transcribe says nothing, so it counts as started when it has not failed within a few seconds.
     */
    protected async runBackground<K extends 'dictation' | 'mic'>(e: OwnedEmulator, kind: K, args: string[] | null, value: DictationReply | MicInput | null): Promise<OperationResult> {
        await this.stopBackground(e, kind);
        if (!args || !value) { this.setState({}); return ok(); }
        if (this.emulators.get(e.platform) !== e) { return { ok: false, diagnostics: [err('The emulator stopped before this was applied.')] }; }
        let output = '';
        const ready = kind === 'mic' ? 'into the watch microphone' : undefined;
        let started!: () => void;
        const seen = new Promise<void>(resolve => { started = resolve; });
        const proc = this.startTool(args, {
            onOutput: text => { output = (output + stripAnsi(text)).slice(-4096); if (ready && output.includes(ready)) { started(); } },
        }, this.displayEnv(e));
        // Until it is connected it is the running control: a Stop has to end it, or it would start an emulator of its own.
        this.control = proc;
        this.controlTarget = e.platform;
        const timer = setTimeout(() => { if (!ready) { started(); } }, this.backgroundSettleMs);
        const wait = setTimeout(started, 30_000);
        const ended = await Promise.race([seen.then(() => undefined), proc.result]).finally(() => { clearTimeout(timer); clearTimeout(wait); this.control = undefined; this.controlTarget = undefined; });
        if (ended) {
            const r = ended;
            if (r.cancelled || this.emulators.get(e.platform) !== e) { return { ok: false, diagnostics: [err('The emulator stopped before this was applied.')] }; }
            this.events.onOutput('logs', `> pebble ${args.join(' ')}\n${output}[exit ${r.exitCode}]\n`);
            // An input with a duration may end before its first line is read.
            if (r.exitCode === 0 && kind === 'mic') { return ok(); }
            return { ok: false, diagnostics: [err(`pebble ${args[0]} failed (exit ${r.exitCode}): ${toolError({ stdout: output, stderr: '' })}`, 'See the Pebble Logs output.')] };
        }
        if (this.emulators.get(e.platform) !== e) { proc.kill(); return { ok: false, diagnostics: [err('The emulator stopped before this was applied.')] }; }
        (e as { [k in K]?: { proc: WslProcess; reply?: DictationReply; input?: MicInput } })[kind] = kind === 'dictation' ? { proc, reply: value as DictationReply } : { proc, input: value as MicInput };
        this.setState({});
        void proc.result.then(r => {
            if (e[kind]?.proc !== proc) { return; }
            e[kind] = undefined;
            if (!r.cancelled && r.exitCode !== 0) { this.events.onOutput('logs', `> pebble ${args.join(' ')}\n${output}[exit ${r.exitCode}]\n`); }
            this.setState({});
        });
        return ok();
    }

    /** How long `pebble transcribe` must run without failing to count as started: it connects within about a second. */
    protected backgroundSettleMs = 3000;

    /** Ends `pebble transcribe` and `pebble emu-mic` of `e` (or only `kind`) and waits until they have. */
    protected async stopBackground(e: OwnedEmulator, kind?: 'dictation' | 'mic'): Promise<void> {
        const procs = (kind ? [kind] : ['dictation', 'mic'] as const).flatMap(k => {
            const p = e[k]?.proc;
            e[k] = undefined;
            p?.kill();
            return p ? [p.result.catch(() => undefined)] : [];
        });
        await Promise.all(procs);
    }

    /** Lists the watch's data logging sessions with libpebble2, through the emulator's own pypkjs (see LIST_DATA_LOGGING). */
    protected async listDataLogs(e: OwnedEmulator): Promise<OperationResult> {
        e.port ??= await pypkjsPort(e.platform);
        const gone: OperationResult = { ok: false, diagnostics: [err('The emulator stopped before this was applied.')] };
        if (this.emulators.get(e.platform) !== e) { return gone; }
        this.controlTarget = e.platform;
        const control = this.control = this.startPython(['-c', LIST_DATA_LOGGING, String(e.port)], { timeoutMs: 30_000 });
        const r = await control.result.finally(() => { this.control = undefined; this.controlTarget = undefined; });
        if (r.cancelled || this.emulators.get(e.platform) !== e) { return gone; }
        try {
            if (r.exitCode !== 0) { throw new Error(`exit ${r.exitCode}: ${toolError(r)}`); }
            e.dataLogs = parseDataLoggingList(r.stdout);
        } catch (ex) {
            this.events.onOutput('logs', `> data logging list (libpebble2)\n${r.stdout + r.stderr}[exit ${r.exitCode}]\n`);
            return { ok: false, diagnostics: [err(`The data logging sessions were not listed (${(ex as Error).message})`, 'See the Pebble Logs output.')] };
        }
        this.setState({});
        return { ok: true, diagnostics: [], durationMs: r.durationMs };
    }

    /** The UUID of the app running on `e`, which pins and AppMessages go to. */
    protected runningAppUuid(e: OwnedEmulator): string {
        if (!e.app) { throw new Error('No app is running on this emulator. Run one first: pins and AppMessages go to the running app.'); }
        return e.app.uuid;
    }

    /** Where a pin's JSON is written for `pebble insert-pin`: beside the plugin data, which WSL can read (not %LOCALAPPDATA%). */
    protected async pinFile(): Promise<{ windows: string; linux: string }> {
        const windows = path.join(path.dirname(pluginFixturesPath()), `pin-${process.pid}-${Date.now()}-${++pinFiles}.json`);
        return { windows, linux: await this.linuxPath(windows) };
    }

    /** pebble-tool's Python with `args` (`-I`: nothing from the working folder is imported). */
    protected startPython(args: string[], options: WslRunOptions): WslProcess {
        return startPebbleUserProcess(RUNTIME.pebbleToolPython, ['-I', ...args], RUNTIME.home, options);
    }

    /** Sends a notification through the emulator's own pypkjs; success means the watch stored it. */
    protected async sendNotification(e: OwnedEmulator, n: TestNotification): Promise<OperationResult> {
        e.port ??= await pypkjsPort(e.platform);
        if (this.emulators.get(e.platform) !== e) { return { ok: false, diagnostics: [err('The emulator stopped before this was applied.')] }; }
        const payload = Buffer.from(JSON.stringify(n), 'utf8').toString('base64');
        this.controlTarget = e.platform;
        const control = this.control = this.startPython(['-c', SEND_NOTIFICATION, String(e.port), payload], { timeoutMs: 30_000 });
        const r = await control.result.finally(() => { this.control = undefined; this.controlTarget = undefined; });
        if (r.cancelled) { return { ok: false, diagnostics: [err('The emulator stopped before this was applied.')] }; }
        if (r.exitCode !== 0 || !r.stdout.includes('sent')) {
            this.events.onOutput('logs', `> send notification (libpebble2)\n${r.stdout + r.stderr}[exit ${r.exitCode}]\n`);
            return { ok: false, diagnostics: [err(`The notification was not sent (exit ${r.exitCode}): ${stripAnsi(r.stderr || r.stdout).trim().split('\n').pop()}`, 'See the Pebble Logs output.')] };
        }
        return { ok: true, diagnostics: [], durationMs: r.durationMs };
    }

    /**
     * Presses a button down or lets it go. In order with each other, but not behind the other controls: a
     * release must not wait for one of them. A button nobody lets go (a lost frontend) is released in time.
     */
    protected holdButton(e: OwnedEmulator, button: WatchButton, action: 'down' | 'up'): Promise<OperationResult> {
        const run = async (): Promise<OperationResult> => {
            if (!BUTTONS.includes(button) || (action !== 'down' && action !== 'up')) { throw new Error(`Unknown button press ${button} ${action}.`); }
            if (this.emulators.get(e.platform) !== e) { return { ok: action === 'up', diagnostics: action === 'up' ? [] : [err('That emulator is no longer running, so this was not sent.')] }; }
            const held = e.held ??= new Set<WatchButton>();
            if (action === 'down') {
                if (this._state.operation === 'installing' && this.target === e.platform) { return { ok: false, diagnostics: [err('The app is being installed, so this was not sent.')] }; }
                held.add(button);
                e.heldSince = Date.now();
                clearTimeout(e.holdTimer);
                e.holdTimer = setTimeout(() => { for (const b of [...held]) { void this.holdButton(e, b, 'up'); } }, HOLD_LIMIT_MS);
                e.holdTimer.unref?.();
            } else {
                if (!held.delete(button)) { return { ok: true, diagnostics: [] }; }
                // A very short click is still long enough for the firmware to see.
                const wait = (e.heldSince ?? 0) + MIN_PRESS_MS - Date.now();
                if (wait > 0) { await new Promise(resolve => setTimeout(resolve, wait)); }
                if (!held.size) { clearTimeout(e.holdTimer); }
            }
            try {
                await this.relay(e, buttonStatePackets(held));
            } catch (ex) {
                // A release that did not arrive would leave the watch's button down: it is sent again, with what is held then.
                if (action === 'up') {
                    clearTimeout(e.holdTimer);
                    e.holdTimer = setTimeout(() => void this.resendButtons(e), RELEASE_RETRY_MS);
                    e.holdTimer.unref?.();
                }
                throw ex;
            }
            return { ok: true, diagnostics: [] };
        };
        const next = (e.holdQueue ?? Promise.resolve()).then(run, run).catch(ex => ({ ok: false, diagnostics: [err((ex as Error).message)] }) as OperationResult);
        e.holdQueue = next;
        return next;
    }

    /** Sends the buttons held now once more, after a release that failed; in order with the other presses. */
    protected resendButtons(e: OwnedEmulator): Promise<unknown> {
        const run = async () => {
            if (this.emulators.get(e.platform) !== e) { return; }
            await this.relay(e, buttonStatePackets(e.held ?? []));
            if (e.held?.size) { e.holdTimer = setTimeout(() => { for (const b of [...e.held!]) { void this.holdButton(e, b, 'up'); } }, HOLD_LIMIT_MS); e.holdTimer.unref?.(); }
        };
        const next = (e.holdQueue ?? Promise.resolve()).then(run, run).catch(() => undefined);
        e.holdQueue = next;
        return next;
    }

    /** Runs `body` after the controls already waiting, for the emulator with id `emulator` (else the one shown; none if nothing runs). */
    protected onEmulator(emulator: string | undefined, body: (e: OwnedEmulator | undefined) => Promise<OperationResult>): Promise<OperationResult> {
        const e = emulator ? this.find(emulator) : this.active && this.emulators.get(this.active);
        const run = async (): Promise<OperationResult> => {
            if (emulator && (!e || this.emulators.get(e.platform) !== e)) { return { ok: false, diagnostics: [err('That emulator is no longer running, so this was not sent.')] }; }
            if (e && this._state.operation === 'installing' && this.target === e.platform) { return { ok: false, diagnostics: [err('The app is being installed, so this was not sent.', 'Apply it again when Run has finished.')] }; }
            return body(e);
        };
        const next = this.emulatorQueue.then(run, run).catch(ex => ({ ok: false, diagnostics: [err((ex as Error).message)] }) as OperationResult);
        this.emulatorQueue = next;
        return next;
    }

    protected async askPlugins(e: OwnedEmulator, command: number, body?: string): Promise<string> {
        e.port ??= await pypkjsPort(e.platform);
        return pluginRequest(e.port, command, body);
    }

    /** What the file holds, with what this emulator was sent on top (pypkjs reloads the whole file whenever it changes). */
    protected effectiveReadings(e: OwnedEmulator | undefined): { data: PluginFixtures; file: PluginFixtures; stamp: number } {
        const stamp = fs.statSync(pluginFixturesPath()).mtimeMs;
        const file = readPluginFixtures();
        if (e?.readings && e.readings.stamp !== stamp) { e.readings = undefined; }
        return { data: { ...file, ...e?.readings?.sources }, file, stamp };
    }

    async pluginState(emulator?: string): Promise<PluginState> {
        const e = emulator ? this.find(emulator) : this.active && this.emulators.get(this.active);
        const state: PluginState = { emulator: e?.id, platform: e?.platform, forms: [], library: [] };
        try {
            state.library = loadedPlugins();
            await ensurePluginFixtures();
            state.forms = pluginForms(this.effectiveReadings(e).data);
            if (e) { state.installed = (JSON.parse(await this.askPlugins(e, PLUGIN_LIST)) as EmulatorPlugin[]).filter(p => p.kind !== 'builtin'); }
        } catch (ex) {
            state.error = (ex as Error).message;
        }
        return state;
    }

    /**
     * Replaces one built-in plugin's readings (`values` null: none at all). With an emulator, only its pypkjs
     * gets them, live, until it stops or the plugin data file changes; success means pypkjs acknowledged
     * them, not that an app has read them. Without one, they go into the file every new emulator starts with.
     */
    setPluginReading(form: string, values: Record<string, string> | null, emulator?: string): Promise<OperationResult> {
        return this.onEmulator(emulator, async e => {
            await ensurePluginFixtures();
            const { data, file, stamp } = this.effectiveReadings(e);
            const readings = pluginReading(form, values, data, file);
            const started = Date.now();
            if (!e) {
                writePluginFixtures({ ...file, ...Object.fromEntries(readings.map(r => [r.source, r.instances])) });
            } else {
                for (const { source, instances } of readings) {
                    await this.askPlugins(e, PLUGIN_SET_READINGS, JSON.stringify({ source, instances }));
                    e.readings = { stamp, sources: { ...e.readings?.sources, [source]: instances } };
                }
            }
            return { ok: true, diagnostics: [], durationMs: Date.now() - started };
        });
    }

    /** Installs a plugin the user loaded on one running emulator, with `pebble install` as for any .pbw. */
    installPlugin(uuid: string, emulator?: string): Promise<OperationResult> {
        return this.onEmulator(emulator, async e => {
            if (!e) { return { ok: false, diagnostics: [err('No emulator is attached.', 'Start one first.')] }; }
            const { file } = verifiedPlugin(uuid);
            const args = ['install', '--emulator', e.platform, await this.linuxPath(file)];
            this.events.onOutput('logs', `> pebble ${args.join(' ')}   (third-party plugin)\n`);
            const control = this.control = this.startTool(args, { timeoutMs: 60_000 }, this.displayEnv(e));
            this.controlTarget = e.platform;
            const r = await control.result.finally(() => { this.control = undefined; this.controlTarget = undefined; });
            if (r.cancelled) { return { ok: false, diagnostics: [err('The emulator stopped before the plugin was installed.')] }; }
            this.events.onOutput('logs', r.stdout + r.stderr + `[pebble install: exit ${r.exitCode}]\n`);
            if (r.exitCode !== 0) { return { ok: false, diagnostics: [err(`pebble install failed (exit ${r.exitCode}): ${toolError(r)}`, 'See the Pebble Logs output.')] }; }
            // pypkjs reports a plugin it did not take only in its log.
            const listed = (JSON.parse(await this.askPlugins(e, PLUGIN_LIST)) as EmulatorPlugin[]).some(p => p.uuid === uuid);
            return listed ? { ok: true, diagnostics: [], durationMs: r.durationMs }
                : { ok: false, diagnostics: [err('The emulator does not list the plugin after installing it.', 'See the Pebble Logs output.')] };
        });
    }

    /** Takes a plugin off one running emulator (`pebble plugins remove`'s command). */
    removePluginFromEmulator(uuid: string, emulator?: string): Promise<OperationResult> {
        return this.onEmulator(emulator, async e => {
            if (!e) { return { ok: false, diagnostics: [err('No emulator is attached.')] }; }
            pluginPackagePath(uuid); // validates the id
            await this.askPlugins(e, PLUGIN_REMOVE, uuid);
            this.events.onOutput('logs', `[removed plugin ${uuid} from the ${e.platform} emulator]\n`);
            return ok();
        });
    }

    /**
     * Forgets a loaded plugin: off every running emulator, also of other windows, then its cached copies in the data of stopped
     * emulators, so that none of them loads it at its next start, then Workbench's copy.
     */
    removeLoadedPlugin(uuid: string): Promise<OperationResult> {
        return this.onEmulator(undefined, async () => {
            const plugin = loadedPlugins().find(p => p.uuid === uuid);
            if (!plugin) { return ok(); }
            for (const e of [...this.shared.workflows].flatMap(w => [...w.emulators.values()])) {
                const listed = (JSON.parse(await this.askPlugins(e, PLUGIN_LIST)) as EmulatorPlugin[]).some(p => p.uuid === uuid && p.kind === 'plugin');
                if (listed) { await this.askPlugins(e, PLUGIN_REMOVE, uuid); }
            }
            const r = await startPebbleUserProcess(RUNTIME.pebbleToolPython, ['-c', REMOVE_CACHED_PLUGIN, uuid, plugin.sha256, ...plugin.previousSha256 ?? []], RUNTIME.home, { timeoutMs: 60_000 }).result;
            if (r.exitCode !== 0) { return { ok: false, diagnostics: [err(`The plugin could not be removed from the emulators’ data: ${r.stderr.trim().split('\n').pop()}`)] }; }
            if (r.stdout.trim()) { this.events.onOutput('logs', `[removed plugin ${plugin.name} from the stored data of: ${r.stdout.trim().split(/\s+/).join(', ')}]\n`); }
            forgetPlugin(uuid);
            return ok();
        });
    }

    /** Emulator processes in the managed runtime that no window started (for example, left by an earlier session), while this workflow runs none. A websockify alone shows no emulator: it is not one. */
    async findUnattachedEmulator(): Promise<string[]> {
        const unclear = () => this.emulators.size > 0 || this._state.operation !== 'none' || this.shared.startingElsewhere(this);
        if (unclear()) { return []; }
        const left = await this.leftoverProcesses();
        return unclear() || left.every(p => p.endsWith(' websockify')) ? [] : left;
    }

    /** Waits until the running operation has ended (after stopAll), at most `timeoutMs`. */
    async whenIdle(timeoutMs = 15_000): Promise<void> {
        for (const until = Date.now() + timeoutMs; this._state.operation !== 'none' && Date.now() < until;) { await new Promise(resolve => setTimeout(resolve, 50)); }
    }

    /**
     * For a window that is gone, and application shutdown: kills the processes of this workflow's emulators and what a start that has not
     * become one launched (found by its display), bounded by timeoutMs (hosts may kill children after shutdown).
     */
    async dispose(timeoutMs = 4500): Promise<void> {
        const launched = [...this.launched.values()];
        this.launched.clear();
        this.cancelVersionChange();
        const until = Date.now() + timeoutMs;
        this.current?.kill();
        this.control?.kill();
        this.dropConfig();
        const owned = [...this.emulators.values()];
        this.emulators.clear();
        this.active = undefined;
        const pids = owned.flatMap(e => {
            clearTimeout(e.holdTimer);
            e.logs?.kill();
            e.dictation?.proc.kill();
            e.mic?.proc.kill();
            e.websockify?.proc.kill();
            return [...e.processes, ...(e.websockify ? [`${e.websockify.pid} websockify`] : [])];
        });
        await this.shutdownKill(pids, launched, until);
        this.shared.workflows.delete(this);
    }

    /** SIGTERM at shutdown to these processes ("pid name") and to what the starts on these VNC displays launched. */
    protected async shutdownKill(processes: string[], displays: number[], until: number): Promise<void> {
        if (processes.length === 0 && displays.length === 0) { return; }
        const list = await listEmulatorProcesses().catch(() => [] as EmulatorProcess[]);
        const live = [...list.map(p => p.id).filter(p => processes.includes(p)), ...displays.flatMap(vnc => launchedOnDisplay(list, vnc))];
        if (live.length > 0) {
            await startPebbleUserProcess('/usr/bin/kill', ['-TERM', ...live.map(p => p.split(' ')[0])], undefined, { timeoutMs: Math.max(500, until - Date.now()) }).result.catch(() => undefined);
        }
    }
}

/**
 * The watch buttons that one window holds down, so that they are let go when that window goes away (closed,
 * reloaded or crashed while a button was held: it sends no release).
 */
export class WindowButtons {
    /** emulator id ('' for the active one when pressed) → buttons. */
    protected readonly held = new Map<string, Set<WatchButton>>();

    constructor(protected readonly workflow: Pick<PebbleWorkflow, 'emulatorCommand' | 'state'>) { }

    /** emulatorCommand for this window, noting its buttons held down. */
    command(command: EmulatorCommand, emulator?: string): Promise<OperationResult> {
        if (command.kind === 'button' && command.action) {
            const id = emulator ?? this.workflow.state.activeEmulator ?? '';
            const buttons = this.held.get(id) ?? new Set<WatchButton>();
            if (command.action === 'down') { buttons.add(command.button); } else { buttons.delete(command.button); }
            if (buttons.size > 0) { this.held.set(id, buttons); } else { this.held.delete(id); }
        }
        return this.workflow.emulatorCommand(command, emulator);
    }

    /** Lets go of every button this window still holds. */
    async releaseAll(): Promise<void> {
        const held = [...this.held].flatMap(([id, buttons]) => [...buttons].map(button => ({ id, button })));
        this.held.clear();
        await Promise.all(held.map(({ id, button }) => this.workflow.emulatorCommand({ kind: 'button', button, action: 'up' }, id || undefined).catch(() => undefined)));
    }
}
