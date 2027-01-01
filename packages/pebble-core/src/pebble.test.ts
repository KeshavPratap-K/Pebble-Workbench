import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EmulatorCommand, OperationResult, PebbleWorkflow, Platform, QEMU_VNC_WRAPPER, WindowButtons, WorkflowState, launchedOnDisplay, parseCompilerProblems, readProject, stripAnsi, summarizeBuildFailure } from './pebble.js';
import { StorageAction, StorageReport, parseStorage } from './emulator-storage.js';
import { QemuPacket } from './qemu-relay.js';
import type { AppConfigSession } from './app-config.js';
import { tempFolder } from './temp-test-support.js';
import { WslProcess, WslResult, managedRuntime, runWithRuntime } from './wsl.js';

const tmp = () => tempFolder('pebble core test ');

test('readProject explains what is missing', async () => {
    const dir = tmp();
    assert.match(readProject(dir).diagnostic!.message, /package.json not found/);
    fs.writeFileSync(path.join(dir, 'appinfo.json'), '{}');
    assert.match(readProject(dir).diagnostic!.action!, /convert-project/);
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"x"}');
    assert.match(readProject(dir).diagnostic!.message, /no "pebble" section/);
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"x","pebble":{"targetPlatforms":["emery"]}}');
    assert.deepEqual(readProject(dir).project?.targetPlatforms, ['emery']);
    const share = await runWithRuntime(managedRuntime(), async () => readProject('\\\\server\\share\\p'));
    assert.match(share.diagnostic!.message, /Windows drive/);
    fs.rmSync(dir, { recursive: true });
});

test('summarizeBuildFailure reports the first compiler error', () => {
    const out = '\x1b[01;31m../src/c/main.c:5:3: error: unknown type name \'foo\'\x1b[0m\n../src/c/main.c:9:1: error: x\nBuild failed';
    const d = summarizeBuildFailure(out, 1);
    assert.match(d.message, /2 compiler errors\. First: src\/c\/main\.c:5:3: error: unknown type name 'foo'/);
    assert.equal(stripAnsi('\x1b[32mok\x1b[0m'), 'ok');
});

test('parseCompilerProblems maps paths and drops per-platform duplicates', () => runWithRuntime(managedRuntime(), async () => {
    const w = path.win32.join;
    const dir = w('C:/', 'proj', 'my app');
    const out = [
        '../src/c/main.c:5:3: error: unknown type name \'foo\'',
        '../src/c/main.c:5:3: error: unknown type name \'foo\'', // second platform
        '/mnt/d/other/x.c:2:1: warning: unused variable \'y\'',
        '/home/pebble/.local/share/pebble-sdk/SDKs/4.44/sdk-core/pebble/emery/include/pebble.h:10:2: note: declared here',
        'Waf: Leaving directory',
    ].join('\n');
    assert.deepEqual(parseCompilerProblems(out, dir), [
        { file: w(dir, 'src', 'c', 'main.c'), line: 5, column: 3, severity: 'error', message: 'unknown type name \'foo\'' },
        { file: w('D:/', 'other', 'x.c'), line: 2, column: 1, severity: 'warning', message: 'unused variable \'y\'' },
        {
            file: ['', '', 'wsl.localhost', 'Pebble-Dev', 'home', 'pebble', '.local', 'share', 'pebble-sdk', 'SDKs', '4.44', 'sdk-core', 'pebble', 'emery', 'include', 'pebble.h'].join(path.win32.sep),
            line: 10, column: 2, severity: 'info', message: 'declared here',
        },
    ]);
}));

/** Starts of an emulator: each ends with the next of `results`, or hangs until it is cancelled. */
class BootingWorkflow extends PebbleWorkflow {
    logs = '';
    starts = 0;
    cleaned = 0;
    left: string[] = [];
    constructor(readonly results: (Partial<WslResult> | 'hangs')[]) { super({ onOutput: (_channel, text) => { this.logs += text; }, onState: () => undefined }); this.bootCheckMs = 5; }
    begin(): Promise<WslResult & { portLost?: boolean }> { return (this as unknown as { startWithRetry(...a: unknown[]): Promise<WslResult> }).startWithRetry('aplite', 11, ['emu-time-format'], []); }
    protected override startTool(): WslProcess {
        const next = this.results[this.starts++];
        const end = (r: Partial<WslResult>): WslResult => ({ commandLine: [], exitCode: 0, stdout: '', stderr: '', timedOut: false, cancelled: false, truncated: false, durationMs: 1, ...r });
        if (next !== 'hangs') { return { result: Promise.resolve(end(next)), kill: () => undefined } as WslProcess; }
        let cancel = () => undefined as void;
        const result = new Promise<WslResult>(resolve => { cancel = () => resolve(end({ exitCode: null, cancelled: true })); });
        return { result, kill: () => cancel() } as WslProcess;
    }
    protected override async phoneSimulatorLost(): Promise<boolean> { return this.results[this.starts - 1] === 'hangs'; }
    protected override async stopLaunched(): Promise<string[]> { this.cleaned++; return this.left; }
}

