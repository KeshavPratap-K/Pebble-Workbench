/**
 * SDK and pebble-tool versions of the runtime in use, and the project's target platforms against them.
 * Reading only reads files. Changes are the official commands (`pebble sdk install|activate|uninstall`,
 * `uv tool install`), run only when asked, and the result is what is read back afterwards.
 */
import { PLATFORMS, OperationResult, stripAnsi, toolError } from './pebble.js';
import { compareVersions, newestStable } from './version-updates.js';
import { RUNTIME, RuntimeTarget, WslResult, WslRunOptions, startPebbleUserProcess } from './wsl.js';

export const SDK_VERSION_RE = /^\d{1,3}(\.\d{1,3}){1,2}(-[A-Za-z0-9.]{1,20})?$/;
export const TOOL_VERSION_RE = /^\d{1,3}(\.\d{1,3}){1,2}((a|b|rc|\.post|\.dev)\d{1,3})?$/;
export const TOOL_INDEX_URL = 'https://pypi.org/pypi/pebble-tool/json';

export interface InstalledSdk {
    version: string;
    /** Lowest pebble-tool its manifest asks for. */
    needsTool?: string;
    /** Missing manifest, compiler or emulator: for example an interrupted installation. */
    incomplete: boolean;
}

export interface SdkPlatform { id: string; emulator: boolean }

export interface RuntimeVersions {
    sdks: InstalledSdk[];
    activeSdk?: string;
    /** Platforms of the active SDK; undefined when they cannot be read. */
    platforms?: SdkPlatform[];
    /** The SDK's own reading of targetPlatforms entries that are not platform names. */
    matches: Record<string, string[]>;
    tool: {
        version?: string;
        manager: 'uv' | 'pipx' | 'other' | 'missing';
        /** The uv executable, when there is one. */
        uv?: string;
        /** The interpreter the tool environment is built on. */
        python?: string;
        /** Set for a native runtime: where it is, for messages; otherwise it is in a distribution. */
        where?: string;
        /** Packages installed beside pebble-tool in its environment on request. */
        extras: string[];
    };
}

/** One target of the panel. */
export interface TargetChip {
    id: string;
    /** In package.json's targetPlatforms (all of the SDK's, when there is none). */
    declared: boolean;
    /** The active SDK has it; undefined while that is not known. */
    supported?: boolean;
    /** Can be the Run target. */
    runnable: boolean;
    /** Why it cannot, or what it is. */
    note: string;
}

export interface VersionState {
    /** user@distribution that was read. */
    runtime: string;
    distribution: string;
    managed: boolean;
    versions?: RuntimeVersions;
    error?: string;
    /** Why pebble-tool cannot be changed from here. */
    toolProblem?: string;
    targets: TargetChip[];
}

export interface AvailableVersions {
    /** What `pebble sdk list` offers and is not installed. */
    sdks: string[];
    sdkError?: string;
    /** pebble-tool releases on PyPI, newest first, without yanked ones. */
    tools: string[];
    toolError?: string;
}

export interface VersionRequest {
    action: 'activate' | 'install' | 'remove' | 'tool';
    version: string;
    /** user@distribution the user confirmed it for. */
    runtime: string;
}

