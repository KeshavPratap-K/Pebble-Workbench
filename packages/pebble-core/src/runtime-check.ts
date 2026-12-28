import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXPECTED_VERSIONS, MINIMUM_PEBBLE_TOOL, PEBBLE_INSTALL_URL, managedRepairCommand, managedSetupAdvice } from './pebble.js';
import { DISTRO_RE, USER_RE, RuntimeChoice, homeProblem } from './runtime-config.js';
import { INTERNAL_DISTRO_RE, parseDistributionTable } from './runtime-discovery.js';
import { locateNativeTools } from './native-tools.js';
import { trimEndOf } from './trim-end.js';
import { RuntimeTarget, WslResult, buildWslArgs, currentRuntime, managedRuntime, runtimeEnv, startNativeProcess, startProcess, wslExePath } from './wsl.js';

/**
 * The checks of Runtime Setup, the Welcome page and the diagnostics: one validator for every way a runtime
 * comes to be. `checkRuntime` is the static part. It is strictly read-only: it looks at files, versions and
 * libraries, never runs `pebble` (it can create files), never installs or configures anything, and never
 * uses root unless it is the distribution's own default user for the one account lookup. Starting a stopped
 * distribution to look into it is the only effect. A row's `fix` is only shown. The functional part (a
 * sample build, an emulator, the app) is in runtime-functional.ts and adds its rows to the same report.
 *
 * Every row has a `status` (what was found) and independently `required` (whether a failure blocks).
 * `state` is the one-word summary that the screens draw. A required row that is not `passed` blocks `ready`.
 */
const MIN_GLIBC = '2.38';
/** Raised when a row's meaning or the checks change, so that a stored result is not trusted for a newer validator. */
export const VALIDATOR_VERSION = 1;

const official = (anchor: string): CheckLink => ({ label: 'Official instructions', url: `${PEBBLE_INSTALL_URL}#${anchor}` });
const UV_LINK: CheckLink = { label: 'Install uv', url: 'https://docs.astral.sh/uv/getting-started/installation/' };
const WSL_LINK: CheckLink = { label: 'Microsoft: install WSL', url: 'https://learn.microsoft.com/windows/wsl/install' };
const WSL_CONFIG_LINK: CheckLink = { label: 'Microsoft: WSL settings', url: 'https://learn.microsoft.com/windows/wsl/wsl-config' };
const CLANGD_LINK: CheckLink = { label: 'clangd installation', url: 'https://clangd.llvm.org/installation' };
const GIT_LINK: CheckLink = { label: 'Git for Windows', url: 'https://git-scm.com/download/win' };

/** Shared libraries of the emulator and the SDK tools, with the Ubuntu package that provides each. */
const LIBRARIES: [string, string][] = [
    ['libSDL2-2.0.so.0', 'libsdl2-2.0-0'], ['libglib-2.0.so.0', 'libglib2.0-0'], ['libpixman-1.so.0', 'libpixman-1-0'],
    ['libz.so.1', 'zlib1g'], ['libsndio.so.7', 'libsndio7.0'], ['libpng16.so.16', 'libpng16-16'], ['libfreetype.so.6', 'libfreetype6'],
];

/** What Fedora calls the packages that the fixes name as Ubuntu does. */
const FEDORA: Record<string, string> = {
    'libsdl2-2.0-0': 'SDL2', 'libglib2.0-0': 'glib2', 'libpixman-1-0': 'pixman', zlib1g: 'zlib', 'libsndio7.0': 'sndio', 'libpng16-16': 'libpng', libfreetype6: 'freetype',
    'build-essential': 'gcc make', clangd: 'clang-tools-extra', procps: 'procps-ng',
};
export type PackageManager = 'apt' | 'dnf';
/** The command that installs these packages (by their Ubuntu names); the user runs it, never the app. */
export const installPackages = (packages: readonly string[], manager: PackageManager = 'apt'): string =>
    `sudo ${manager} install ${packages.map(p => manager === 'dnf' ? FEDORA[p] ?? p : p).join(' ')}`;

/** What the screens draw: a passed row is ok (warn when it works but differs from the tested version), a non-passed one fails when required and warns when optional. */
export type CheckState = 'ok' | 'warn' | 'fail' | 'pending';

/**
 * What was found. `missing`: not there. `incompatible`: there, but not a version or kind that works.
 * `broken`: there, but it failed or did not answer. `unsupported`: a kind that is not supported at all
 * (WSL 1, another architecture). `pending`: not reached yet. `not-tested`: skipped on purpose, or blocked
 * by an earlier failure. `cancelled`: stopped by the user.
 */
export type CheckStatus = 'passed' | 'missing' | 'incompatible' | 'broken' | 'unsupported' | 'pending' | 'not-tested' | 'cancelled';
export type CheckPhase = 'host' | 'distro' | 'tools' | 'functional';
export type StaticCheckId = 'wsl' | 'distro' | 'user' | 'drives' | 'system' | 'node' | 'libraries' | 'build-tools' | 'pebble-tool' | 'sdk' | 'toolchain' | 'clangd' | 'git' | 'system-tools' | 'uv';
export type FunctionalCheckId = 'sample-build' | 'emulator-boot' | 'app-response' | 'plugin-roundtrip' | 'cleanup';
export type CheckId = StaticCheckId | FunctionalCheckId;

