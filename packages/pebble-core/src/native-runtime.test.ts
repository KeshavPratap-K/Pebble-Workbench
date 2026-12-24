import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { addHeaderEntries, compileCommandsStale } from './cpp-context.js';
import { pathKey, usableFolder } from './host-path.js';
import { detectRuntime, parseCompilerProblems, readProject, toLinuxPath, toWindowsPath } from './pebble.js';
import { terminalProfiles } from './terminals.js';
import { applyRuntime, defaultRuntime, exportAgentRuntime, nativeEnv, nativeRuntime, RUNTIME, runtimeTarget, runWithRuntime, startPebbleUserProcess, WslRunOptions } from './wsl.js';

const posix = { skip: process.platform === 'win32' };
const home = os.homedir();
const native = nativeRuntime('alex', home);
const run = (args: string[], cwd?: string, options?: WslRunOptions) => runWithRuntime(native, () => startPebbleUserProcess(process.execPath, args, cwd, options).result);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const gone = async (pid: number) => { for (let i = 0; i < 40 && alive(pid); i++) { await new Promise(r => setTimeout(r, 50)); } return !alive(pid); };

test('a native runtime is the computer itself, and only Windows defaults to Pebble-Dev', () => {
    assert.deepEqual([native.kind, native.managed, native.user, native.pebbleTool], ['native', false, 'alex', `${home}/.local/bin/pebble`]);
    assert.equal(runtimeTarget('Ubuntu', 'alex', '/home/alex').kind, 'wsl');
    assert.deepEqual([defaultRuntime('win32').kind, defaultRuntime('win32').managed], ['wsl', true]);
    assert.equal(defaultRuntime('linux').kind, 'native');
    assert.equal(defaultRuntime('darwin').kind, 'native');
    try {
        // A saved choice of a distribution stays one; the kind changes with it and back.
        applyRuntime({ choice: { mode: 'custom', distribution: 'Ubuntu', user: 'alex', home: '/home/alex' } });
        assert.equal(RUNTIME.kind, 'wsl');
    } finally { applyRuntime({}); }
    assert.equal(RUNTIME.kind, defaultRuntime().kind);
});

test('a native command starts directly: arguments as given, its folder, and a known environment', async () => {
    const script = 'console.log(JSON.stringify([process.argv.slice(1), process.cwd(), process.env.HOME, process.env.PATH, process.env.WSL_UTF8 ?? null]))';
    const words = ['say "hi"', 'a b', '$HOME;*', 'é'];
    const folder = fs.realpathSync.native(os.tmpdir());
    const r = await run(['-e', script, ...words], folder);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.deepEqual(r.commandLine, [process.execPath, '-e', script, ...words]);
    const [argv, cwd, HOME, PATH, wsl] = JSON.parse(r.stdout) as [string[], string, string, string, string | null];
    assert.deepEqual(argv, words);
    assert.equal(pathKey(cwd), pathKey(folder));
    assert.deepEqual([HOME, wsl], [home, null]);
    assert.ok(PATH.startsWith(`${home}/.local/bin:`));
    // Without a folder: the home folder, not wherever the app was started.
    assert.equal(pathKey((await run(['-p', 'process.cwd()'])).stdout.trim()), pathKey(fs.realpathSync.native(home)));
    assert.equal((await run(['-e', 'process.exit(3)'])).exitCode, 3);
    await runWithRuntime(native, async () => {
        assert.throws(() => startPebbleUserProcess('pebble', []), /absolute path/);
        assert.throws(() => startPebbleUserProcess(process.execPath, [], 'relative'), /absolute path/);
        await assert.rejects(startPebbleUserProcess(path.resolve(home, 'no-such-program'), []).result, /ENOENT/);
    });
});

test('a native command inherits only what it needs from the app', () => {
    const inherited = {
        HOME: '/elsewhere', PATH: '/nvm/bin', LANG: 'en_US.UTF-8', LC_TIME: 'de_DE.UTF-8', DISPLAY: ':0', XDG_RUNTIME_DIR: '/run/user/1000', https_proxy: 'http://proxy',
        NODE_OPTIONS: '--inspect', ELECTRON_RUN_AS_NODE: '1', LD_LIBRARY_PATH: '/tmp/app', PYTHONPATH: '/x', SOME_TOKEN: 'secret', TMPDIR: '/x',
    };
    assert.deepEqual(nativeEnv({ home: '/home/alex', extraEnv: { XDG_DATA_HOME: '/tmp/x' } }, inherited), {
        LANG: 'en_US.UTF-8', LC_TIME: 'de_DE.UTF-8', DISPLAY: ':0', XDG_RUNTIME_DIR: '/run/user/1000', https_proxy: 'http://proxy',
        HOME: '/home/alex', PATH: '/home/alex/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', XDG_DATA_HOME: '/tmp/x',
    });
});

