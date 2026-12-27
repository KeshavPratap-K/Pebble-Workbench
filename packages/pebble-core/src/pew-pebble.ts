import * as fs from 'node:fs';
import * as path from 'node:path';
import { loadRuntimeChoice } from './runtime-config.js';
import { locateNativeTools } from './native-tools.js';
import { RUNTIME, RuntimeTarget, WslResult, applyRuntime, buildWslArgs, nativeEnv, runtimeEnv, startProcess, wslExePath } from './wsl.js';

/**
 * `pew pebble <arguments>`: works out the command that runs the real pebble tool in the runtime in use. It is bundled
 * alone (lib/backend/pew-pebble.cjs of the app) for scripts/pew.js. The launcher (pew.cmd, pew.sh) then runs that command
 * itself, because the app's executable is a Windows GUI program: it has no console input, and when its output is
 * redirected no console at all, so error output and Ctrl+C would be lost.
 */

const SETUP = 'Open Runtime Setup in Pebble Workbench.';
/** A folder or file name of Windows cannot have these; a second colon neither. */
const NO_PATH = /[<>"|?*:\p{Cc}]/u;
/** The start of a path that ends in a backslash; the quote after it cannot belong to the path. */
const PATH_START = /^(?:[A-Za-z]:|\.{1,2})[\\/][^"]*$/;

/**
 * Splits a Windows command line by the rules of C programs: quotes group, `\"` and, inside quotes, `""` are a quote. One
 * difference: in "C:\My Folder\" the last quote ends the argument, as it was meant.
 */
export function splitWindowsArguments(line: string): string[] {
    const args: string[] = [];
    let i = 0;
    for (;;) {
        while (line[i] === ' ' || line[i] === '\t') { i++; }
        if (i >= line.length) { return args; }
        let arg = '', quoted = false;
        for (; i < line.length && (quoted || (line[i] !== ' ' && line[i] !== '\t')); i++) {
            if (line[i] === '\\') {
                const from = i;
                while (line[i] === '\\') { i++; }
                const count = i - from;
                if (line[i] !== '"') { arg += '\\'.repeat(count); i--; continue; }
                const all = arg + '\\'.repeat(count);
                if (count % 2 && quoted && PATH_START.test(all) && /^(?:[ \t]|$)/.test(line.slice(i + 1))) { arg = all; quoted = false; continue; }
                arg += '\\'.repeat(count >> 1);
                if (count % 2) { arg += '"'; } else { i--; }
            } else if (line[i] !== '"') {
                arg += line[i];
            } else if (quoted && line[i + 1] === '"') {
                arg += '"'; i++;
            } else {
                quoted = !quoted;
            }
        }
        args.push(arg);
    }
}

/** Quotes one argument for a Windows program: the opposite of splitWindowsArguments. */
export function quoteWindows(arg: string): string {
    if (arg && !/[\s"]/.test(arg)) { return arg; }
    let quoted = '"', slashes = 0;
    for (const c of arg) {
        // Before a quote, and at the end, backslashes count double.
        if (c === '"') { quoted += '\\'.repeat(slashes + 1); }
        slashes = c === '\\' ? slashes + 1 : 0;
        quoted += c;
    }
    return `${quoted}${'\\'.repeat(slashes)}"`;
}
export const quoteSh = (arg: string): string => `'${arg.replaceAll("'", "'\\''")}'`;

/**
 * The Linux form of an argument that is a Windows path as a whole; everything else stays as it is, also a path inside an
 * argument (--key=C:\x, JSON). A path is: C:\... or C:/..., .\... or ..\..., and dir\file if that exists. Git Bash also has
 * /c/...
 */
export function linuxArgument(arg: string, gitBash = false, exists: (file: string) => boolean = fs.existsSync): string {
    const drive = /^([A-Za-z]):[\\/](.*)$/s.exec(arg) ?? (gitBash ? /^\/([A-Za-z])\/(.*)$/s.exec(arg) : null);
    if (drive) { return NO_PATH.test(drive[2]) ? arg : `/mnt/${drive[1].toLowerCase()}/${drive[2].replaceAll('\\', '/')}`; }
    if (NO_PATH.test(arg) || !arg.includes('\\') || arg.startsWith('\\')) { return arg; }
    return /^\.{1,2}\\/.test(arg) || exists(arg) ? arg.replaceAll('\\', '/') : arg;
}

/** Runs the command that follows, with its arguments percent-encoded: cmd.exe reads our output in the console's code page, so it must be ASCII. */
const DECODE = 'import os,sys;from urllib.parse import unquote;a=[unquote(x) for x in sys.argv[1:]];os.execv(a[0],a)';

export interface PewRequest {
    /** The arguments after `pebble`. */
    args: string[];
    /** The launcher that runs the command: it decides how the answer is quoted. */
    shell: 'cmd' | 'sh';
    cwd: string;
}

/** Asks for the current folder, the home folder and the tool as the distribution sees them. Changes nothing. */
const look = (target: RuntimeTarget): Promise<WslResult> => startProcess(wslExePath(), buildWslArgs({
    distribution: target.distribution, user: target.user, executable: '/usr/bin/readlink', args: ['-e', '/proc/self/cwd', target.home, target.pebbleTool],
}), { timeoutMs: 60_000 }).result;

/** The program and its arguments, for the runtime in use. Throws an Error with one line for the user. */
async function command(request: PewRequest, probe: typeof look): Promise<string[]> {
    if (RUNTIME.configError) { throw new Error(`the saved environment cannot be used (runtime.json). ${SETUP}`); }
    if (RUNTIME.kind === 'native') {
        await locateNativeTools();
        if (!fs.existsSync(RUNTIME.pebbleTool)) { throw new Error(`the Pebble tool is not installed. ${SETUP}`); }
        return ['/usr/bin/env', '-i', ...Object.entries(nativeEnv(RUNTIME)).map(([k, v]) => `${k}=${v}`), RUNTIME.pebbleTool, ...request.args];
    }
    const { distribution, user, pebbleTool, pebbleToolPython } = RUNTIME;
    // Command Prompt, and so PowerShell for a .cmd file, goes to the Windows folder when it is started in a network folder.
    if (request.shell === 'cmd' && process.env.SystemRoot && path.win32.relative(process.env.SystemRoot, request.cwd) === '') {
        throw new Error('cannot work in the Windows folder, which Windows also uses in place of a network folder. Change to a folder on a Windows drive.');
    }
    const seen = await probe(RUNTIME).catch(() => undefined);
    const [cwd, homeFolder, tool] = seen?.stdout.split('\n') ?? [];
    if (!cwd?.startsWith('/') || (seen?.exitCode !== 0 && seen?.exitCode !== 1)) { throw new Error(`the WSL distribution "${distribution}" with the user "${user}" is missing or does not start. ${SETUP}`); }
    if (!tool) { throw new Error(`the Pebble tool is not installed in "${distribution}". ${SETUP}`); }
    // For a folder that it cannot reach, WSL only prints a warning and uses the home folder.
    const own = ['wsl.localhost', 'wsl$'].some(host => request.cwd.toLowerCase().startsWith(`\\\\${host}\\${distribution}\\`.toLowerCase()));
    if (cwd === homeFolder && !own) {
        throw new Error('WSL cannot reach the current folder, for example because it is on a network drive. Change to a folder on a Windows drive.');
    }
    const args = request.args.map(a => linuxArgument(a, request.shell === 'sh'));
    const run = (executable: string, ...rest: string[]) => [wslExePath(), ...buildWslArgs({ distribution, user, executable, args: [], env: runtimeEnv(RUNTIME) }), ...rest];
    if (request.shell === 'cmd' && args.some(a => /[^ -~]/.test(a))) { return run(pebbleToolPython, '-c', DECODE, ...[pebbleTool, ...args].map(a => encodeURIComponent(a))); }
    return run(pebbleTool, ...args);
}

/** What the launcher reads: for sh one line to evaluate, for cmd.exe the arguments of wsl.exe. */
export async function pewPebble(request: PewRequest, probe = look): Promise<string> {
    // As in the backend: a native runtime has no saved choice.
    if (RUNTIME.kind === 'wsl') { applyRuntime(loadRuntimeChoice()); }
    const [program, ...args] = await command(request, probe);
    if (request.shell === 'sh') { return [program, ...args].map(quoteSh).join(' '); }
    const line = args.map(quoteWindows).join(' ');
    // The limit of cmd.exe is 8191 characters with the program.
    if (line.length > 8000) { throw new Error('the command is too long for Command Prompt and PowerShell. Use Git Bash.'); }
    return line;
}