export interface CheckLink {
    label: string;
    url: string;
}

/** How the user can fix a failed or warning row by hand. */
export interface CheckFix {
    note?: string;
    commands: string[];
    /** Where the commands are run: in the distribution's shell, in Windows PowerShell, or for a native runtime in a terminal of this computer. */
    shell: 'wsl' | 'powershell' | 'terminal';
    links: CheckLink[];
}

export interface CheckRow {
    id: CheckId;
    label: string;
    state: CheckState;
    status: CheckStatus;
    /** A required row that is not passed blocks `ready`. Set by the check, never by the outcome. */
    required: boolean;
    phase: CheckPhase;
    /** The reason, or what was found. */
    detail: string;
    /** The version that was found. */
    version?: string;
    /** What is needed or tested, when a version is involved. */
    expected?: string;
    /** It works but is not the tested version (shown as a warning, not blocking). */
    deviation?: boolean;
    /** True when the official install instructions help. */
    instructions?: boolean;
    fix?: CheckFix;
    /** Time since the previous row finished (about the cost of this check). */
    elapsedMs?: number;
    /** A few redacted lines that show what happened (functional checks). */
    evidence?: string[];
}

export interface CheckReport {
    rows: CheckRow[];
    /** Every required row passed. A report without functional rows (`functional` false) says nothing about builds or the emulator. */
    ready: boolean;
    /** The functional checks were part of this report. Whether the IDE may build and run needs this and `ready`. */
    functional: boolean;
    validatorVersion: number;
    startedAt: string;
    elapsedMs: number;
    /** The choice that these rows are about; set only when ready. */
    choice?: RuntimeChoice;
    /** A command that the user may run: in their distribution, or for Pebble-Dev its repair in PowerShell. Shown, never run. */
    command?: string;
}

export interface CheckRequest {
    /** `native`: this computer, without a distribution. */
    mode: 'managed' | 'custom' | 'native';
    distribution?: string;
    user?: string;
}

export interface CheckHost {
    wslInstalled(): boolean;
    /** Runs wsl.exe with these arguments, without a shell. */
    wsl(args: string[], timeoutMs: number, signal?: AbortSignal): Promise<Pick<WslResult, 'exitCode' | 'stdout' | 'stderr' | 'timedOut'> & { cancelled?: boolean }>;
    /** Version of Git for Windows, or undefined when it is not found. */
    git(): Promise<string | undefined>;
    systemDrive: string;
    /** For a native runtime: finds its tools, and runs a command in it. */
    locate(): Promise<RuntimeTarget>;
    native(target: RuntimeTarget, command: string[], timeoutMs: number, signal?: AbortSignal): ReturnType<CheckHost['wsl']>;
}

/** Where Git for Windows is looked for: its usual folders, then the PATH. */
export function gitPaths(env: NodeJS.ProcessEnv = process.env): string[] {
    // Drive or UNC paths only: a root-relative folder ("\\tools") would be resolved against the current drive.
    const join = (dir: string | undefined, ...rest: string[]) => dir && /^([A-Za-z]:\\|\\\\[^\\])/.test(dir) ? [path.win32.join(dir, ...rest)] : [];
    return [
        ...[env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, 'Programs')].flatMap(dir => join(dir, 'Git', 'cmd', 'git.exe')),
        ...(env.Path ?? env.PATH ?? '').split(';').flatMap(dir => join(dir, 'git.exe')),
    ];
}

export const checkHost = (): CheckHost => ({
    wslInstalled: () => fs.existsSync(wslExePath()),
    wsl: (args, timeoutMs, signal) => startProcess(wslExePath(), args, { timeoutMs, signal }).result,
    git: async () => {
        const file = gitPaths().find(f => fs.existsSync(f));
        if (!file) { return undefined; }
        const r = await startProcess(file, ['--version'], { timeoutMs: 15_000 }).result;
        return r.exitCode === 0 ? /git version (\S+)/.exec(r.stdout)?.[1] : undefined;
    },
    systemDrive: (process.env.SystemDrive || 'C:')[0].toLowerCase(),
    locate: async () => { await locateNativeTools(); return currentRuntime(); },
    // A program that is not there cannot be started at all here; through wsl.exe it is an exit code.
    native: (target, command, timeoutMs, signal) => startNativeProcess(target, command[0], command.slice(1), '/', { timeoutMs, signal }).result
        .catch((e: Error) => ({ exitCode: 127, stdout: '', stderr: e.message, timedOut: false })),
});

export interface DistributionList {
    distributions: string[];
    error?: string;
}

/** Name and WSL version of every distribution in the output of `wsl --list --verbose` (its header is localized, and names can contain spaces). */
export function parseDistributionList(output: string): { name: string; version: number }[] {
    return parseDistributionTable(output).map(d => ({ name: d.name, version: d.version }));
}