test('an emulator whose port another program took is started once more', async () => {
    const taken = { exitCode: 1, stderr: 'qemu-pebble: -gdb tcp:127.0.0.1:47295: Failed to find an available port: Address already in use' };
    for (const first of [taken, 'hangs'] as const) {
        const wf = new BootingWorkflow([first, {}]);
        assert.equal((await wf.begin()).exitCode, 0);
        assert.deepEqual([wf.starts, wf.cleaned], [2, 1], 'what the first start launched is stopped');
        assert.match(wf.logs, /another program took a network port .* aplite emulator; starting it again/);
    }
    const twice = new BootingWorkflow([taken, taken, {}]);
    assert.equal((await twice.begin()).exitCode, 1);
    assert.equal(twice.starts, 2, 'only once more');
    const other = new BootingWorkflow([{ exitCode: 1, stderr: 'No SDK installed.' }]);
    assert.equal((await other.begin()).exitCode, 1);
    assert.equal(other.starts, 1, 'another failure is reported at once');
    const stuck = new BootingWorkflow([taken, {}]);
    stuck.left = ['1 qemu-pebble'];
    assert.equal((await stuck.begin()).exitCode, 1);
    assert.equal(stuck.starts, 1, 'not beside what could not be stopped');
});

/** A workflow whose process calls are recorded instead of run (no WSL). */
class RecordingWorkflow extends PebbleWorkflow {
    killed: (Platform | 'all' | undefined)[] = [];
    shutdownKills: { processes: string[]; displays: number[] }[] = [];
    relayed: number[][] = [];
    failRelays = 0;
    logs = '';
    /** pebble-tool's live record of emulators that are not this workflow's. */
    foreign: string[] = [];
    /** What the start on each VNC display launched. */
    launchedOn = new Map<number, string[]>();
    /** Every emulator process of the user. */
    live: string[] = [];
    killedProcesses: string[][] = [];
    /** killProcesses throws after recording: the test ends the Run there. */
    stopAfterKill = false;
    constructor() { super({ onOutput: (_channel, text) => { this.logs += text; }, onState: () => undefined }); }
    setOperation(operation: 'building' | 'installing' | 'none'): void { this._state = { ...this._state, operation }; }
    setLaunched(platform: Platform, vnc: number): void { this.launched.set(platform, vnc); }
    showPlatform(platform: Platform): void { this.active = platform; }
    /** An open settings page whose answers are recorded. */
    openPage(id: string, sent: unknown[]): void {
        this.config = { abort: new AbortController(), device: 'emery-1', session: { id, respond: async (r: unknown) => { sent.push(r); }, close: () => undefined } as unknown as AppConfigSession };
    }
    kill(target?: Platform | 'all'): Promise<OperationResult> { return this.doKillEmulator(target); }
    cleanUpStart(platform: Platform): Promise<string[]> { return this.stopLaunched(platform, true); }
    addEmulator(platform: Platform): void {
        const e = { id: `${platform}-1`, runtime: 'pebble@Pebble-Dev', platform, sdk: '4.44', processes: [], display: { vnc: 11, wsPort: 1 }, phoneConnected: true, timeFormat: '24h' };
        (this.emulators as Map<Platform, unknown>).set(platform, e);
        this.active = platform;
    }
    protected override killEmulator(target?: Platform | 'all'): Promise<OperationResult> { this.killed.push(target); return Promise.resolve({ ok: true, diagnostics: [] }); }
    protected override async shutdownKill(processes: string[], displays: number[]): Promise<void> { this.shutdownKills.push({ processes, displays }); }
    protected override async linuxFixtures(): Promise<string> { return '/fixtures.json'; }
    protected override async recordedProcesses(): Promise<string[]> { return this.foreign; }
    protected override async launchedProcesses(vnc: number): Promise<string[]> { return this.launchedOn.get(vnc) ?? []; }
    protected override async emulatorProcesses(): Promise<string[]> { return this.live; }
    protected override async killProcesses(processes: string[]): Promise<string[]> {
        this.killedProcesses.push(processes);
        this.live = this.live.filter(p => !processes.includes(p));
        if (this.stopAfterKill) { throw new Error('test ends here'); }
        return [];
    }
    protected override async reportRunFailure(_stage: string, _platform: Platform, failure: OperationResult): Promise<OperationResult> { return failure; }
    protected override async relay(_e: unknown, packets: (QemuPacket | Uint8Array)[]): Promise<void> {
        if (this.failRelays > 0) { this.failRelays--; throw new Error('pypkjs went away'); }
        this.relayed.push((packets as QemuPacket[]).flatMap(p => p.data));
    }
}