/** Chips for every known platform, plus whatever the SDK or the manifest name beyond them. */
export function targetChips(declared: readonly string[] | undefined, versions?: Pick<RuntimeVersions, 'platforms' | 'matches' | 'activeSdk'>): TargetChip[] {
    // pebble-tool builds every platform of the SDK for a missing or empty list.
    const targets = declared?.length ? declared : undefined;
    const sdk = versions?.platforms;
    const matches = versions?.matches ?? {};
    const capability = (t: string) => (matches[t]?.length ?? 0) > 0;
    const ids = [...new Set<string>([...PLATFORMS, ...sdk?.map(p => p.id) ?? [], ...targets?.filter(t => !capability(t)) ?? []])];
    const name = versions?.activeSdk ? `SDK ${versions.activeSdk}` : 'the active SDK';
    return ids.map(id => {
        const platform = sdk?.find(p => p.id === id);
        const supported = sdk ? !!platform : undefined;
        const isDeclared = !targets || targets.includes(id) || targets.some(t => matches[t]?.includes(id));
        const known = (PLATFORMS as readonly string[]).includes(id);
        const note = supported === false ? `${isDeclared && targets ? 'In targetPlatforms, but ' : ''}${name} has no ${id}.`
            : !isDeclared ? 'Not in targetPlatforms in package.json.'
                : !known ? 'Pebble Workbench has no emulator view for it; build it with Build.'
                    : platform && !platform.emulator ? `${name} has no emulator for ${id}.`
                        : targets ? 'In targetPlatforms.' : 'Built: package.json names no targetPlatforms.';
        return { id, declared: isDeclared, supported, runnable: isDeclared && supported !== false && known && platform?.emulator !== false, note };
    });
}

/** Reads files and imports the active SDK's own platform table (its Python code, as the runtime user); runs no pebble command and writes nothing (-B). Single quotes only (wsl.exe argument rule). */
const PROBE = `
import glob, importlib.util, json, os, re, shutil, sys
home = sys.argv[1]
given = dict(a[2:].split('=', 1) for a in sys.argv[2:] if a.startswith('--') and '=' in a)
entries = [a for a in sys.argv[2:] if '=' not in a]
legacy = os.path.join(home, '.pebble-sdk')
sdks_dir = os.path.join(given.get('sdk-data') or (legacy if os.path.exists(legacy) else os.path.join(home, '.local/share/pebble-sdk')), 'SDKs')
def manifest(root):
    try:
        with open(os.path.join(root, 'sdk-core', 'manifest.json'), encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError):
        return None
out = {'sdks': [], 'matches': {}, 'tool': {'manager': 'missing', 'extras': []}}
for name in sorted(os.listdir(sdks_dir)) if os.path.isdir(sdks_dir) else []:
    root = os.path.join(sdks_dir, name)
    if os.path.islink(root) or not os.path.isdir(root):
        continue
    m = manifest(root)
    needs = [r.split('>=')[1] for r in (m or {}).get('requirements', []) if r.startswith('pebble-tool>=')]
    whole = m is not None and all(os.access(os.path.join(root, 'toolchain', p), os.X_OK) for p in ('arm-none-eabi/bin/arm-none-eabi-gcc', 'bin/qemu-pebble'))
    out['sdks'].append({'version': name, 'needsTool': needs[0] if needs else None, 'incomplete': not whole})
current = os.path.join(sdks_dir, 'current')
if manifest(current):
    out['activeSdk'] = os.path.basename(os.path.realpath(current))
    pebble = os.path.join(current, 'sdk-core', 'pebble')
    try:
        spec = importlib.util.spec_from_file_location('pebble_sdk_platform', os.path.join(pebble, 'common', 'tools', 'pebble_sdk_platform.py'))
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        ids = [p for p in module.pebble_platforms if os.path.isdir(os.path.join(pebble, p))]
        out['platforms'] = [{'id': p, 'emulator': os.path.isdir(os.path.join(pebble, p, 'qemu'))} for p in ids]
        matches = getattr(module, 'platform_matches', None)
        if matches:
            out['matches'] = {e: [p for p in ids if matches(p, [e])] for e in entries if e not in module.pebble_platforms}
    except Exception:
        pass
tool = out['tool']
tool['uv'] = shutil.which('uv') or next((p for p in (os.path.join(home, '.local/bin/uv'), os.path.join(home, '.cargo/bin/uv'), '/usr/local/bin/uv') if os.access(p, os.X_OK)), None)
command = given.get('pebble') or os.path.join(home, '.local/bin/pebble')
if os.path.exists(command):
    real = os.path.realpath(command)
    venv = os.path.dirname(os.path.dirname(real))
    tool['manager'] = 'uv' if '/uv/tools/pebble-tool/' in real else 'pipx' if '/pipx/venvs/' in real else 'other'
    base = venv if tool['manager'] != 'other' else os.path.dirname(os.path.dirname(given['python'])) if given.get('python') else os.path.join(home, '.local')
    for info in glob.glob(os.path.join(glob.escape(base), 'lib', 'python*', 'site-packages', 'pebble_tool-*.dist-info')):
        tool['version'] = os.path.basename(info)[len('pebble_tool-'):-len('.dist-info')]
    if tool['manager'] == 'uv':
        tool['python'] = os.path.realpath(os.path.join(venv, 'bin', 'python'))
        try:
            import tomllib
            with open(os.path.join(venv, 'uv-receipt.toml'), 'rb') as f:
                tool['extras'] = [r.get('name', '?') for r in tomllib.load(f)['tool']['requirements'] if r.get('name') != 'pebble-tool']
        except Exception:
            pass
print(json.dumps(out))
`;