test('a native command that runs is stopped by a cancel, a signal and a time limit', async () => {
    const wait = ['-e', 'console.log("up"); setTimeout(() => {}, 60000)'];
    const abort = new AbortController();
    const aborted = await run(wait, undefined, { signal: abort.signal, onOutput: () => abort.abort() });
    assert.deepEqual([aborted.cancelled, aborted.timedOut, aborted.exitCode === 0], [true, false, false]);
    const late = await run(wait, undefined, { timeoutMs: 1000 });
    assert.deepEqual([late.timedOut, late.cancelled, late.exitCode === 0], [true, false, false]);
});

test('a cancel also ends what the native command started, but not a session of its own', posix, async () => {
    // As pebble-tool does: a compiler in its group, an emulator in a new session.
    const script = `const { spawn } = require('node:child_process');
        const sleep = detached => spawn('/bin/sleep', ['60'], { detached, stdio: 'ignore' }).pid;
        console.log(sleep(false) + ' ' + sleep(true)); setTimeout(() => {}, 60000)`;
    let text = '';
    const proc = await runWithRuntime(native, async () => startPebbleUserProcess(process.execPath, ['-e', script], undefined, { onOutput: t => { text += t; if (text.includes('\n')) { proc.kill(); } } }));
    assert.equal((await proc.result).cancelled, true);
    const [child, session] = text.trim().split(' ').map(Number);
    try {
        assert.ok(await gone(child), 'the child of the command has ended');
        assert.ok(alive(session), 'the other session still runs');
    } finally { process.kill(session, 'SIGKILL'); }
    // It has ended: a late kill sends nothing.
    proc.kill();
});

test('a native command that ignores SIGTERM is killed after a while', posix, async () => {
    const started = Date.now();
    const proc = await runWithRuntime(native, async () => startPebbleUserProcess(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); console.log("up"); setTimeout(() => {}, 60000)'], undefined, { onOutput: () => proc.kill() }));
    const r = await proc.result;
    assert.deepEqual([r.cancelled, r.exitCode], [true, null]);
    assert.ok(Date.now() - started >= 4900);
});

test('a cancel also ends a child that ignores SIGTERM and outlives the command', posix, async () => {
    // The command ends at once; its child keeps no pipe open, so only the group shows that it still runs.
    const script = `const { spawn } = require('node:child_process');
        const child = spawn('/bin/sh', ['-c', 'trap "" TERM; echo ready >&3; exec 3>&-; while :; do sleep 1; done'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] });
        child.stdio[3].once('data', () => console.log(child.pid)); setTimeout(() => {}, 60000)`;
    const started = Date.now();
    let text = '';
    const proc = await runWithRuntime(native, async () => startPebbleUserProcess(process.execPath, ['-e', script], undefined, { onOutput: t => { text += t; if (text.includes('\n')) { proc.kill(); } } }));
    const r = await proc.result;
    assert.equal(r.cancelled, true);
    assert.ok(Date.now() - started >= 4900, 'the child had time to end');
    assert.ok(await gone(Number(text)), 'the child has ended');
});

test('the check of a native runtime asks pebble-tool only, and never mentions WSL', posix, async t => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-home-'));
    t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
    const target = nativeRuntime('alex', folder);
    const check = () => runWithRuntime(target, () => detectRuntime());
    const tool = (script: string) => {
        fs.mkdirSync(path.dirname(target.pebbleTool), { recursive: true });
        fs.writeFileSync(target.pebbleTool, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    };
    const missing = await check();
    assert.deepEqual([missing.ready, missing.kind, missing.where], [false, 'native', 'on this computer']);
    assert.match(missing.diagnostics[0].message, /pebble-tool was not found/);
    tool('echo "Pebble Tool v5.4.0"');
    const noSdk = await check();
    assert.deepEqual([noSdk.ready, noSdk.pebbleTool, noSdk.diagnostics[0].message], [false, '5.4.0', 'No Pebble SDK is active on this computer.']);
    tool('echo broken >&2; exit 3');
    const broken = await check();
    assert.match(broken.diagnostics[0].message, /did not run \(exit 3\): broken/);
    tool('echo "Pebble Tool v5.4.0 (active SDK: v4.44)"');
    const ready = await check();
    assert.deepEqual([ready.ready, ready.sdk, ready.diagnostics], [true, '4.44', []]);
    for (const { diagnostics } of [missing, noSdk, broken]) { assert.doesNotMatch(JSON.stringify(diagnostics), /WSL|Pebble-Dev|Runtime Setup|PowerShell/); }
});

test('paths of a native runtime are the computer\'s own', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-native-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    await runWithRuntime(native, async () => {
        const main = path.join(dir, 'src', 'c', 'main.c');
        assert.equal(await toLinuxPath(main), main);
        assert.equal(toWindowsPath('../src/c/main.c', dir), main);
        assert.equal(toWindowsPath(main, dir), main);
        assert.equal(parseCompilerProblems('../src/c/main.c:3:5: error: no', dir)[0].file, main);
        assert.equal(usableFolder(dir), true);
        assert.equal(usableFolder('relative'), false);
        assert.match(readProject('relative').diagnostic!.message, /must be on this computer/);
        fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', pebble: {} }));
        assert.equal(readProject(dir).project?.dir, dir);
    });
    // The rule for WSL is the same on every system.
    await runWithRuntime(runtimeTarget('Pebble-Dev', 'pebble', '/home/pebble'), async () => {
        assert.equal(toWindowsPath('/mnt/d/x/y.c', 'C:\\p'), 'D:\\x\\y.c');
        assert.equal(toWindowsPath('../src/a.c', 'C:\\p'), 'C:\\p\\src\\a.c');
        assert.deepEqual(['C:\\p', '/home/alex/p'].map(usableFolder), [true, false]);
        assert.match(readProject('/home/alex/p').diagnostic!.message, /^Projects must be on a Windows drive \(for example C:\\\.\.\.\); got /);
    });
    assert.equal(pathKey('C:\\Dir', 'win32'), pathKey('c:\\dir', 'win32'));
    assert.notEqual(pathKey('/Dir', 'linux'), pathKey('/dir', 'linux'));
});