class StorageWorkflow extends RecordingWorkflow {
    actions: string[] = [];
    answer: string | Error = '';
    prepare(...platforms: string[]): Promise<void> { return this.cleanStorage(platforms); }
    started(platform: string, works: boolean): Promise<void> { return this.storageStarted(platform, works); }
    explain(platform: Platform): Promise<OperationResult> { return this.explainInstall(platform, { ok: false, diagnostics: [{ severity: 'error', message: 'Install failed (exit 1): App install failed.' }] }); }
    protected override async storage(action: StorageAction, platforms: string[]): Promise<StorageReport[]> {
        this.actions.push([action, ...platforms].join(' '));
        if (this.answer instanceof Error) { throw this.answer; }
        return parseStorage(this.answer);
    }
}

test('the storage is cleaned before a start, and its backup goes when the emulator answered', async () => {
    const wf = new StorageWorkflow();
    wf.answer = 'emery ok 3000 5264';
    await wf.prepare('emery');
    await wf.started('emery', true);
    assert.deepEqual(wf.actions, ['clean emery'], 'nothing was cleaned, so nothing is left to do');
    assert.equal(wf.logs, '');
    wf.answer = 'emery cleaned 16 5264 4240';
    await wf.prepare('emery');
    assert.equal(wf.logs, '[freed 17 MB of deleted apps in the storage of the emery emulator]\n');
    wf.answer = 'emery done';
    await wf.started('emery', true);
    await wf.started('emery', true);
    assert.deepEqual(wf.actions, ['clean emery', 'clean emery', 'done emery']);
});

test('an emulator that does not start gets its storage back and is not cleaned again; a failed cleaning is only logged', async () => {
    const wf = new StorageWorkflow();
    wf.answer = 'emery cleaned 16 5264 4240';
    await wf.prepare('emery');
    wf.answer = 'emery undone';
    await wf.started('emery', false);
    await wf.prepare('emery');
    assert.deepEqual(wf.actions, ['clean emery', 'undo emery']);
    wf.answer = new Error('no Python');
    await wf.prepare('flint');
    assert.match(wf.logs, /not checked: no Python/);
});

test('a failed install says so when the storage of the emulator is full', async () => {
    const wf = new StorageWorkflow();
    wf.answer = 'emery ok 16 5264';
    const full = await wf.explain('emery');
    assert.equal(full.storageFull, 'emery');
    assert.match(full.diagnostics[0].message, /storage of the emery emulator is full/);
    assert.match(full.diagnostics[0].action!, /Restart Emulator.*all emulators/);
    for (const other of ['emery ok 2000 5264', 'emery error ValueError unexpected size', new Error('no Python')]) {
        wf.answer = other;
        assert.deepEqual((await wf.explain('emery')).diagnostics.map(d => d.message), ['Install failed (exit 1): App install failed.']);
    }
});

test('Stop during a build, with no emulator of this window, stops no emulator', async () => {
    const wf = new RecordingWorkflow();
    wf.setOperation('building');
    assert.deepEqual(await wf.stop(), { ok: true, diagnostics: [] });
    assert.deepEqual(wf.killed, []);
    // With one of its own shown, Stop still stops that one.
    wf.addEmulator('basalt');
    await wf.stop();
    assert.deepEqual(wf.killed, ['basalt']);
});

test('closing the IDE stops only what this workflow started, also a start that is not its emulator yet', async () => {
    const building = new RecordingWorkflow();
    building.setOperation('building');
    await building.dispose(100);
    assert.deepEqual(building.shutdownKills, [{ processes: [], displays: [] }]);
    const installing = new RecordingWorkflow();
    installing.setOperation('installing');
    installing.setLaunched('emery', 12);
    await installing.dispose(100);
    assert.deepEqual(installing.shutdownKills, [{ processes: [], displays: [12] }]);
});

