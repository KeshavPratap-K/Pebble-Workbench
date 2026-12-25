import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildWslArgs, RUNTIME, wslExePath } from './wsl.js';

/** One entry of the integrated terminal's profile list. */
export interface TerminalProfileSpec {
    /** Profile name, also the terminal's tab label. */
    id: string;
    shellPath: string;
    shellArgs: string[];
    /** True for the shell of the runtime in use (Pebble-Dev or the selected distribution). */
    managedRuntime: boolean;
}

const isFile = (file: string) => {
    // lstat: Store apps are execution aliases that stat() cannot open.
    try { return !fs.lstatSync(file).isDirectory(); } catch { return false; }
};

/** The user's own shell. */
export const userShell = (env: NodeJS.ProcessEnv = process.env, exists: (file: string) => boolean = isFile): string =>
    [env.SHELL, os.userInfo().shell, '/bin/bash', '/bin/zsh'].find((s): s is string => !!s && s.startsWith('/') && exists(s)) ?? '/bin/sh';

/** The user's login shell. A login shell, so that ~/.local/bin (pebble, uv) is on PATH also when the app was not started from a terminal. */
function nativeShell(env: NodeJS.ProcessEnv, exists: (file: string) => boolean): TerminalProfileSpec {
    const shell = userShell(env, exists);
    return { id: path.posix.basename(shell), shellPath: shell, shellArgs: ['-l'], managedRuntime: true };
}

/**
 * Terminal profiles of this computer: on a native runtime the user's own shell.
 * On Windows the runtime's shell gets the managed distribution and user explicitly
 * and no --cd: wsl.exe translates the Windows working directory of the terminal itself, the same
 * mapping that `--cd <Windows path>` uses for builds. PowerShell 7 is listed only when it is installed.
 */
export function terminalProfiles(env: NodeJS.ProcessEnv = process.env, exists: (file: string) => boolean = isFile): TerminalProfileSpec[] {
    if (RUNTIME.kind === 'native') { return [nativeShell(env, exists)]; }
    const get = (name: string) => env[Object.keys(env).find(k => k.toLowerCase() === name.toLowerCase()) ?? ''] || undefined;
    const system32 = path.win32.join(get('SystemRoot') ?? 'C:\\Windows', 'System32');
    const programFiles = get('ProgramFiles');
    const pwsh = [
        ...(programFiles ? [path.win32.join(programFiles, 'PowerShell', '7', 'pwsh.exe')] : []),
        // Only drive and UNC folders: a root-relative one (\\tools) would depend on the current drive.
        ...(get('Path') ?? '').split(';').filter(dir => /^([A-Za-z]:\\|\\\\[^\\])/.test(dir)).map(dir => path.win32.join(dir, 'pwsh.exe')),
    ].find(exists);
    const windows = (id: string, shellPath: string): TerminalProfileSpec => ({ id, shellPath, shellArgs: [], managedRuntime: false });
    const runtime: TerminalProfileSpec[] = RUNTIME.configError ? [] : [{
        id: RUNTIME.distribution,
        shellPath: wslExePath(),
        // A login shell, so that ~/.local/bin (pebble, uv) is on PATH.
        shellArgs: buildWslArgs({ distribution: RUNTIME.distribution, user: RUNTIME.user, executable: '/bin/bash', args: ['--login'] }),
        managedRuntime: true,
    }];
    return [
        ...runtime,
        windows('PowerShell', path.win32.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe')),
        windows('Command Prompt', path.win32.join(system32, 'cmd.exe')),
        ...(pwsh ? [windows('PowerShell 7', pwsh)] : []),
    ];
}