test('the compile database of a native runtime has the computer\'s paths, compared with case', posix, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-Native-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const write = (file: string, text = '') => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };
    for (const f of ['package.json', 'wscript', 'src/c/main.c', 'src/c/ui.h', 'build/basalt/src/resource_ids.auto.h']) { write(f); }
    const compiler = '/home/alex/.local/share/pebble-sdk/SDKs/4.44/toolchain/arm-none-eabi/bin/arm-none-eabi-gcc';
    const database = (root: string) => write('compile_commands.json', JSON.stringify([{ directory: `${root}/build`, file: `${root}/src/c/main.c`, arguments: [compiler, '-DPBL_PLATFORM_BASALT', '-c', `${root}/src/c/main.c`] }]));
    const context = { platform: 'basalt', sdk: '4.44', home: '/home/alex' };
    await runWithRuntime(native, async () => {
        database(dir);
        assert.equal(compileCommandsStale(dir, context), undefined);
        assert.equal(addHeaderEntries(dir), true);
        assert.match(fs.readFileSync(path.join(dir, 'compile_commands.json'), 'utf8'), new RegExp(`"file": "${dir}/src/c/ui.h"`));
        write('src/c/Main.c');
        assert.equal(compileCommandsStale(dir, context), 'there are new source files');
        database(dir.toLowerCase());
        assert.equal(compileCommandsStale(dir, context), 'it was written for another folder');
    });
});

test('the terminal of a native runtime is the user\'s own shell', async () => {
    await runWithRuntime(native, async () => {
        const profile = (SHELL: string | undefined, ...found: string[]) => terminalProfiles({ SHELL }, f => found.includes(f));
        assert.deepEqual(profile('/usr/bin/fish', '/usr/bin/fish', '/bin/bash'), [{ id: 'fish', shellPath: '/usr/bin/fish', shellArgs: ['-l'], managedRuntime: true }]);
        assert.equal(profile('/gone/zsh', '/bin/bash')[0].shellPath, '/bin/bash');
        assert.equal(profile(undefined)[0].shellPath, '/bin/sh');
    });
});

test('agents learn that a runtime is native, and get no WSL variables from it', () => {
    const env: NodeJS.ProcessEnv = { PEBBLE_WSL_DISTRO: 'old' };
    exportAgentRuntime(env, native);
    assert.deepEqual(env, { PEBBLE_WORKBENCH: '1', PEBBLE_WORKBENCH_RUNTIME: 'native' });
});
