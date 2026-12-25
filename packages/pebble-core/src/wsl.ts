import { spawn } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import * as os from 'node:os';
import * as path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { DISTRO_RE, SavedRuntimeChoice, USER_RE } from './runtime-config.js';

const OWNER_MARKER = '/etc/pebble-workbench/owner.json';

/** Where the Pebble tools run: in a WSL distribution, or directly on this computer (Linux, later macOS). */
export type RuntimeKind = 'wsl' | 'native';

/** Managed runtime facts from runtime/runtime-manifest.json and the contract in runtime/README.md. */
function describeRuntime(distribution: string, user: string, home: string, managed: boolean, kind: RuntimeKind = 'wsl') {
    return {
        /** Decides how a command starts and how paths map; the code above asks for this and not for the operating system. */
        kind, managed,
        /** The WSL distribution; for a native runtime only its name in messages. */
        distribution, user, home,
        /** Where it is, for messages: "... is running <where>". */
        where: kind === 'native' ? 'on this computer' : `in ${distribution}`,
        // The layout of the official `uv tool install pebble-tool`.
        pebbleTool: `${home}/.local/bin/pebble`,
        pebbleToolPython: `${home}/.local/share/uv/tools/pebble-tool/bin/python`,
        /** pebble-tool's data folder: the SDKs, emulator storage and settings. */
        sdkData: `${home}/.local/share/pebble-sdk`,
        /** More folders at the end of the PATH; a native runtime's own, for example of a Node.js from nvm (native-tools.ts). */
        toolDirs: [] as string[],
        ownerMarker: OWNER_MARKER,
        /** Variables added to every command beside HOME and PATH: a validation run isolates pebble-tool's data folder with one. */
        extraEnv: {} as Record<string, string>,
        /** Why the saved choice cannot be used; nothing runs in any distribution then. */
        configError: undefined as string | undefined,
    };
}

/** A runtime to run commands in: the one in use, or a candidate that is validated before it is selected. */
export type RuntimeTarget = ReturnType<typeof describeRuntime>;

/** Builds the target for an explicit distribution and user; nothing is looked up and nothing runs. */
export const runtimeTarget = (distribution: string, user: string, home: string, managed = false): RuntimeTarget => describeRuntime(distribution, user, home, managed);

/** This computer itself as the runtime: the user's own account and home folder, and nothing in it is managed. */
export const nativeRuntime = (user = os.userInfo().username, home = os.homedir()): RuntimeTarget => describeRuntime('this computer', user, home, false, 'native');

/**
 * The PATH of every command: the usual system folders and the user's ~/.local/bin (where uv puts pebble).
 * No Windows folders and nothing a login shell adds (nvm and the like), so a build behaves the same
 * whatever the distribution's profile files or wsl.conf do.
 */
export const knownPath = (home: string) => `${home}/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`;

type EnvTarget = Pick<RuntimeTarget, 'home' | 'extraEnv'> & Partial<Pick<RuntimeTarget, 'toolDirs'>>;

/** HOME and PATH (known, not inherited) plus the target's own additions. */
export const runtimeEnv = (target: EnvTarget): Record<string, string> => ({ HOME: target.home, PATH: [knownPath(target.home), ...target.toolDirs ?? []].join(':'), ...target.extraEnv });

// PEBBLE_WORKBENCH_DISTRO exists only to test a build against a separately named, project-owned
// distro (for example to check a clean import); it is validated like any distro name in buildWslArgs.
export const managedRuntime = () => describeRuntime(process.env.PEBBLE_WORKBENCH_DISTRO || 'Pebble-Dev', 'pebble', '/home/pebble', true);

/** The runtime without a saved choice: Pebble-Dev on Windows, elsewhere the computer itself. */
export const defaultRuntime = (platform: NodeJS.Platform = process.platform): RuntimeTarget => platform === 'win32' ? managedRuntime() : nativeRuntime();

/**
 * The runtime in use. On Windows it is Pebble-Dev unless the host calls applyRuntime: only the IDE backend does,
 * with the saved choice, so tests and scripts never follow a user's selection.
 */
const selected: RuntimeTarget = defaultRuntime();
const scoped = new AsyncLocalStorage<RuntimeTarget>();
export const RUNTIME: RuntimeTarget = new Proxy(selected, {
    // Inside runWithRuntime every read, in that call and in what it starts, sees the candidate; writes (applyRuntime) change the selection.
    get: (target, property) => Reflect.get(scoped.getStore() ?? target, property),
});