async function allDistributions(host: CheckHost): Promise<{ list: { name: string; version: number }[]; error?: string }> {
    if (!host.wslInstalled()) { return { list: [], error: 'WSL is not installed.' }; }
    const r = await host.wsl(['--list', '--verbose'], 30_000);
    const list = parseDistributionList(r.stdout);
    // Without any distribution wsl.exe exits non-zero too.
    return r.exitCode === 0 ? { list } : { list, error: `WSL did not list distributions (exit ${r.exitCode}). Check it with "wsl --status".` };
}

/** The distributions that Runtime Setup offers: WSL 2, without those of other programs. */
export async function listDistributions(host = checkHost()): Promise<DistributionList> {
    const { list, error } = await allDistributions(host);
    return { distributions: list.filter(d => d.version === 2 && !INTERNAL_DISTRO_RE.test(d.name)).map(d => d.name), error };
}

/** Why a typed user name cannot be used, or undefined. */
export function userNameProblem(user: string): string | undefined {
    if (user === 'root') { return 'root cannot be used. Enter the user under which you installed the Pebble tool.'; }
    return USER_RE.test(user) ? undefined : 'Enter a Linux user name: lower-case letters, digits, "-" and "_", not starting with a digit.';
}

const compareVersions = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true });

/** Label, phase and whether a failure blocks, for every row. Optional rows are optional by what the IDE does without them, never by how a run went. */
export const CHECKS: Record<CheckId, { label: string; phase: CheckPhase; required: boolean }> = {
    wsl: { label: 'WSL 2', phase: 'host', required: true },
    distro: { label: 'Distribution', phase: 'distro', required: true },
    user: { label: 'Linux user', phase: 'distro', required: true },
    drives: { label: 'Windows drives', phase: 'distro', required: true },
    system: { label: 'System', phase: 'distro', required: true },
    node: { label: 'Node.js and npm', phase: 'tools', required: true },
    libraries: { label: 'Emulator libraries', phase: 'tools', required: true },
    'build-tools': { label: 'Build tools', phase: 'tools', required: false },
    'pebble-tool': { label: 'pebble-tool', phase: 'tools', required: true },
    sdk: { label: 'Pebble SDK', phase: 'tools', required: true },
    toolchain: { label: 'SDK toolchain', phase: 'tools', required: true },
    'system-tools': { label: 'System tools', phase: 'tools', required: true },
    uv: { label: 'uv (optional)', phase: 'tools', required: false },
    clangd: { label: 'clangd (optional)', phase: 'tools', required: false },
    git: { label: 'Git for Windows (optional)', phase: 'host', required: false },
    'sample-build': { label: 'Sample build', phase: 'functional', required: true },
    'emulator-boot': { label: 'Emulator boots', phase: 'functional', required: true },
    'app-response': { label: 'App responds', phase: 'functional', required: true },
    'plugin-roundtrip': { label: 'Plugin round trip (optional)', phase: 'functional', required: false },
    cleanup: { label: 'Validation cleanup', phase: 'functional', required: true },
};
/** A distribution has these from its setup or its instructions; on a native runtime they have rows of their own. */
const NATIVE_ONLY: readonly CheckId[] = ['system-tools', 'uv'];
const WSL_ONLY: readonly CheckId[] = ['wsl', 'distro', 'user', 'drives'];
const staticIds = (without: readonly CheckId[]) => (Object.keys(CHECKS) as CheckId[]).filter(id => CHECKS[id].phase !== 'functional' && !without.includes(id)) as StaticCheckId[];
export const STATIC_IDS = staticIds(NATIVE_ONLY);
export const NATIVE_IDS = staticIds(WSL_ONLY);
export const FUNCTIONAL_IDS = (Object.keys(CHECKS) as CheckId[]).filter(id => CHECKS[id].phase === 'functional') as FunctionalCheckId[];

export function rowState(status: CheckStatus, required: boolean, deviation = false): CheckState {
    if (status === 'passed') { return deviation ? 'warn' : 'ok'; }
    if (status === 'pending' || status === 'not-tested' || status === 'cancelled') { return 'pending'; }
    return required ? 'fail' : 'warn';
}

export interface RowExtra { version?: string; expected?: string; deviation?: boolean; evidence?: string[]; elapsedMs?: number }

export function makeRow(id: CheckId, status: CheckStatus, detail: string, instructions?: boolean, fix?: CheckFix, extra: RowExtra = {}): CheckRow {
    const { label, phase, required } = CHECKS[id];
    return { id, label, phase, required, status, state: rowState(status, required, extra.deviation), detail, instructions, fix, ...extra };
}

/** Every required row passed. */
export const rowsReady = (rows: readonly CheckRow[]) => rows.every(r => !r.required || r.status === 'passed');

/** Rows about the inside of a distribution. In Pebble-Dev (no sudo) its own script fixes them. */
const INSIDE: readonly CheckId[] = ['user', 'drives', 'system', 'node', 'libraries', 'build-tools', 'pebble-tool', 'sdk', 'toolchain', 'clangd'];

function managedRepair(row: CheckRow): CheckFix {
    const note = 'Repair Pebble-Dev in Windows PowerShell. It needs the internet and restarts Pebble-Dev, so stop the emulator first.'
        + (row.id === 'toolchain' ? ` If this stays, run "pebble sdk uninstall ${EXPECTED_VERSIONS.sdk}" in a Pebble-Dev terminal, then repair again.` : '');
    return { note, commands: [managedRepairCommand()], shell: 'powershell', links: [] };
}