export interface VersionHost {
    runtime: Pick<RuntimeTarget, 'distribution' | 'user' | 'home' | 'managed'> & Partial<Pick<RuntimeTarget, 'kind' | 'where' | 'pebbleTool' | 'pebbleToolPython' | 'sdkData'>>;
    /** Runs a Linux program as the runtime user. */
    run(executable: string, args: string[], options?: WslRunOptions): Promise<Pick<WslResult, 'exitCode' | 'stdout' | 'stderr' | 'cancelled' | 'timedOut'>>;
    /** The published pebble-tool releases (PyPI's JSON API). */
    fetchReleases(): Promise<unknown>;
}

export const versionHost = (): VersionHost => ({
    runtime: RUNTIME,
    // From "/": pebble-tool would take a version that names a file in the working folder as that file.
    run: (executable, args, options) => startPebbleUserProcess(executable, args, '/', options).result,
    fetchReleases: async () => {
        const response = await fetch(TOOL_INDEX_URL, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
        if (!response.ok) { throw new Error(`HTTP ${response.status}`); }
        return response.json();
    },
});

/** Where pebble-tool is: a native runtime can have it in another folder than Pebble-Dev has. */
const pebbleOf = ({ kind, home, pebbleTool }: VersionHost['runtime']) => kind === 'native' && pebbleTool ? pebbleTool : `${home}/.local/bin/pebble`;

export const runtimeKey = (runtime: { distribution: string; user: string }) => `${runtime.user}@${runtime.distribution}`;

export async function readRuntimeVersions(entries: readonly string[] = [], host = versionHost()): Promise<RuntimeVersions> {
    // Manifest text becomes arguments, never script text; wsl.exe's quoting rule still excludes quotes.
    const safe = entries.filter(e => /^[A-Za-z0-9_~-]{1,40}$/.test(e));
    const { kind, home, sdkData, pebbleToolPython, where } = host.runtime;
    const places = kind === 'native' ? [`--pebble=${pebbleOf(host.runtime)}`, `--sdk-data=${sdkData}`, `--python=${pebbleToolPython}`] : [];
    const r = await host.run('/usr/bin/python3', ['-I', '-B', '-c', PROBE, home, ...places, ...safe], { timeoutMs: 60_000 });
    if (r.exitCode !== 0) { throw new Error(`The installed versions could not be read (exit ${r.exitCode}): ${(r.stderr || r.stdout).trim().slice(-300)}`); }
    const versions = JSON.parse(r.stdout) as RuntimeVersions;
    versions.sdks = versions.sdks.map(s => ({ ...s, needsTool: s.needsTool ?? undefined })).sort((a, b) => compareVersions(b.version, a.version));
    versions.tool.uv ??= undefined;
    if (kind === 'native') { versions.tool.where = where; }
    return versions;
}

/** The installed versions and the targets of a project with these targetPlatforms; never throws. */
export async function versionState(targetPlatforms: readonly string[] | undefined, host = versionHost()): Promise<VersionState> {
    const base = { runtime: runtimeKey(host.runtime), distribution: host.runtime.distribution, managed: host.runtime.managed };
    try {
        const versions = await readRuntimeVersions(targetPlatforms, host);
        return { ...base, versions, toolProblem: toolProblem(versions.tool), targets: targetChips(targetPlatforms, versions) };
    } catch (e) {
        return { ...base, error: (e as Error).message, targets: targetChips(targetPlatforms) };
    }
}

/** The versions under "Available SDKs" of `pebble sdk list`. */
export function parseSdkList(output: string): { sdks: string[]; error?: string } {
    const lines = stripAnsi(output).split(/\r?\n/).map(l => l.trim());
    const start = lines.findIndex(l => l.startsWith('Available SDKs'));
    if (start < 0) { return { sdks: [], error: 'pebble sdk list did not show available SDKs.' }; }
    const rest = lines.slice(start + 1);
    if (rest.some(l => l.startsWith('Could not fetch'))) { return { sdks: [], error: 'pebble-tool could not fetch the list of available SDKs.' }; }
    return { sdks: rest.map(l => l.split(' ')[0]).filter(v => SDK_VERSION_RE.test(v)).sort((a, b) => compareVersions(b, a)) };
}

export function parseReleases(index: unknown): string[] {
    const releases = (index as { releases?: Record<string, { yanked?: boolean }[]> })?.releases;
    if (!releases) { throw new Error('unexpected answer'); }
    return Object.entries(releases).filter(([v, files]) => TOOL_VERSION_RE.test(v) && files.some(f => !f.yanked))
        .map(([v]) => v).sort((a, b) => compareVersions(b, a));
}

/** Asks pebble-tool and PyPI; only when the user asks. Each list fails on its own. */
export async function availableVersions(host = versionHost()): Promise<AvailableVersions> {
    const { home } = host.runtime;
    const message = (e: unknown) => (e as Error).message;
    const sdks = host.run('/usr/bin/env', [`HOME=${home}`, pebbleOf(host.runtime), 'sdk', 'list'], { timeoutMs: 90_000 })
        .then(r => r.exitCode === 0 ? parseSdkList(r.stdout) : { sdks: [], error: `pebble sdk list failed (exit ${r.exitCode}).` })
        .catch(e => ({ sdks: [], error: message(e) }));
    const tools = host.fetchReleases().then(index => ({ tools: parseReleases(index) as string[], error: undefined as string | undefined }))
        .catch(e => ({ tools: [] as string[], error: `The releases on PyPI could not be read: ${message(e)}` }));
    const [s, t] = await Promise.all([sdks, tools]);
    return { sdks: s.sdks, sdkError: s.error, tools: t.tools, toolError: t.error };
}

/** A newer release than what is installed; each is undefined when there is none or it cannot be installed from here. */
export interface VersionUpdates {
    sdk?: string;
    tool?: string;
    /** Why the startup check could not read a list; nothing newer is then known, not that there is nothing. */
    sdkError?: string;
    toolError?: string;
}

/**
 * The newest stable SDK above the newest installed one (an older SDK kept active on purpose is not
 * nagged about), and the newest stable pebble-tool above the installed one when it can be replaced here.
 * Betas and pre-releases are never offered.
 */
export function availableUpdates(versions: RuntimeVersions, available: AvailableVersions): VersionUpdates {
    const installedSdk = newestStable(versions.sdks.map(s => s.version)) ?? versions.sdks[0]?.version;
    const sdk = newestStable(available.sdks);
    const tool = newestStable(available.tools);
    const { version: installedTool } = versions.tool;
    return {
        sdk: sdk && installedSdk && compareVersions(sdk, installedSdk) > 0 ? sdk : undefined,
        tool: tool && installedTool && !toolProblem(versions.tool) && compareVersions(tool, installedTool) > 0 ? tool : undefined,
    };
}

/**
 * The startup check: reads the installed versions and asks pebble-tool and PyPI, as availableVersions
 * does. Never throws; what could not be read is in `problems`, for a log line only.
 * Only in the managed runtime (Pebble-Dev): in a distribution the user selected nothing runs (owner decision).
 */
export async function checkUpdates(host = versionHost()): Promise<VersionUpdates & { problems: string[] }> {
    if (!host.runtime.managed) {
        return { problems: [`Skipped: ${host.runtime.distribution} is not the managed runtime. Manage versions checks on request.`] };
    }
    try {
        const [versions, available] = await Promise.all([readRuntimeVersions([], host), availableVersions(host)]);
        const problems = [available.sdkError, available.toolError].filter((p): p is string => !!p);
        return { ...availableUpdates(versions, available), sdkError: available.sdkError, toolError: available.toolError, problems };
    } catch (e) {
        const { message } = e as Error;
        return { sdkError: message, toolError: message, problems: [message] };
    }
}

/** Why this installation of pebble-tool is not one that can be changed from here, or undefined. */
export function toolProblem(tool: RuntimeVersions['tool'], version = '<version>'): string | undefined {
    if (tool.manager !== 'uv') {
        return tool.manager === 'pipx' ? `pebble-tool was installed with pipx here. Change it in a terminal: pipx install --force pebble-tool==${version}`
            : tool.manager === 'missing' ? 'pebble-tool is not installed. Use Runtime Setup.'
                : 'pebble-tool was not installed with uv here. Change it the way you installed it.';
    }
    if (!tool.uv) { return `uv was not found ${tool.where ?? 'in this distribution'}, so Pebble Workbench cannot change pebble-tool.`; }
    return tool.extras.length > 0 ? `The tool environment has extra packages (${tool.extras.join(', ')}). Change it in a terminal so that they are kept.` : undefined;
}

/** Why a change cannot be made, or undefined. changeVersion refuses with it. */
export function changeProblem(request: Pick<VersionRequest, 'action' | 'version'>, versions: RuntimeVersions): string | undefined {
    const { action, version } = request;
    const { tool, sdks, activeSdk } = versions;
    if (!(action === 'tool' ? TOOL_VERSION_RE : SDK_VERSION_RE).test(version)) { return `"${version}" is not a version number.`; }
    if (action === 'tool') {
        const unsupported = toolProblem(tool, version);
        if (unsupported) { return unsupported; }
        if (version === tool.version) { return `pebble-tool ${version} is installed already.`; }
        const needs = sdks.find(s => s.version === activeSdk)?.needsTool;
        return needs && compareVersions(version, needs) < 0 ? `The active SDK ${activeSdk} needs pebble-tool ${needs} or newer.` : undefined;
    }
    const sdk = sdks.find(s => s.version === version);
    if (tool.manager === 'missing') { return 'pebble-tool is not installed. Use Runtime Setup.'; }
    if (action === 'install') { return sdk ? `SDK ${version} is installed already.` : undefined; }
    if (!sdk) { return `SDK ${version} is not installed.`; }
    if (action === 'remove') { return version === activeSdk ? 'The active SDK cannot be removed. Activate another one first.' : undefined; }
    if (version === activeSdk) { return `SDK ${version} is active already.`; }
    if (sdk.incomplete) { return `SDK ${version} is incomplete. Remove it and install it again.`; }
    return sdk.needsTool && tool.version && compareVersions(tool.version, sdk.needsTool) < 0
        ? `SDK ${version} needs pebble-tool ${sdk.needsTool} or newer; ${tool.version} is installed.` : undefined;
}

const INSTALL_TIMEOUT_MS = 3_600_000;

/**
 * Makes one change and reads the result back. A failed or cancelled installation is undone where that
 * is possible; the answer always says what is there now.
 */
export async function changeVersion(request: VersionRequest, onOutput: (text: string) => void, signal: AbortSignal, host = versionHost()): Promise<OperationResult> {
    const fail = (message: string, action?: string): OperationResult => ({ ok: false, diagnostics: [{ severity: 'error', message, action }] });
    const { home, distribution, kind, where = `in ${distribution}` } = host.runtime;
    const terminal = kind === 'native' ? 'terminal' : `${distribution} terminal`;
    if (request.runtime !== runtimeKey(host.runtime)) { return fail('The runtime changed since this was asked for. Nothing was changed.'); }
    const before = await readRuntimeVersions([], host);
    const problem = changeProblem(request, before);
    if (problem) { return fail(`${problem} Nothing was changed.`); }
    const { action, version } = request;

    // Unbuffered: pebble-tool's steps arrive as they happen, so that progress and Cancel are not late.
    const env = (...command: string[]) => [`HOME=${home}`, 'PYTHONUNBUFFERED=1', ...command];
    /** `stoppable`: the user's Stop reaches it. Recovery is not stoppable. */
    const run = async (command: string[], stoppable = true) => {
        onOutput(`> ${command.map(c => c.replace(/^.*\//, '')).join(' ')}   (${where})\n`);
        const r = await host.run('/usr/bin/env', env(...command), {
            timeoutMs: INSTALL_TIMEOUT_MS, signal: stoppable ? signal : undefined, onOutput: text => onOutput(stripAnsi(text)),
        });
        onOutput(`[exit ${r.exitCode}${r.timedOut ? ', timed out' : ''}${r.cancelled ? ', cancelled' : ''}]\n`);
        return r;
    };
    const pebble = pebbleOf(host.runtime);
    const why = (r: Pick<WslResult, 'exitCode' | 'stdout' | 'stderr' | 'cancelled' | 'timedOut'>) => r.cancelled ? 'was cancelled'
        : r.timedOut ? 'timed out' : `failed (exit ${r.exitCode}): ${toolError(r).slice(-300)}`;

    if (action === 'activate') {
        const r = await run([pebble, 'sdk', 'activate', version]);
        const after = await readRuntimeVersions([], host);
        return r.exitCode === 0 && after.activeSdk === version ? { ok: true, diagnostics: [] }
            : fail(`Activating SDK ${version} ${why(r)}. The active SDK is ${after.activeSdk ?? 'none'}.`);
    }
    if (action === 'remove') {
        // --keep-data: emulator storage of that version stays.
        const r = await run([pebble, 'sdk', 'uninstall', '--keep-data', version]);
        const after = await readRuntimeVersions([], host);
        const gone = !after.sdks.some(s => s.version === version);
        return r.exitCode === 0 && gone ? { ok: true, diagnostics: [] }
            : fail(`Removing SDK ${version} ${why(r)}. It is ${gone ? 'no longer' : 'still'} installed; the active SDK is ${after.activeSdk ?? 'none'}.`);
    }
    if (action === 'install') {
        const r = await run([pebble, 'sdk', 'install', version]);
        let after = await readRuntimeVersions([], host);
        const added = after.sdks.find(s => s.version === version);
        if (r.exitCode === 0 && added && !added.incomplete && after.activeSdk === version) { return { ok: true, diagnostics: [] }; }
        // pebble-tool activates the new SDK before it fetches the toolchain, and a killed one cleans nothing.
        if (added) { await run([pebble, 'sdk', 'uninstall', '--keep-data', version], false); }
        after = await readRuntimeVersions([], host);
        if (before.activeSdk && after.activeSdk !== before.activeSdk) {
            await run([pebble, 'sdk', 'activate', before.activeSdk], false);
            after = await readRuntimeVersions([], host);
        }
        const restored = after.activeSdk === before.activeSdk && !after.sdks.some(s => s.version === version);
        // pebble-tool 5.3.0 fails to parse its servers' answer for a version they do not have.
        const reason = !r.cancelled && /JSONDecodeError/.test(r.stderr + r.stdout)
            ? `failed: pebble-tool got no such SDK from its download servers (the version may not exist; details in Pebble Build)` : why(r);
        return fail(`Installing SDK ${version} ${reason}. ${restored ? `Nothing of it is left; the active SDK is ${after.activeSdk ?? 'none'}.` : `Now installed: ${after.sdks.map(s => s.version).join(', ') || 'none'}; active: ${after.activeSdk ?? 'none'}.`}`,
            restored ? undefined : `In a ${terminal}: pebble sdk list, then pebble sdk activate ${before.activeSdk ?? '<version>'}.`);
    }

    const { uv, python, version: old } = before.tool;
    // What the working environment holds now, so that going back does not resolve its dependencies anew.
    const frozen = await host.run('/usr/bin/env', env(uv!, 'pip', 'freeze', '--python', kind === 'native' && host.runtime.pebbleToolPython || `${home}/.local/share/uv/tools/pebble-tool/bin/python`), { timeoutMs: 60_000 });
    const constraints = `/tmp/pebble-workbench-tool-${Date.now()}.txt`;
    const pins = frozen.exitCode === 0 ? frozen.stdout.split('\n').filter(l => /^[A-Za-z0-9_.-]+==[A-Za-z0-9_.+!-]+$/.test(l) && !/^pebble[-_]tool==/i.test(l)) : [];
    const kept = pins.length > 0 && (await host.run('/usr/bin/python3', ['-I', '-B', '-c', 'import sys\nopen(sys.argv[1], \'x\').write(\'\\n\'.join(sys.argv[2:]))', constraints, ...pins], { timeoutMs: 30_000 })).exitCode === 0;
    const install = (v: string, extra: string[], stoppable: boolean) => run([uv!, 'tool', 'install', ...(python ? ['--python', python] : []), ...extra, `pebble-tool==${v}`], stoppable);
    const works = async () => {
        const now = (await readRuntimeVersions([], host)).tool.version;
        const check = await host.run('/usr/bin/env', env(pebble, '--version'), { timeoutMs: 60_000 });
        return { version: now, runs: check.exitCode === 0 };
    };
    try {
        const r = await install(version, [], true);
        let state = await works();
        if (r.exitCode === 0 && state.version === version && state.runs) { return { ok: true, diagnostics: [] }; }
        const reason = r.exitCode === 0 ? `installed it, but "pebble --version" ${state.runs ? `reports ${state.version}` : 'does not run'}` : why(r);
        if (old && (state.version !== old || !state.runs)) {
            await install(old, ['--reinstall', ...(kept ? ['--constraints', constraints] : [])], false);
            state = await works();
        }
        const restored = state.version === old && state.runs;
        return fail(`Installing pebble-tool ${version} ${reason}. ${restored ? `pebble-tool ${old} is installed and runs.` : `pebble-tool now: ${state.version ?? 'not installed'}${state.runs ? '' : ', and it does not run'}.`}`,
            restored ? undefined : `In a ${terminal}: uv tool install --reinstall pebble-tool==${old}`);
    } finally {
        if (kept) { await host.run('/usr/bin/rm', ['-f', constraints], { timeoutMs: 30_000 }); }
    }
}

/** pebble-tool commands that are running as the runtime user (builds or logs from a terminal, too). */
export async function runningPebbleCommands(host = versionHost()): Promise<string[]> {
    const r = await host.run('/usr/bin/pgrep', ['-u', host.runtime.user, '-a', '-f', 'bin/pebble( |$)'], { timeoutMs: 30_000 });
    if (r.exitCode === 1) { return []; }
    if (r.exitCode !== 0) { throw new Error(`Could not list running pebble commands (pgrep exit ${r.exitCode}).`); }
    return r.stdout.split('\n').filter(l => l.trim()).map(l => `${l.split(' ')[0]} pebble ${l.replace(/^.*bin\/pebble ?/, '')}`.trim());
}
