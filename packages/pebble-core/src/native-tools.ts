import * as fs from 'node:fs';
import * as path from 'node:path';
import { userShell } from './terminals.js';
import { RuntimeTarget, currentRuntime, knownPath, nativeEnv, startProcess } from './wsl.js';

/**
 * Where the Pebble tools and their Node.js are on this computer (a native runtime). The user may have installed
 * them in more than one way: pebble-tool with uv or pipx, Node.js with nvm, a data folder named by XDG_DATA_HOME.
 * The usual places are looked at first. Only when something is not there, the user's own shell is asked once for
 * its PATH, its XDG_DATA_HOME and the real folder of its Node.js (a version manager adds these in the shell's files).
 */

/** What the user's shell knows beyond the app. */
export interface ShellFacts { path: string[]; dataHome?: string; node?: string }

/** The same commands for bash, zsh and fish. process.execPath is the program itself, not a version manager's link to it. */
const ASK = '/usr/bin/env; node -p "\'@@node=\' + process.execPath"; echo @@end';

/** The normalized path without a slash at its end; normalize() leaves at most one. */
const absolute = (p: string | undefined): string | undefined => p && path.posix.isAbsolute(p) ? path.posix.normalize(p).replace(/(.)\/$/, '$1') : undefined;

export function parseShellFacts(output: string): ShellFacts {
    const last = (name: string) => output.split(/\r?\n/).filter(l => l.startsWith(`${name}=`)).pop()?.slice(name.length + 1);
    return { path: (last('PATH') ?? '').split(':').flatMap(p => absolute(p) ?? []), dataHome: absolute(last('XDG_DATA_HOME')), node: absolute(last('@@node')) };
}

/** Starts the user's shell as a terminal does, with its profile files; whatever they do, there is an answer within 10 s. */
function askShell(target: RuntimeTarget): Promise<ShellFacts> {
    return new Promise(resolve => {
        let output = '';
        const done = () => { clearTimeout(timer); resolve(parseShellFacts(output)); };
        const timer = setTimeout(() => { proc.kill(); done(); }, 10_000);
        const proc = startProcess(userShell(), ['-l', '-i', '-c', ASK], {
            onOutput: (text, stream) => { if (stream === 'stdout') { output += text; if (/^@@end/m.test(output)) { done(); } } },
        }, { cwd: target.home, env: nativeEnv({ home: target.home, extraEnv: {} }) });
        proc.result.then(done, done);
    });
}

const isProgram = (file: string): boolean => {
    try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; }
};
const within = (dirs: readonly string[], name: string): string | undefined => dirs.map(d => `${d}/${name}`).find(isProgram);

/** The interpreter with pebble-tool's packages: beside the program in its environment, else the one its first line names. */
function pythonOf(pebble: string): string | undefined {
    try {
        const beside = path.join(path.dirname(fs.realpathSync(pebble)), 'python');
        if (isProgram(beside)) { return beside; }
        const named = /^#!\s*(\/\S*python[\d.]*)\s/.exec(fs.readFileSync(pebble, 'utf8').slice(0, 300))?.[1];
        return named && isProgram(named) ? named : undefined;
    } catch { return undefined; }
}

export type NativeTools = Pick<RuntimeTarget, 'pebbleTool' | 'pebbleToolPython' | 'sdkData' | 'toolDirs' | 'extraEnv'>;

/** Looks at files only. `missing`: something was not found, so the shell may know more. */
export function findNativeTools(home: string, env: NodeJS.ProcessEnv = process.env, shell?: ShellFacts): NativeTools & { missing: boolean } {
    const inherited = absolute(env.XDG_DATA_HOME);
    const own = inherited ?? shell?.dataHome;
    const dataHome = own ?? `${home}/.local/share`;
    // The rule of pebble-tool: the older folder is used as long as it exists.
    const legacy = `${home}/.pebble-sdk`;
    const sdkData = fs.existsSync(legacy) ? legacy : `${dataHome}/pebble-sdk`;
    const known = knownPath(home).split(':');
    // The rule of uv for the folder of its programs, then its default, then what the shell has.
    const bin = absolute(env.XDG_BIN_HOME) ?? (own ? path.posix.join(own, '..', 'bin') : `${home}/.local/bin`);
    const dirs = [...new Set([bin, ...known, `${home}/.cargo/bin`, ...shell?.path ?? []])];
    const pebble = within(dirs, 'pebble');
    const nodeDirs = [...known, ...shell?.node ? [path.posix.dirname(shell.node)] : [], ...shell?.path ?? []];
    const programs = [pebble, within(nodeDirs, 'node'), within(nodeDirs, 'npm'), within(dirs, 'uv')];
    const toolDirs = [...new Set(programs.flatMap(p => p ? [path.posix.dirname(p)] : []))].filter(d => !known.includes(d));
    return {
        pebbleTool: pebble ?? `${bin}/pebble`,
        pebbleToolPython: (pebble && pythonOf(pebble)) ?? `${dataHome}/uv/tools/pebble-tool/bin/python`,
        sdkData, toolDirs,
        extraEnv: own && !inherited ? { XDG_DATA_HOME: own } : {},
        missing: programs.includes(undefined) || !fs.existsSync(`${sdkData}/SDKs/current`),
    };
}

let asked: { home: string; at: number; facts: Promise<ShellFacts> } | undefined;
/** Checks that run together share one answer; a later one asks again, because the user may have installed something. */
const SHELL_ANSWER_MS = 3000;

/** Points the native runtime in use at the tools that are there now. Does nothing for a WSL runtime. */
export async function locateNativeTools(): Promise<void> {
    const target = currentRuntime();
    if (target.kind !== 'native') { return; }
    let found = findNativeTools(target.home);
    if (found.missing) {
        if (asked?.home !== target.home || Date.now() - asked.at > SHELL_ANSWER_MS) {
            const entry = asked = { home: target.home, at: Date.now(), facts: askShell(target) };
            void entry.facts.then(() => { entry.at = Date.now(); });
        }
        found = findNativeTools(target.home, process.env, await asked.facts);
    }
    const { missing: _missing, ...tools } = found;
    Object.assign(target, tools);
}
