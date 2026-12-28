import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { trimEndOf } from './trim-end.js';

/**
 * Which WSL distribution and Linux user the IDE works with. `managed` is Pebble-Dev; `custom` is a
 * distribution the user selected in Runtime Setup, where Pebble Workbench never installs or configures
 * anything. No secrets: the file holds names only.
 */
export type RuntimeChoice =
    | { mode: 'managed' }
    | { mode: 'custom'; distribution: string; user: string; home: string };

export const DISTRO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
/** A home folder that can be passed to wsl.exe and to /usr/bin/env, which would read a word with "=" as an assignment. */
export const HOME_RE = /^\/[^\0\r\n"=]{0,255}$/;

/** Why a home folder cannot be used (HOME_RE, and not the root folder), or undefined. */
export function homeProblem(home: unknown): string | undefined {
    if (typeof home !== 'string' || !HOME_RE.test(home)) { return 'it must be an absolute Linux path without quotes, "=" or line breaks'; }
    return /^\/+$/.test(home) ? 'the root folder is not a home folder' : undefined;
}

/**
 * %USERPROFILE%\.pebble-workbench\ide\runtime.json (PEBBLE_WORKBENCH_DATA_DIR overrides the folder).
 * Not under AppData, which packaged (MSIX) parent processes redirect (see pluginFixturesPath).
 */
export function runtimeConfigPath(env: NodeJS.ProcessEnv = process.env): string {
    const base = env.PEBBLE_WORKBENCH_DATA_DIR || path.join(os.homedir(), '.pebble-workbench');
    return path.join(base, 'ide', 'runtime.json');
}

/**
 * The runtime scripts' host folder (Resolve-Root in runtime/scripts/common.ps1): state\ (host records),
 * downloads\, wsl\ (install folders) and setup\ (Runtime Setup's journal and temporary files).
 * %USERPROFILE%\.pebble-workbench\runtime; PEBBLE_WORKBENCH_RUNTIME_ROOT overrides it (tests with a
 * project-owned test distribution). Not under AppData, which packaged (MSIX) parent processes redirect.
 */
export function runtimeRoot(env: NodeJS.ProcessEnv = process.env): string | undefined {
    const root = env.PEBBLE_WORKBENCH_RUNTIME_ROOT || (env.USERPROFILE ? path.win32.join(env.USERPROFILE, '.pebble-workbench', 'runtime') : undefined);
    return root && path.win32.isAbsolute(root) ? trimEndOf(path.win32.normalize(root), '\\/') : undefined;
}

/** Returns a clean copy of a valid choice; throws for anything else. */
export function validateRuntimeChoice(value: unknown): RuntimeChoice {
    const v = value as Record<string, unknown> | null;
    if (v?.mode === 'managed') { return { mode: 'managed' }; }
    if (v?.mode !== 'custom') { throw new Error('"mode" must be "managed" or "custom".'); }
    const { distribution, user, home } = v;
    if (typeof distribution !== 'string' || !DISTRO_RE.test(distribution)) { throw new Error('Invalid distribution name.'); }
    if (typeof user !== 'string' || !USER_RE.test(user) || user === 'root') { throw new Error('Invalid Linux user name (root is not allowed).'); }
    if (homeProblem(home)) { throw new Error('Invalid home folder.'); }
    return { mode: 'custom', distribution, user, home: trimEndOf(home as string, '/') };
}

export interface SavedRuntimeChoice {
    /** Undefined when nothing was saved or the file is invalid. */
    choice?: RuntimeChoice;
    /** Why an existing file cannot be used. The IDE then works with no runtime until it is fixed. */
    error?: string;
}

export function loadRuntimeChoice(file = runtimeConfigPath()): SavedRuntimeChoice {
    let text: string;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
        return (e as NodeJS.ErrnoException).code === 'ENOENT' ? {} : { error: `${file} cannot be read: ${(e as Error).message}` };
    }
    try {
        return { choice: validateRuntimeChoice(JSON.parse(text.replace(/^\uFEFF/, ''))) };
    } catch (e) {
        return { error: `${file} is not valid: ${(e as Error).message}` };
    }
}

export function saveRuntimeChoice(choice: RuntimeChoice, file = runtimeConfigPath()): void {
    const clean = validateRuntimeChoice(choice);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file + '.tmp', JSON.stringify(clean, undefined, 2) + '\n', 'utf8');
    fs.renameSync(file + '.tmp', file);
}

/** clangd's place on Linux, in a distribution too. */
const CLANGD = '/usr/bin/clangd';

/** clangd.path and clangd.arguments; without `path` the app's default (wsl.exe) stays. */
export interface ClangdSettings { path?: string; arguments: string[] }

/**
 * The app's default clangd.arguments (apps/desktop/package.json, for Pebble-Dev) for another runtime: its
 * distribution, user and home. On a native runtime clangd starts directly and its paths need no mapping.
 */
export function clangdSettings(defaults: readonly string[], runtime: { kind: 'wsl' | 'native'; distribution: string; user: string; home: string; sdkData?: string }): ClangdSettings {
    if (runtime.kind === 'wsl') { return { arguments: clangdArguments(defaults, runtime) }; }
    const { sdkData } = runtime;
    const args = clangdArguments(sdkData ? defaults.map(a => a.replace('=/home/pebble/.local/share/pebble-sdk/', () => `=${sdkData}/`)) : defaults, runtime);
    return { path: CLANGD, arguments: args.slice(args.indexOf(CLANGD) + 1).filter(a => !a.startsWith('--path-mappings=')) };
}

function clangdArguments(defaults: readonly string[], runtime: { distribution: string; user: string; home: string }): string[] {
    return defaults.map((arg, i) => defaults[i - 1] === '--distribution' ? runtime.distribution
        : defaults[i - 1] === '--user' ? runtime.user
            : arg.startsWith('--query-driver=') ? arg.replace('=/home/pebble/', () => `=${runtime.home}/`) : arg);
}