/** A command that did not answer in time, or was cancelled, ends the checks that follow it. */
class CheckAbort extends Error {
    constructor(readonly reason: 'timeout' | 'cancelled') { super(reason); }
}

export interface CheckOptions { signal?: AbortSignal }

/** Finishes a report from its rows, in the order of CHECKS. */
export function makeReport(rows: Map<CheckId, CheckRow>, startedAt: number, extra: Partial<CheckReport> = {}): CheckReport {
    const result = (Object.keys(CHECKS) as CheckId[]).flatMap(id => rows.get(id) ?? []);
    return { rows: result, ready: rowsReady(result), functional: false, validatorVersion: VALIDATOR_VERSION, startedAt: new Date(startedAt).toISOString(), elapsedMs: Date.now() - startedAt, ...extra };
}

/** Starts a command inside the runtime. */
type Start = (command: string[]) => Promise<Awaited<ReturnType<CheckHost['wsl']>>>;

/** Runs every check that its predecessors allow; the others stay pending. */
export async function checkRuntime(request: CheckRequest, host = checkHost(), options: CheckOptions = {}): Promise<CheckReport> {
    const { signal } = options;
    const started = Date.now();
    const managed = request.mode === 'managed' ? managedRuntime() : undefined;
    const native = request.mode === 'native' ? await host.locate() : undefined;
    const distribution = managed?.distribution ?? request.distribution ?? '';
    const user = managed?.user ?? request.user ?? '';
    const rows = new Map<CheckId, CheckRow>((native ? NATIVE_IDS : STATIC_IDS).map(id => [id, makeRow(id, 'pending', 'not checked yet')]));
    let lap = Date.now();
    const set = (id: CheckId, status: CheckStatus, detail: string, instructions?: boolean, fix?: CheckFix, extra: RowExtra = {}) => {
        const now = Date.now();
        const row = makeRow(id, status, detail, instructions, fix, { elapsedMs: now - lap, ...extra });
        rows.set(id, native && id === 'git' ? { ...row, label: 'Git (optional)' } : row);
        lap = now;
    };
    /** In the runtime's own shell. */
    const inWsl = (commands: string[], links: CheckLink[], note?: string): CheckFix => ({ note, commands, shell: native ? 'terminal' : 'wsl', links });
    let manager: PackageManager | undefined = 'apt';
    /** The command for system packages; on a system without apt and dnf only their names. */
    const packages = (names: string[], links: CheckLink[], note?: string): CheckFix => manager ? inWsl([installPackages(names, manager)], links, note)
        : inWsl([], links, [`Install with the package manager of your system: ${names.join(', ')} (Ubuntu names).`, note].filter(Boolean).join(' '));
    const systemPage = () => official(manager === 'dnf' ? 'fedora' : 'ubuntu');
    const inWindows = (commands: string[], links: CheckLink[], note?: string): CheckFix => ({ note, commands, shell: 'powershell', links });
    const advice = (note: string, ...links: CheckLink[]) => inWindows([], links, note);
    const named = (command: (name: string) => string) => DISTRO_RE.test(distribution) ? [command(distribution)] : [];
    const installManaged = () => {
        const { note, command } = managedSetupAdvice();
        return inWindows(command ? [command] : [], [], note);
    };
    let command: string | undefined;
    let home = '';
    /** The row whose command is running, for a timeout or a cancel. */
    let current: CheckId = 'wsl';
    const done = (): CheckReport => {
        if (managed) {
            for (const row of rows.values()) {
                if (INSIDE.includes(row.id) && (row.status !== 'passed' || row.deviation) && row.status !== 'pending' && row.status !== 'cancelled') { row.fix = managedRepair(row); }
            }
            command = [...rows.values()].some(r => INSIDE.includes(r.id) && r.required && r.status !== 'passed' && r.status !== 'pending' && r.status !== 'cancelled') ? managedRepairCommand() : undefined;
        }
        const report = makeReport(rows, started);
        if (native) { return { ...report, command }; }
        const choice: RuntimeChoice = managed ? { mode: 'managed' } : { mode: 'custom', distribution, user, home };
        return { ...report, choice: report.ready ? choice : undefined, command };
    };

    // Every command goes through here, so a timeout or a cancel stops the checks at the row it hit.
    const call = async (args: string[], timeoutMs: number, start: CheckHost['wsl'] = host.wsl) => {
        if (signal?.aborted) { throw new CheckAbort('cancelled'); }
        const r = await start(args, timeoutMs, signal);
        if (r.cancelled || signal?.aborted) { throw new CheckAbort('cancelled'); }
        if (r.timedOut) { throw new CheckAbort('timeout'); }
        return r;
    };

    /** The distribution: whether it is there and can be used, and how its commands are started; undefined when a row says why not. */
    const distributionChecks = async (): Promise<Start | undefined> => {
        // Windows only, so it is checked whatever happens to the distribution.
        current = 'git';
        const listed = allDistributions({ ...host, wsl: (args, timeoutMs) => call(args, timeoutMs) });
        listed.catch(() => undefined);
        const git = await host.git().catch(() => undefined);
        if (git) { set('git', 'passed', `git ${git}`, undefined, undefined, { version: git }); } else {
            set('git', 'missing', 'not found: Source Control needs it', false, advice('Install it, then restart the IDE. If it is in an unusual folder, set "git.path" in the settings.', GIT_LINK));
        }

        current = 'wsl';
        const { list, error } = await listed;
        if (error && list.length === 0) {
            const installed = host.wslInstalled();
            const setup = managedSetupAdvice();
            set('wsl', installed ? 'broken' : 'missing', error, !installed, installed
                ? inWindows(['wsl --status', ...(managed && setup.command ? [setup.command] : [])], [WSL_LINK],
                    `Check WSL in Windows PowerShell. WSL also answers with an error while no distribution is installed.${managed ? setup.command ? ' The second command provisions Pebble-Dev from the repository.' : ` If Pebble-Dev is not installed: ${setup.note}` : ''}`)
                : inWindows([managed ? 'wsl --install --no-distribution' : 'wsl --install'], [WSL_LINK], 'Run in an administrator PowerShell, then restart Windows.'));
            return;
        }
        set('wsl', 'passed', 'available');

        current = 'distro';
        const found = list.find(d => d.name === distribution);
        if (!found) {
            set('distro', 'missing', distribution ? `${distribution} is not installed` : 'no distribution selected', false,
                managed ? installManaged() : advice('Choose another distribution with Change environment, or install one.', WSL_LINK));
            return;
        }
        if (found.version !== 2) {
            set('distro', 'unsupported', `${distribution} is a WSL ${found.version} distribution; WSL 2 is needed`, false,
                inWindows(named(name => `wsl --set-version ${name} 2`), [WSL_LINK], 'To convert it, run in Windows PowerShell. This changes the distribution.'));
            return;
        }

        current = 'user';
        const problem = managed ? undefined : userNameProblem(user);
        const otherUser = () => advice('Choose another user with Change environment.');
        if (problem) {
            set('user', 'incompatible', problem, false, otherUser());
            return;
        }
        // The account is looked up as the distribution's default user: wsl.exe cannot start as a user that does not exist.
        current = 'distro';
        let account;
        try {
            account = await call(['--distribution', distribution, '--exec', '/usr/bin/getent', 'passwd', user], 90_000);
        } catch (e) {
            if (e instanceof CheckAbort && e.reason === 'timeout') {
                set('distro', 'broken', `${distribution} did not answer in time`, false, inWindows(named(name => `wsl --distribution ${name}`), [], 'Start it in Windows PowerShell to see what WSL reports.'));
                return;
            }
            throw e;
        }
        if (account.exitCode !== 0 && account.exitCode !== 2) {
            set('distro', 'broken', `${distribution} could not be started (exit ${account.exitCode})`, false,
                inWindows(named(name => `wsl --distribution ${name}`), [], 'Start it in Windows PowerShell to see what WSL reports.'));
            return;
        }
        const fields = account.exitCode === 0 ? account.stdout.split('\n')[0].trim().split(':') : [];
        set('distro', 'passed', `${distribution}, WSL 2`);
        current = 'user';
        if (fields.length < 7 || fields[0] !== user) {
            set('user', 'missing', `${user} does not exist in ${distribution}`, false, otherUser());
            return;
        }
        if (fields[2] === '0') {
            set('user', 'unsupported', `${user} has the rights of root and cannot be used`, false, otherUser());
            return;
        }
        const badHome = homeProblem(fields[5]);
        if (badHome) {
            set('user', 'unsupported', `${user}'s home folder "${fields[5]}" cannot be used: ${badHome}`, false, otherUser());
            return;
        }
        home = trimEndOf(fields[5], '/');
        set('user', 'passed', `${user}, home ${home}`);

        // Every command from here on gets a known HOME and PATH, as the IDE's own commands do.
        const env = runtimeEnv({ home, extraEnv: {} });
        const start: Start = command => call(buildWslArgs({ distribution, user, executable: command[0], args: command.slice(1), env }), 60_000);
        const passes = async (...test: string[]) => (await start(['/usr/bin/test', ...test])).exitCode === 0;
        current = 'distro';
        if (managed) {
            if (!await passes('-f', managed.ownerMarker)) {
                const { guide } = managedSetupAdvice();
                set('distro', 'incompatible', `${distribution} was not created by Pebble Workbench and is not used`, false,
                    advice(`If this distribution is yours, rename or remove it yourself, then install Pebble-Dev with Pebble > Runtime Setup....${guide ? ` Details: ${guide}` : ''}`));
                return;
            }
        } else {
            const arch = (await start(['/usr/bin/uname', '-m'])).stdout.trim().split('\n')[0].trim();
            if (arch !== 'x86_64') {
                set('distro', 'unsupported', `${distribution} is ${arch || 'of an unknown architecture'}; x86_64 is needed`, false, advice('Choose another distribution with Change environment.'), { version: arch || undefined, expected: 'x86_64' });
                return;
            }
        }
        return start;
    };

    const body = async (): Promise<void> => {
        const start: Start | undefined = native ? command => call(command, 60_000, (args, ms, stop) => host.native(native, args, ms, stop)) : await distributionChecks();
        if (!start) { return; }
        const started = new Map<string, ReturnType<Start>>();
        /** Starts commands whose results are needed further down, all at once: most of the time of a check is the start of wsl.exe. */
        const ahead = (...commands: string[][]) => {
            for (const command of commands) {
                const result = start(command);
                // A failure counts for the row that asks for the result.
                result.catch(() => undefined);
                started.set(command.join('\0'), result);
            }
        };
        const run = (...command: string[]) => started.get(command.join('\0')) ?? start(command);
        const first = (text: string) => text.trim().split('\n')[0].trim();
        const passes = async (...test: string[]) => (await run('/usr/bin/test', ...test)).exitCode === 0;

        const drive = `/mnt/${host.systemDrive}`;
        const sdkLink = `${native?.sdkData ?? `${home}/.local/share/pebble-sdk`}/SDKs/current`;
        const findCommands = `command -v node; command -v npm; command -v gcc; command -v make${native ? '; command -v uv; command -v git' : ''}`;
        const { pebbleTool, pebbleToolPython } = native ?? { pebbleTool: `${home}/.local/bin/pebble`, pebbleToolPython: `${home}/.local/share/uv/tools/pebble-tool/bin/python` };
        const toolVersion = [pebbleToolPython, '-I', '-B', '-c', 'import importlib.metadata as m;print(m.version(\'pebble-tool\'))'];
        ahead(...native ? [] : [['/usr/bin/test', '-d', `${drive}/Windows`]], ['/usr/bin/getconf', 'GNU_LIBC_VERSION'], ['/bin/sh', '-c', findCommands],
            ['/usr/bin/test', '-d', `${sdkLink}/sdk-core`], ['/usr/bin/readlink', '-f', sdkLink], ['/sbin/ldconfig', '-p'],
            ['/usr/bin/test', '-x', pebbleTool], ['/usr/bin/test', '-x', pebbleToolPython], toolVersion, ['/usr/bin/test', '-x', '/usr/bin/clangd']);

        if (native) {
            for (const name of ['apt', 'dnf', undefined] as const) { manager = name; if (!name || await passes('-x', `/usr/bin/${name}`)) { break; } }
        } else {
            current = 'drives';
            if (await passes('-d', `${drive}/Windows`)) { set('drives', 'passed', `${drive} is mounted`); } else {
                set('drives', 'missing', `${drive} is not mounted; builds read your projects there`, false,
                    inWsl([], [WSL_CONFIG_LINK], 'Turn automatic mounting on in /etc/wsl.conf of the distribution, then restart the distribution.'));
            }
        }

        current = 'system';
        const glibc = /glibc (\d+\.\d+)/.exec((await run('/usr/bin/getconf', 'GNU_LIBC_VERSION')).stdout)?.[1];
        const system = { version: glibc, expected: `glibc ${MIN_GLIBC} or newer` };
        const arch = native ? first((await run('/usr/bin/uname', '-m')).stdout) : 'x86_64';
        if (arch !== 'x86_64' && arch !== 'aarch64') {
            set('system', 'unsupported', `this computer is ${arch || 'of an unknown architecture'}; x86_64 is needed`, true, inWsl([], [official('installation-problems')]), { version: arch || undefined, expected: 'x86_64' });
        } else if (glibc && compareVersions(glibc, MIN_GLIBC) >= 0 && arch === 'aarch64') {
            set('system', 'passed', `glibc ${glibc}, ${arch}; tested on x86_64 only`, undefined, undefined, { ...system, deviation: true });
        } else if (glibc && compareVersions(glibc, MIN_GLIBC) >= 0) { set('system', 'passed', `glibc ${glibc}`, undefined, undefined, system); } else {
            set('system', glibc ? 'incompatible' : 'broken', `glibc ${glibc ?? 'not found'}; ${MIN_GLIBC} or newer is needed (Ubuntu 24.04${native ? ', Fedora 39' : ''} or newer)`, true,
                inWsl([], [official('installation-problems')], native ? 'The Pebble tools need a newer release of your system.' : 'Use a distribution with Ubuntu 24.04 or newer, then choose it with Change environment.'), system);
        }

        // Fixed script, no profile files: the PATH is the one that builds get, so a Node that only a login shell finds is missing.
        current = 'node';
        const commands = (await run('/bin/sh', '-c', findCommands)).stdout
            .split('\n').map(l => l.trim()).filter(l => l.startsWith('/') && (native || !l.startsWith('/mnt/')));
        const tool = (name: string) => commands.find(c => c.endsWith(`/${name}`));
        const node = tool('node'), missingCommands = ['node', 'npm'].filter(n => !tool(n));
        if (missingCommands.length === 0) {
            const version = first((await run(node!, '--version')).stdout).replace(/^v/, '');
            set('node', 'passed', `node ${version}, npm found`, undefined, undefined, { version });
        } else {
            set('node', 'missing', `not found for the IDE: ${missingCommands.join(', ')}`, true,
                packages(['nodejs', 'npm'], [systemPage()], native ? 'A Node.js from nvm or another version manager works too, when a new terminal finds it.' : 'A Node.js that only a login shell finds, such as one from nvm, does not count.'));
        }
        current = 'build-tools';
        const missingBuild = ['gcc', 'make'].filter(n => !tool(n));
        if (missingBuild.length === 0) { set('build-tools', 'passed', 'gcc and make found'); } else {
            set('build-tools', 'missing', `not found: ${missingBuild.join(', ')} (build-essential)`, true, packages(['build-essential'], [official('installation-problems')]));
        }

        const sdkDir = (await passes('-d', `${sdkLink}/sdk-core`)) ? first((await run('/usr/bin/readlink', '-f', sdkLink)).stdout) : '';

        if (sdkDir) {
            const qemuFile = `${sdkDir}/toolchain/bin/qemu-pebble`;
            ahead(['/usr/bin/test', '-x', qemuFile], ['/usr/bin/ldd', qemuFile], ['/bin/cat', `${sdkDir}/sdk-core/manifest.json`], ['/usr/bin/test', '-x', `${sdkDir}/toolchain/arm-none-eabi/bin/arm-none-eabi-gcc`]);
        }

        current = 'libraries';
        const cache = await run('/sbin/ldconfig', '-p');
        const missing = new Set(cache.exitCode === 0 ? LIBRARIES.filter(([name]) => !cache.stdout.includes(`${name} `)).map(([name]) => name) : []);
        const qemu = sdkDir ? `${sdkDir}/toolchain/bin/qemu-pebble` : '';
        if (qemu && await passes('-x', qemu)) {
            for (const m of (await run('/usr/bin/ldd', qemu)).stdout.matchAll(/^\s*(\S+) => not found/gm)) { missing.add(m[1]); }
        }
        if (cache.exitCode !== 0) { set('libraries', 'broken', `the library list could not be read (exit ${cache.exitCode})`, true, inWsl([], [systemPage()])); } else if (missing.size === 0) {
            set('libraries', 'passed', 'all found');
        } else {
            const needed = [...missing].map(name => LIBRARIES.find(l => l[0] === name)?.[1]);
            const known = needed.filter(Boolean);
            const fix = known.length > 0 ? packages(known as string[], [systemPage()]) : inWsl([], [systemPage()]);
            command = fix.commands[0];
            set('libraries', 'missing', `missing: ${[...missing].map((name, i) => needed[i] ?? name).join(', ')}`, true, fix);
        }

        if (native) {
            current = 'system-tools';
            const absent: string[] = [];
            for (const [file, name] of [['/usr/bin/python3', 'python3'], ['/usr/bin/pgrep', 'procps']]) { if (!await passes('-x', file)) { absent.push(name); } }
            if (absent.length === 0) { set('system-tools', 'passed', 'python3 and pgrep found'); } else {
                set('system-tools', 'missing', `missing: ${absent.join(', ')}`, false, packages(absent, []));
            }
            current = 'uv';
            const uv = tool('uv');
            if (uv) { set('uv', 'passed', `found at ${uv}`); } else {
                set('uv', 'missing', 'not found: it installs pebble-tool, and pebble-tool installs SDKs with it', false, inWsl([], [UV_LINK], 'Runtime Setup can install it for your account.'));
            }
        }

        current = 'pebble-tool';
        let version = '';
        const toolThere = await passes('-x', pebbleTool);
        if (toolThere && await passes('-x', pebbleToolPython)) {
            version = first((await run(...toolVersion)).stdout);
        }
        const toolLinks = [official('download-the-pebble-cli'), UV_LINK];
        const upgradeTool = () => inWsl(['uv tool upgrade pebble-tool'], toolLinks);
        const toolExpected = `${EXPECTED_VERSIONS.pebbleTool} (tested)`;
        if (native && !version && toolThere) {
            set('pebble-tool', 'broken', `found at ${pebbleTool}, but its version could not be read`, true, inWsl([], toolLinks, 'Install it again the way you installed it.'), { expected: toolExpected });
        } else if (!version) {
            set('pebble-tool', 'missing', native ? 'not found' : 'not found at ~/.local/bin/pebble', true,
                inWsl(['uv tool install pebble-tool'], toolLinks, native ? 'Runtime Setup installs it. The tool needs Python 3.10 to 3.13; uv gets one when there is none.' : 'Needs uv. The tool needs Python 3.10 to 3.13.'), { expected: toolExpected });
        } else if (version === EXPECTED_VERSIONS.pebbleTool) {
            set('pebble-tool', 'passed', `${version} (tested version)`, undefined, undefined, { version, expected: toolExpected });
        } else if (compareVersions(version, EXPECTED_VERSIONS.pebbleTool) > 0) {
            // Newer than the tested version: it can be used, so it is neither a warning nor a reason to repair.
            set('pebble-tool', 'passed', `${version}; newer than the tested ${EXPECTED_VERSIONS.pebbleTool}`, undefined, undefined, { version, expected: toolExpected });
        } else if (compareVersions(version, MINIMUM_PEBBLE_TOOL) >= 0) {
            set('pebble-tool', 'passed', `${version}; tested with ${EXPECTED_VERSIONS.pebbleTool}`, undefined, undefined, { version, expected: toolExpected });
        } else {
            set('pebble-tool', 'passed', `${version}; tested with ${EXPECTED_VERSIONS.pebbleTool}`, true, upgradeTool(), { version, expected: toolExpected, deviation: true });
        }

        current = 'sdk';
        const sdkLinks = [official('next-steps')];
        const installSdk = () => inWsl([`pebble sdk install ${EXPECTED_VERSIONS.sdk}`], sdkLinks,
            `The official page installs the newest SDK ("pebble sdk install latest"); Pebble Workbench was tested with ${EXPECTED_VERSIONS.sdk}.`);
        const sdkExpected = `${EXPECTED_VERSIONS.sdk} (tested)`;
        if (!sdkDir) {
            set('sdk', 'missing', 'no active SDK (see "pebble sdk install")', true, installSdk(), { expected: sdkExpected });
            set('toolchain', 'pending', 'needs an active SDK');
        } else {
            let manifest: { version?: string; requirements?: string[] } = {};
            try { manifest = JSON.parse((await run('/bin/cat', `${sdkDir}/sdk-core/manifest.json`)).stdout); } catch (e) { if (e instanceof CheckAbort) { throw e; } /* reported below */ }
            const needed = manifest.requirements?.map(r => /^pebble-tool>=([\d.]+)$/.exec(r)?.[1]).find(Boolean);
            if (!manifest.version) {
                set('sdk', 'broken', 'the active SDK cannot be read', true, installSdk(), { expected: sdkExpected });
            } else if (manifest.version === EXPECTED_VERSIONS.sdk) {
                set('sdk', 'passed', `${manifest.version} (tested version)`, undefined, undefined, { version: manifest.version, expected: sdkExpected });
            } else if (compareVersions(manifest.version, EXPECTED_VERSIONS.sdk) > 0) {
                set('sdk', 'passed', `${manifest.version} active; newer than the tested ${EXPECTED_VERSIONS.sdk}`, undefined, undefined, { version: manifest.version, expected: sdkExpected });
            } else {
                set('sdk', 'passed', `${manifest.version} active; tested with ${EXPECTED_VERSIONS.sdk}`, true,
                    inWsl([`pebble sdk install ${EXPECTED_VERSIONS.sdk}`, `pebble sdk activate ${EXPECTED_VERSIONS.sdk}`], sdkLinks,
                        'To use the tested SDK. If it is already installed, the second command is enough.'), { version: manifest.version, expected: sdkExpected, deviation: true });
            }
            if (version && needed && compareVersions(version, needed) < 0) {
                current = 'pebble-tool';
                set('pebble-tool', 'incompatible', `${version} is too old; SDK ${manifest.version} needs ${needed} or newer`, true, upgradeTool(), { version, expected: `${needed} or newer` });
            }

            // The compiler and the emulator that the SDK installation brings.
            current = 'toolchain';
            const parts: [string, string][] = [['ARM compiler', 'toolchain/arm-none-eabi/bin/arm-none-eabi-gcc'], ['emulator', 'toolchain/bin/qemu-pebble']];
            const absent: string[] = [];
            for (const [name, file] of parts) {
                if (!await passes('-x', `${sdkDir}/${file}`)) { absent.push(name); }
            }
            if (absent.length === 0) { set('toolchain', 'passed', 'ARM compiler and emulator found'); } else {
                const active = /^[\d.]+$/.test(manifest.version ?? '') ? manifest.version! : EXPECTED_VERSIONS.sdk;
                set('toolchain', 'missing', `not found in the active SDK: ${absent.join(', ')}`, true,
                    inWsl([`pebble sdk uninstall ${active}`, `pebble sdk install ${active}`], sdkLinks, 'Installing the SDK again restores it. The first command removes that SDK.'));
            }
        }

        current = 'clangd';
        if (await passes('-x', '/usr/bin/clangd')) { set('clangd', 'passed', 'found'); } else {
            set('clangd', 'missing', native ? 'not found: no C code completion' : 'not found: no C code completion (apt package "clangd")', false, packages(['clangd'], [CLANGD_LINK]));
        }

        if (native) {
            current = 'git';
            const git = tool('git');
            const found = git && /git version (\S+)/.exec((await run(git, '--version')).stdout)?.[1];
            if (found) { set('git', 'passed', `git ${found}`, undefined, undefined, { version: found }); } else {
                set('git', 'missing', 'not found: Source Control needs it', false, packages(['git'], []));
            }
        }
    };

    try {
        await body();
    } catch (e) {
        if (!(e instanceof CheckAbort)) { throw e; }
        if (e.reason === 'timeout') {
            set(current, 'broken', `${CHECKS[current].label} did not answer in time`, false, inWindows([], [], native ? 'The computer may be busy. Try the check again.' : 'The distribution may be busy or stuck. Try the check again.'));
        } else {
            for (const row of [...rows.values()]) { if (row.status === 'pending') { rows.set(row.id, makeRow(row.id, 'cancelled', 'cancelled')); } }
        }
    }
    return done();
}