test('idle, with no emulator of its own, Stop is the answer to an emulator left from an earlier session', async () => {
    // A failed first start leaves its platform shown without an emulator.
    const wf = new RecordingWorkflow();
    wf.showPlatform('emery');
    await wf.stop();
    assert.deepEqual(wf.killed, [undefined]);
    wf.addEmulator('basalt');
    await wf.stop();
    assert.deepEqual(wf.killed, [undefined, 'basalt']);
});

test('Run asks before it stops an emulator of its platform that this window did not start', async () => {
    const wf = new RecordingWorkflow();
    wf.foreign = ['7 qemu-pebble', '8 pypkjs'];
    const asked = await wf.startEmulator('emery');
    assert.equal(asked.ok, false);
    assert.deepEqual(asked.foreignEmulator, { platform: 'emery', processes: ['7 qemu-pebble', '8 pypkjs'] });
    assert.deepEqual(wf.killedProcesses, []);
    assert.equal(wf.state.operation, 'none');
    // The user agreed: that emulator is stopped (the test ends the Run there).
    wf.stopAfterKill = true;
    const agreed = await wf.startEmulator('emery', { replaceForeign: true });
    assert.equal(agreed.foreignEmulator, undefined);
    assert.deepEqual(wf.killedProcesses, [['7 qemu-pebble', '8 pypkjs']]);
});

test('Stop of a platform stops what its cancelled start launched, and no other emulator', async () => {
    const wf = new RecordingWorkflow();
    wf.live = ['5 qemu-pebble', '6 pypkjs', '9 qemu-pebble', '10 pypkjs'];
    wf.launchedOn.set(12, ['5 qemu-pebble', '6 pypkjs']);
    wf.setLaunched('emery', 12);
    assert.deepEqual(await wf.kill('emery'), { ok: true, diagnostics: [] });
    assert.deepEqual(wf.killedProcesses, [['5 qemu-pebble', '6 pypkjs']]);
    // Nothing of this window left for it: the other emulators keep running (no pebble kill).
    assert.deepEqual(await wf.kill('emery'), { ok: true, diagnostics: [] });
    assert.deepEqual(wf.killedProcesses, [['5 qemu-pebble', '6 pypkjs']]);
    assert.deepEqual(wf.live, ['9 qemu-pebble', '10 pypkjs']);
});

test('a start without a pebble-tool record: what it launched is stopped, the rest only logged', async () => {
    const wf = new RecordingWorkflow();
    wf.live = ['5 qemu-pebble', '9 qemu-pebble'];
    wf.launchedOn.set(12, ['5 qemu-pebble']);
    wf.setLaunched('basalt', 12);
    assert.deepEqual(await wf.cleanUpStart('basalt'), []);
    assert.deepEqual(wf.killedProcesses, [['5 qemu-pebble']]);
    assert.match(wf.logs, /stopped what this start of the basalt emulator launched: 5 qemu-pebble; left running, not shown to be started here: 9 qemu-pebble/);
    // Its QEMU cannot be found: nothing is stopped.
    const unknown = new RecordingWorkflow();
    unknown.live = ['9 qemu-pebble'];
    unknown.setLaunched('basalt', 13);
    await unknown.cleanUpStart('basalt');
    assert.deepEqual(unknown.killedProcesses, []);
    assert.match(unknown.logs, /no process of this start of the basalt emulator was found; left running, not shown to be started here: 9 qemu-pebble/);
});

test('launchedOnDisplay finds the QEMU of one display and the pypkjs connected to it', () => {
    const qemu = (pid: number, vnc: number, port: number, host = '127.0.0.1') => ({
        id: `${pid} qemu-pebble`,
        command: `qemu-pebble -rtc base=localtime -serial null -serial tcp:${host}:${port},server,nowait -serial tcp:${host}:${port + 1},server,nowait -pflash x.bin -L /bios -vnc 127.0.0.1:${vnc}`,
    });
    const pypkjs = (pid: number, port: number) => ({ id: `${pid} pypkjs`, command: `/home/pebble/python -m pypkjs --qemu localhost:${port} --port 4000 --persist /p` });
    const list = [qemu(5, 12, 40000), pypkjs(6, 40000), qemu(9, 1, 41000, ''), pypkjs(10, 41000), qemu(11, 120, 42000), pypkjs(14, 400001)];
    assert.deepEqual(launchedOnDisplay(list, 12), ['5 qemu-pebble', '6 pypkjs']);
    assert.deepEqual(launchedOnDisplay(list, 13), []);
    assert.deepEqual(launchedOnDisplay(list, 1), ['9 qemu-pebble', '10 pypkjs'], 'and one that pebble-tool opened on every interface');
});