/** The object behind RUNTIME: the candidate inside runWithRuntime, else the selection. */
export const currentRuntime = (): RuntimeTarget => scoped.getStore() ?? selected;

/** Runs `body` with `target` as the runtime in use for it alone: the selection and other callers are unchanged. */
export function runWithRuntime<T>(target: RuntimeTarget, body: () => Promise<T>): Promise<T> {
    return scoped.run(target, body);
}

export function applyRuntime(saved: SavedRuntimeChoice): void {
    const c = saved.choice;
    Object.assign(RUNTIME, c?.mode === 'custom' ? describeRuntime(c.distribution, c.user, c.home, false) : c ? managedRuntime() : defaultRuntime(), { configError: saved.error });
}

/** The variables that describe the runtime to AI agents; the bundled runtime skill reads them. */
export const AGENT_RUNTIME_VARIABLES = ['PEBBLE_WORKBENCH', 'PEBBLE_WORKBENCH_RUNTIME', 'PEBBLE_WSL_DISTRO', 'PEBBLE_WSL_USER', 'PEBBLE_WSL_PEBBLE_TOOL', 'PEBBLE_WSL_PYTHON'] as const;

/**
 * Describes the runtime in `env`, which the IDE backend's child processes inherit: AI providers,
 * their tools and integrated terminals. It holds names and paths only, no secrets, and changes no
 * Windows or WSL setting. With an unusable saved choice only the marker is set, so that an agent does
 * not fall back to another distribution. A native runtime is only named: the tools are where every user has them.
 */
export function exportAgentRuntime(env: NodeJS.ProcessEnv = process.env, runtime: typeof RUNTIME = RUNTIME): void {
    for (const name of AGENT_RUNTIME_VARIABLES) { delete env[name]; }
    env.PEBBLE_WORKBENCH = '1';
    if (runtime.configError) { return; }
    env.PEBBLE_WORKBENCH_RUNTIME = runtime.kind;
    if (runtime.kind === 'native') { return; }
    env.PEBBLE_WSL_DISTRO = runtime.distribution;
    env.PEBBLE_WSL_USER = runtime.user;
    env.PEBBLE_WSL_PEBBLE_TOOL = runtime.pebbleTool;
    env.PEBBLE_WSL_PYTHON = runtime.pebbleToolPython;
}

export interface WslCommand {
    distribution: string;
    user: string;
    /** Absolute Linux path; run directly with --exec (no shell, no profile files). */
    executable: string;
    args: readonly string[];
    /** Working directory passed to --cd: an absolute Windows path or an absolute Linux path. */
    cwd?: string;
    /** Set for the command through /usr/bin/env; the rest of the environment is what WSL gives. */
    env?: Readonly<Record<string, string>>;
}

export interface WslRunOptions {
    timeoutMs?: number;
    signal?: AbortSignal;
    /** Per-stream cap on the collected result, in characters of decoded text (not bytes); streamed output is not capped. */
    maxOutputBytes?: number;
    /** Receives decoded output as it arrives. */
    onOutput?: (text: string, stream: 'stdout' | 'stderr') => void;
}

export interface WslResult {
    commandLine: string[];
    exitCode: number | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    cancelled: boolean;
    truncated: boolean;
    durationMs: number;
}

/** A running child owned by the caller: wsl.exe, or a native command. */
export interface WslProcess {
    readonly result: Promise<WslResult>;
    /**
     * Terminates this child only. For wsl.exe, WSL then ends the Linux process it started; a native command ends
     * with the processes of its own group. Neither reaches what the command put in a session of its own (pebble-tool's emulators).
     */
    kill(): void;
}

const WINDOWS_ABS_RE = /^[A-Za-z]:\\/;

/** Builds the wsl.exe argument array for the verified invocation contract. Throws on unsafe input. */
export function buildWslArgs(cmd: WslCommand): string[] {
    if (!DISTRO_RE.test(cmd.distribution)) {
        throw new Error(`Invalid WSL distribution name: ${JSON.stringify(cmd.distribution)}`);
    }
    if (!USER_RE.test(cmd.user)) {
        throw new Error(`Invalid Linux user name: ${JSON.stringify(cmd.user)}`);
    }
    if (!cmd.executable.startsWith('/') || /[\0\r\n"]/.test(cmd.executable)) {
        throw new Error(`Executable must be an absolute Linux path: ${JSON.stringify(cmd.executable)}`);
    }
    for (const arg of cmd.args) {
        // Embedded double quotes are refused until wsl.exe's quoting is verified (runtime/README.md).
        if (/[\0"]/.test(arg)) {
            throw new Error(`Unsupported character in argument: ${JSON.stringify(arg)}`);
        }
    }
    const env = Object.entries(cmd.env ?? {});
    for (const [name, value] of env) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || /[\0\r\n"]/.test(value)) { throw new Error(`Unsupported environment variable: ${JSON.stringify(name)}`); }
    }
    // env reads a word with "=" as an assignment, so such an executable would be taken for one.
    if (env.length > 0 && cmd.executable.includes('=')) { throw new Error(`Executable cannot contain "=": ${JSON.stringify(cmd.executable)}`); }
    const cd: string[] = [];
    if (cmd.cwd !== undefined) {
        if (!(WINDOWS_ABS_RE.test(cmd.cwd) || cmd.cwd.startsWith('/')) || /[\0\r\n"]/.test(cmd.cwd)) {
            throw new Error(`Working directory must be an absolute path: ${JSON.stringify(cmd.cwd)}`);
        }
        cd.push('--cd', cmd.cwd);
    }
    const exec = env.length > 0 ? ['/usr/bin/env', ...env.map(([name, value]) => `${name}=${value}`), cmd.executable] : [cmd.executable];
    return ['--distribution', cmd.distribution, '--user', cmd.user, ...cd, '--exec', ...exec, ...cmd.args];
}

/** Absolute path to wsl.exe, so PATH lookup cannot pick another program. */
export function wslExePath(): string {
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
    return path.win32.join(systemRoot, 'System32', 'wsl.exe');
}

/** Starts wsl.exe with an argument array and no shell. Never throws for a non-zero exit. */
export function startWslProcess(cmd: WslCommand, options: WslRunOptions = {}): WslProcess {
    return startProcess(wslExePath(), buildWslArgs(cmd), options);
}

/** Runs one command in a WSL distribution and waits for it. */
export function runWslCommand(cmd: WslCommand, options: WslRunOptions = {}): Promise<WslResult> {
    return startWslProcess(cmd, options).result;
}

/** Of the IDE's own environment a native command sees only these: language, display, sound and proxy, about what a WSL command gets from WSL. */
const INHERITED_RE = /^(USER|LOGNAME|SHELL|TERM|LANG|LANGUAGE|LC_\w+|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_\w+|DBUS_SESSION_BUS_ADDRESS|PULSE_\w+|(https?|all|no)_proxy|SSL_CERT_(FILE|DIR))$/i;

/** The whole environment of a native command: the known HOME and PATH win over what is inherited. */
export const nativeEnv = (target: EnvTarget, inherited: NodeJS.ProcessEnv = process.env): Record<string, string> => ({
    ...Object.fromEntries(Object.entries(inherited).filter((e): e is [string, string] => INHERITED_RE.test(e[0]) && e[1] !== undefined)),
    ...runtimeEnv(target),
});

/** Starts a program of this computer for a native runtime, without a shell. Never throws for a non-zero exit. */
export function startNativeProcess(target: RuntimeTarget, executable: string, args: readonly string[], cwd?: string, options?: WslRunOptions): WslProcess {
    if (!path.isAbsolute(executable)) { throw new Error(`Executable must be an absolute path: ${JSON.stringify(executable)}`); }
    if (cwd !== undefined && !path.isAbsolute(cwd)) { throw new Error(`Working directory must be an absolute path: ${JSON.stringify(cwd)}`); }
    return startProcess(executable, [...args], options, { cwd: cwd ?? target.home, env: nativeEnv(target) });
}

/** Time for a native command to end after SIGTERM; then its group gets SIGKILL. */
const KILL_AFTER_MS = 5000;
/** How often a cancelled group is asked whether it has ended; short, so that its number is not another program's by then. */
const GROUP_POLL_MS = 100;

/** Spawns an executable without a shell: wsl.exe and other Windows programs, or with `native` a command of a native runtime. */
export function startProcess(executable: string, args: string[], options: WslRunOptions = {}, native?: { cwd: string; env: Record<string, string> }): WslProcess {
    const maxBytes = options.maxOutputBytes ?? 1024 * 1024;
    const started = Date.now();
    // A process group of its own (POSIX only), so that a cancel also reaches the compilers that a build started.
    const group = !!native && process.platform !== 'win32';
    const child = spawn(executable, args, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd: native?.cwd,
        detached: group,
        // WSL_UTF8 makes wsl.exe's own messages UTF-8 instead of UTF-16.
        env: native?.env ?? { ...process.env, WSL_UTF8: '1' },
    });
    const collected = { stdout: '', stderr: '' };
    let truncated = false;
    let timedOut = false;
    let cancelled = false;
    for (const stream of ['stdout', 'stderr'] as const) {
        const decoder = new StringDecoder('utf8');
        child[stream].on('data', (data: Buffer) => {
            const text = decoder.write(data);
            if (!text) { return; }
            options.onOutput?.(text, stream);
            const room = maxBytes - collected[stream].length;
            if (room < text.length) { truncated = true; }
            if (room > 0) { collected[stream] += text.slice(0, room); }
        });
    }
    /** Settles once a cancelled group is empty; undefined while nothing was cancelled. */
    let groupEnded: Promise<void> | undefined;
    // 0 only asks whether a process of the group is left. No other program gets the number while one is.
    const signalGroup = (signal: NodeJS.Signals | 0): boolean => {
        try { return process.kill(-child.pid!, signal); } catch { return false; }
    };
    const kill = () => {
        if (!group) { if (child.exitCode === null && !child.killed) { child.kill(); } return; }
        if (groupEnded || !child.pid || child.exitCode !== null || child.signalCode !== null) { return; }
        signalGroup('SIGTERM');
        // The group is watched from here on, not the child: a compiler that ignores SIGTERM can outlive the command that started it.
        groupEnded = new Promise(resolve => {
            const since = Date.now();
            let killed = false;
            const poll = setInterval(() => {
                const left = signalGroup(0), waited = Date.now() - since;
                if (left && !killed && waited >= KILL_AFTER_MS) { killed = true; signalGroup('SIGKILL'); }
                // An ended process that nobody collects still counts as one, so there is a limit.
                if (!left || waited >= KILL_AFTER_MS + 2000) { clearInterval(poll); resolve(); }
            }, GROUP_POLL_MS);
        });
    };
    const timer = options.timeoutMs ? setTimeout(() => { timedOut = true; kill(); }, options.timeoutMs) : undefined;
    const onAbort = () => { cancelled = true; kill(); };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) { onAbort(); }

    const result = new Promise<WslResult>((resolve, reject) => {
        const finish = () => {
            if (timer) { clearTimeout(timer); }
            options.signal?.removeEventListener('abort', onAbort);
        };
        child.on('error', e => { finish(); reject(e); });
        child.on('close', async code => {
            // A cancelled command has ended when all of it has.
            await groupEnded;
            finish();
            resolve({
                commandLine: [executable, ...args],
                exitCode: code,
                stdout: collected.stdout,
                stderr: collected.stderr,
                timedOut,
                cancelled,
                truncated,
                durationMs: Date.now() - started,
            });
        });
    });
    return { result, kill: () => { cancelled = true; kill(); } };
}

/** Runs a tool in the runtime in use, as its user (`pebble` in Pebble-Dev). */
export function startPebbleUserProcess(executable: string, args: readonly string[], cwd?: string, options?: WslRunOptions): WslProcess {
    if (RUNTIME.configError) { throw new Error(RUNTIME.configError); }
    if (RUNTIME.kind === 'native') { return startNativeProcess(RUNTIME, executable, args, cwd, options); }
    return startWslProcess({ distribution: RUNTIME.distribution, user: RUNTIME.user, executable, args, cwd, env: runtimeEnv(RUNTIME) }, options);
}

/** `pebble --version` in the runtime in use. */
export function pebbleToolVersion(options?: WslRunOptions): Promise<WslResult> {
    return startPebbleUserProcess(RUNTIME.pebbleTool, ['--version'], undefined, { timeoutMs: 60_000, ...options }).result;
}