test('the QEMU wrapper keeps the emulator\'s ports on loopback', { skip: process.platform === 'win32' && 'needs /bin/sh' }, () => {
    const dir = tmp();
    try {
        const wrapper = path.join(dir, 'qemu-vnc.sh');
        fs.writeFileSync(wrapper, QEMU_VNC_WRAPPER);
        fs.writeFileSync(path.join(dir, 'qemu-pebble'), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
        const run = (...args: string[]) => execFileSync('/bin/sh', [wrapper, ...args], { encoding: 'utf8', env: { PATH: `${dir}:/usr/bin:/bin`, PEBBLE_WORKBENCH_VNC: '127.0.0.1:12' } }).trimEnd().split('\n');
        const ports = (host: string) => ['-serial', 'null', '-serial', `tcp:${host}:4001,server=on,wait=off`, '-serial', `tcp:${host}:4002,server=on,wait=off`,
            '-kernel', '/a b/tcp::x.bin', '-gdb', `tcp:${host}:4003,server,nowait`, '-monitor', `tcp:${host}:4004,server,nowait`, '-machine', 'pebble-emery'];
        const shown = ['-L', `${dir}/../lib/pc-bios`, '-vnc', '127.0.0.1:12'];
        assert.deepEqual(run(...ports(''), '-audio', 'driver=sdl,id=audio0', '-display', 'sdl,show-cursor=on'), [...ports('127.0.0.1'), '-audio', 'driver=none,id=audio0', ...shown]);
        assert.deepEqual(run(...ports('127.0.0.1')), [...ports('127.0.0.1'), ...shown], 'an address that is given stays');
        assert.deepEqual(run('--version'), ['--version']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the buttons a window holds are let go when it goes away', async () => {
    const sent: [EmulatorCommand, string | undefined][] = [];
    const workflow = {
        state: { operation: 'none', emulatorRunning: true, activeEmulator: 'emery-1' } as WorkflowState,
        emulatorCommand: async (command: EmulatorCommand, emulator?: string): Promise<OperationResult> => { sent.push([command, emulator]); return { ok: true, diagnostics: [] }; },
    };
    const window = new WindowButtons(workflow);
    await window.command({ kind: 'button', button: 'select', action: 'down' });
    await window.command({ kind: 'button', button: 'up', action: 'down' }, 'basalt-2');
    await window.command({ kind: 'button', button: 'select', action: 'up' });
    await window.command({ kind: 'button', button: 'back' });
    sent.length = 0;
    await window.releaseAll();
    assert.deepEqual(sent, [[{ kind: 'button', button: 'up', action: 'up' }, 'basalt-2']]);
    sent.length = 0;
    await window.releaseAll();
    assert.deepEqual(sent, []);
});

test('a button release that did not reach the emulator is sent again', async () => {
    const wf = new RecordingWorkflow();
    wf.addEmulator('emery');
    assert.equal((await wf.emulatorCommand({ kind: 'button', button: 'down', action: 'down' })).ok, true);
    wf.failRelays = 1;
    assert.equal((await wf.emulatorCommand({ kind: 'button', button: 'down', action: 'up' })).ok, false);
    await new Promise(resolve => setTimeout(resolve, 800));
    // Down (mask 8), then the retried release (no button held).
    assert.deepEqual(wf.relayed, [[8], [0]]);
});

test('the location control takes numbers only', async () => {
    const wf = new RecordingWorkflow();
    wf.addEmulator('emery');
    const r = await wf.emulatorCommand({ kind: 'location', latitude: '0x10' as unknown as number, longitude: 0 });
    assert.equal(r.ok, false);
    assert.match(r.diagnostics[0].message, /Latitude must be/);
});

test('a settings page answer that is not text is not sent', async () => {
    const wf = new RecordingWorkflow();
    const sent: unknown[] = [];
    wf.openPage('page-1', sent);
    for (const response of [[1, 2, 3], 0, { a: 1 }]) {
        const r = await wf.closeAppConfig('page-1', response as unknown as string);
        assert.equal(r.ok, false);
        assert.match(r.diagnostics[0].message, /must be text/);
    }
    assert.deepEqual(sent, []);
    assert.deepEqual(await wf.closeAppConfig('page-1', '{"a":1}'), { ok: true, diagnostics: [] });
    assert.deepEqual(sent, ['{"a":1}']);
});
