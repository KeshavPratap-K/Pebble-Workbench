import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { InstalledApp } from './app-config.js';
import { CrashReport } from './crash.js';
import { EmulatorProcess, OperationResult, PebbleWorkflow, Platform, WorkflowEvents, WorkflowState } from './pebble.js';
import { SharedWork, folderKey } from './shared-work.js';
import { WatchDeployment, WatchEvents, WatchState } from './watch.js';
import { WindowEvents, WorkbenchWindow, WorkbenchWindows } from './windows.js';
import type { WslProcess, WslResult, WslRunOptions } from './wsl.js';
import { tempFolder } from './temp-test-support.js';

// Two IDE windows on one runtime, without WSL: `World` holds the processes that would run in it.

const tick = () => new Promise(resolve => setTimeout(resolve, 5));
const until = async (what: string, done: () => boolean) => {
    for (let i = 0; i < 400; i++) { if (done()) { return; } await tick(); }
    assert.fail(`not reached: ${what}`);
};
const OK: OperationResult = { ok: true, diagnostics: [] };

class World {
    pid = 100;
    live: EmulatorProcess[] = [];
    /** Starts running now, and the most at once: pebble-tool must never start two. */
    starting = 0;
    mostStarting = 0;
    pebbleKills = 0;
    /** While set, a start waits for it. */
    gate: Promise<void> | undefined;
    refreshed: string[] = [];
}

/** A process that ends when the test says so or when it is killed. */
function fakeProcess(options: WslRunOptions = {}): WslProcess & { finish(exitCode?: number): void; say(text: string): void } {
    let resolve!: (r: WslResult) => void;
    const result = new Promise<WslResult>(r => { resolve = r; });
    const end = (exitCode: number | null, cancelled: boolean) => resolve({ commandLine: [], exitCode, stdout: '', stderr: '', timedOut: false, cancelled, truncated: false, durationMs: 1 });
    return { result, kill: () => end(null, true), finish: (code = 0) => end(code, false), say: text => options.onOutput?.(text, 'stdout') };
}

class FakeWorkflow extends PebbleWorkflow {
    building: ReturnType<typeof fakeProcess> | undefined;
    refresh: Promise<void> | undefined;
    constructor(events: WorkflowEvents, shared: SharedWork, readonly world: World) { super(events, shared); }
    forgetBuild(): void { this.building = undefined; }
    logStream(platform: Platform) { return this.emulators.get(platform)!.logs as ReturnType<typeof fakeProcess>; }
    protected override async doBuild(projectDir: string): Promise<OperationResult> {
        this.events.onOutput('build', `building ${path.basename(projectDir)}\n`);
        const proc = this.current = this.building = fakeProcess();
        const r = await proc.result;
        this.current = undefined;
        return r.cancelled ? { ok: false, diagnostics: [{ severity: 'info', message: 'Build cancelled.' }] } : { ...OK, projectDir, pbw: path.join(projectDir, 'build', 'app.pbw') };
    }
    protected override async updateCompileCommands(projectDir: string) { this.world.refreshed.push(projectDir); await this.refresh; return []; }
    /** The pebble commands started for the emulators, newest last; they run until the test ends them. */
    readonly tools: { args: string[]; proc: ReturnType<typeof fakeProcess>; killed: boolean }[] = [];
    protected override startTool(args: string[], options: WslRunOptions = {}): WslProcess {
        const proc = fakeProcess(options), tool = { args, proc, killed: false };
        this.tools.push(tool);
        return { result: proc.result, kill: () => { tool.killed = true; proc.kill(); } };
    }
    /** Work on compile_commands.json that the next operation waits for. */
    set waitFor(work: Promise<void>) { this.cppQueue = work; }
    protected override async linuxPath(file: string) { return file; }
    protected override async linuxFixtures() { return '/fixtures.json'; }
    protected override async clearStaleState() { /* no file */ }
    protected override async recordedProcesses() { return []; }
    protected override async replaceReason(platform: Platform) { return this.emulators.has(platform) ? undefined : 'none runs'; }
    protected override async ownedAlive() { return true; }
    protected override async listProcesses() { return this.world.live; }
    protected override async killAll() { this.world.pebbleKills++; this.world.live = []; return OK; }
    protected override async killProcesses(processes: string[]) { this.world.live = this.world.live.filter(p => !processes.includes(p.id)); return []; }
    protected override async boot(platform: Platform) {
        const { world } = this;
        world.mostStarting = Math.max(world.mostStarting, ++world.starting);
        try {
            await tick();
            await world.gate;
            if (this.stopRequested) { return { failure: { ok: false, diagnostics: [{ severity: 'info' as const, message: 'Run cancelled.' }] } }; }
            const processes = [`${++world.pid} qemu-pebble`, `${++world.pid} pypkjs`];
            world.live = [...world.live, ...processes.map(id => ({ id, command: id }))];
            const emulator = { id: `${platform}-${++this.nextId}`, runtime: 'test', platform, sdk: '4.44', processes, display: { vnc: world.pid, wsPort: 1 }, phoneConnected: true, timeFormat: this.timeFormat };
            this.emulators.set(platform, emulator);
            this.setState({});
            return { emulator };
        } finally { world.starting--; }
    }
    protected override async install(e: Parameters<PebbleWorkflow['install']>[0], _pbw: string, _fixtures: string, app: InstalledApp | undefined) {
        e.app = app;
        const output = this.logOutput(e.platform), crashes = this.watchCrashes(e, output);
        e.logs = fakeProcess({ onOutput: text => { output(text); crashes.push(text); } });
        return OK;
    }
    protected override followLogs(e: Parameters<PebbleWorkflow['followLogs']>[0]) { e.logs = fakeProcess({ onOutput: this.logOutput(e.platform) }); }
}

class FakeWatch extends WatchDeployment {
    readonly processes: ReturnType<typeof fakeProcess>[] = [];
    protected override start(_args: string[], options: WslRunOptions): WslProcess {
        const proc = fakeProcess(options);
        this.processes.push(proc);
        return proc;
    }
}

class Client implements WindowEvents {
    text = { build: '', logs: '', watch: '' };
    state: WorkflowState | undefined;
    watch: WatchState | undefined;
    onOutput(channel: 'build' | 'logs' | 'watch', text: string): void { this.text[channel] += text; }
    onState(state: WorkflowState): void { this.state = state; }
    onWatchState(state: WatchState): void { this.watch = state; }
    crashes: string[] = [];
    onCrash(report: CrashReport): void { this.crashes.push(report.message); }
}

type Win = WorkbenchWindow<Client> & { workflow: FakeWorkflow; watch: FakeWatch; seen: Client };
function setup(graceMs = 30_000) {
    const world = new World();
    const windows = new WorkbenchWindows<Client>(graceMs, (events, shared) => new FakeWorkflow(events, shared, world), (events: WatchEvents) => new FakeWatch(events));
    const open = (id: string) => { const seen = new Client(); return Object.assign(windows.attach(id, seen), { seen }) as Win; };
    const root = tempFolder('pebble windows ');
    const project = (name: string) => {
        const dir = path.join(root, name);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, pebble: { uuid: '5b2c8d8e-6c43-4d0b-9f5e-3a7d1c0f4b21', targetPlatforms: ['basalt', 'emery', 'flint'] } }));
        return dir;
    };
    /** A Run through the build to the end. */
    const run = async (w: Win, dir: string, platform: Platform, options = {}) => {
        w.workflow.forgetBuild();
        const done = w.workflow.run(dir, platform, options);
        await until('the build', () => !!w.workflow.building || w.workflow.state.operation === 'none');
        w.workflow.building?.finish();
        return done;
    };
    return { world, windows, a: open('window-a'), b: open('window-b'), open, project, run };
}
const platforms = (w: Win) => w.workflow.state.emulators!.map(e => e.platform);
const message = (r: OperationResult) => r.diagnostics.map(d => d.message).join(' ');

test('two windows build and run different projects at once, each with its own state and output', async () => {
    const { world, a, b, project, run } = setup();
    const [ra, rb] = await Promise.all([run(a, project('one'), 'emery'), run(b, project('two'), 'basalt')]);
    assert.deepEqual([ra.ok, rb.ok], [true, true]);
    assert.equal(world.mostStarting, 1, 'pebble-tool never starts two emulators at once');
    assert.deepEqual([platforms(a), platforms(b)], [['emery'], ['basalt']]);
    assert.deepEqual([a.seen.state!.app?.name, b.seen.state!.app?.name], ['one', 'two']);
    assert.equal(a.seen.text.build, 'building one\n');
    assert.equal(b.seen.text.build, 'building two\n');
    b.workflow.logStream('basalt').say('hello from two\n');
    assert.match(b.seen.text.logs, /hello from two/);
    assert.doesNotMatch(a.seen.text.logs, /hello from two|basalt/);
    // A crash is explained and reported only in the window whose emulator logged it.
    b.workflow.logStream('basalt').say('[06:53:31] ault_handling.c:93> App fault! {c4a5e001-7b1d-4c55-9a53-2f0e6d1b8a90} PC: 0x1bc LR: 0x1dd\n');
    await until('the crash', () => b.seen.crashes.length === 1);
    assert.match(b.seen.text.logs, /\[crash\] The app \{c4a5e001/);
    assert.deepEqual(a.seen.crashes, []);
    assert.doesNotMatch(a.seen.text.logs, /crash/);
    // Stop in one: the other keeps running and logging.
    assert.equal((await a.workflow.stop()).ok, true);
    assert.deepEqual([platforms(a), platforms(b)], [[], ['basalt']]);
    assert.equal(world.live.length, 2);
    b.workflow.logStream('basalt').say('still here\n');
    assert.match(b.seen.text.logs, /still here/);
});

test('Stop and Cancel Build end only the operation of their own window', async () => {
    const { a, b, project } = setup();
    const one = a.workflow.build(project('one')), two = b.workflow.build(project('two'));
    await until('both builds', () => !!a.workflow.building && !!b.workflow.building);
    b.workflow.cancelBuild();
    assert.match(message(await two), /cancelled/);
    assert.equal(a.workflow.state.operation, 'building');
    assert.equal(b.seen.state!.operation, 'none');
    await b.workflow.stop();
    assert.equal(a.workflow.state.operation, 'building');
    a.workflow.building!.finish();
    assert.equal((await one).ok, true);
});

test('Stop, Cancel Build and Cancel of a version change also count while the operation still waits to begin', async () => {
    const { a, project } = setup();
    const dir = project('one');
    for (const [begin, cancel] of [
        [() => a.workflow.build(dir), () => a.workflow.cancelBuild()],
        [() => a.workflow.run(dir, 'emery'), () => { void a.workflow.stop(); }],
        [() => a.workflow.versionChange(async () => { throw new Error('must not start'); }), () => a.workflow.cancelVersionChange()],
    ] as const) {
        let release!: () => void;
        a.workflow.waitFor = new Promise<void>(resolve => { release = resolve; });
        const done = begin();
        cancel();
        release();
        const r = await done;
        assert.deepEqual([r.ok, message(r)], [false, 'Cancelled.']);
        assert.equal(a.workflow.building, undefined);
    }
    // The next one is not cancelled.
    const next = a.workflow.build(dir);
    await until('the build', () => !!a.workflow.building);
    a.workflow.building!.finish();
    assert.equal((await next).ok, true);
});

test('Stop after the compiler ended does not stop the emulator of another window', async () => {
    const { a, b, project, run } = setup();
    await run(b, project('two'), 'emery');
    const done = a.workflow.run(project('one'), 'emery', { replaceForeign: true });
    await until('the build', () => !!a.workflow.building);
    a.workflow.building!.finish();
    void a.workflow.stop();
    assert.match(message(await done), /Run cancelled/);
    assert.deepEqual(platforms(b), ['emery']);
});

test('Stop and closing the window end a dictation reply that is still connecting', async () => {
    const { a, project, run } = setup();
    for (const end of [() => a.workflow.stop(), () => a.workflow.dispose()]) {
        await run(a, project('one'), 'emery');
        const reply = a.workflow.emulatorCommand({ kind: 'dictation', reply: { text: 'hi' } });
        const count = a.workflow.tools.length;
        await until('pebble transcribe', () => a.workflow.tools.length > count);
        const ended = end();
        await until('its end', () => a.workflow.tools.at(-1)!.killed);
        await ended;
        assert.equal((await reply).ok, false);
    }
});

test('Stop while another window starts an emulator cancels the waiting Run at once', async () => {
    const { world, a, b } = setup();
    let open!: () => void;
    world.gate = new Promise(resolve => { open = resolve; });
    const first = a.workflow.startEmulator('emery');
    await until('the first start', () => world.starting === 1);
    const second = b.workflow.startEmulator('basalt');
    await until('the wait', () => /waiting: another Workbench window/.test(b.seen.text.logs));
    await b.workflow.stop();
    assert.match(message(await second), /cancelled/);
    assert.equal(world.starting, 1, 'the other start goes on');
    open();
    assert.equal((await first).ok, true);
    assert.deepEqual([platforms(a), platforms(b)], [['emery'], []]);
});

test('closing or reloading a window stops only its own work; a reload starts empty', async () => {
    const { world, windows, a, b, open, project, run } = setup();
    await run(a, project('one'), 'emery');
    await run(b, project('two'), 'basalt');
    b.workflow.forgetBuild();
    const building = b.workflow.build(project('three'));
    await until('the build', () => !!b.workflow.building);
    await windows.close(a);
    windows.detach(a, a.seen);
    assert.deepEqual([platforms(a), platforms(b), b.workflow.state.operation], [[], ['basalt'], 'building']);
    assert.equal(world.live.length, 2);
    await until('the window is forgotten', () => windows.clients.length === 1 && windows.shared.workflows.size === 1);
    const again = open('window-a2');
    assert.deepEqual([again.workflow.state.operation, platforms(again)], ['none', []]);
    b.workflow.building!.finish();
    assert.equal((await building).ok, true);
    // The last ones: nothing is left.
    await Promise.all([windows.close(b), windows.close(again)]);
    assert.equal(world.live.length, 0);
});

test('a window whose connection dropped gets its work back; one that stays away is ended', async () => {
    const { world, windows, a, b, project, run } = setup(150);
    await run(a, project('one'), 'emery');
    await run(b, project('two'), 'basalt');
    windows.detach(a, a.seen);
    const back = new Client();
    assert.equal(windows.attach('window-a', back), a);
    assert.deepEqual(back.state!.emulators!.map(e => e.platform), ['emery']);
    // The old connection's end may be noticed late.
    windows.detach(a, a.seen);
    assert.equal(a.client, back);
    a.workflow.logStream('emery').say('after the drop\n');
    assert.match(back.text.logs, /after the drop/);
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.deepEqual(platforms(a), ['emery'], 'the time limit ended with the reconnect');
    windows.detach(a, back);
    await until('the lost window is ended', () => windows.shared.workflows.size === 1);
    assert.deepEqual([platforms(a), platforms(b), world.live.length], [[], ['basalt'], 2]);
});

test('an emulator of another window is only stopped when the user agrees, and that window then shows it gone', async () => {
    const { world, a, b, project, run } = setup();
    await run(a, project('one'), 'emery');
    const before = [...world.live];
    const asked = await run(b, project('two'), 'emery');
    assert.equal(asked.ok, false);
    assert.deepEqual(asked.foreignEmulator, { platform: 'emery', processes: before.map(p => p.id), otherWindow: { project: 'one' } });
    assert.deepEqual([world.live, platforms(a), platforms(b)], [before, ['emery'], []]);
    assert.equal((await run(b, project('two'), 'emery', { replaceForeign: true })).ok, true);
    assert.deepEqual([platforms(a), platforms(b), world.live.length], [[], ['emery'], 2]);
    assert.equal(a.seen.state!.emulatorRunning, false);
    assert.match(a.seen.text.logs, /emery emulator is stopped: another Workbench window/);
    assert.equal((await a.workflow.startEmulator('emery')).foreignEmulator?.otherWindow?.project, 'two');
});

test('of two windows that start the same platform at once, the second one asks; agreeing cancels the first', async () => {
    const { world, a, b } = setup();
    let open!: () => void;
    world.gate = new Promise(resolve => { open = resolve; });
    const first = a.workflow.startEmulator('flint');
    const second = await b.workflow.startEmulator('flint');
    assert.ok(second.foreignEmulator?.otherWindow);
    const agreed = b.workflow.startEmulator('flint', { replaceForeign: true });
    await tick();
    open();
    assert.match(message(await first), /cancelled/);
    assert.equal((await agreed).ok, true);
    assert.deepEqual([platforms(a), platforms(b), world.live.length, world.mostStarting], [[], ['flint'], 2, 1]);
});

test('one folder is built by one window at a time, however its path is written', async () => {
    const { world, a, b, project } = setup();
    const dir = project('Shared');
    // Only Windows ignores the case.
    const other = process.platform === 'win32' ? dir.toUpperCase() : dir + path.sep;
    assert.equal(folderKey(other), folderKey(dir + path.sep));
    const build = a.workflow.build(dir);
    await until('the build', () => !!a.workflow.building);
    for (const refused of [await b.workflow.build(other), await b.workflow.clean(dir), await b.workflow.run(dir, 'basalt')]) {
        assert.equal(refused.ok, false);
        assert.match(message(refused), /Another Workbench window is building in this project folder/);
    }
    assert.equal((await b.workflow.refreshCppContext(dir, 'basalt')).ok, true);
    assert.deepEqual(world.refreshed, [], 'the build brings compile_commands.json up to date itself');
    a.workflow.building!.finish();
    await build;
    // A refresh in one window is short: a build of the folder in another waits for it.
    let done!: () => void;
    a.workflow.refresh = new Promise(resolve => { done = resolve; });
    const refresh = a.workflow.refreshCppContext(dir, 'emery');
    await until('the refresh', () => world.refreshed.length === 1);
    const second = b.workflow.build(dir);
    await tick();
    assert.equal(b.workflow.building, undefined);
    done();
    await refresh;
    await until('the build', () => !!b.workflow.building);
    b.workflow.building!.finish();
    assert.equal((await second).ok, true);
});

test('what needs every window idle says which one is busy, and nothing starts beside it', async () => {
    const { windows, a, b, project, run } = setup();
    await run(b, project('two'), 'basalt');
    const never = async () => assert.fail('must not run');
    for (const r of [await a.workflow.versionChange(never), await a.workflow.resetEmulator(), await a.workflow.screenshotAllPlatforms(project('one'))]) {
        assert.equal(r.ok, false);
        assert.match(message(r), /Another Workbench window uses the basalt emulator\. Nothing was changed\./);
    }
    assert.match(windows.runtimeInUse(a)!, /Another Workbench window uses the basalt emulator/);
    assert.match(windows.runtimeInUse(b)!, /^Stop the emulators/);
    await b.workflow.stop();
    b.workflow.forgetBuild();
    const build = b.workflow.build(project('two'));
    await until('the build', () => !!b.workflow.building);
    assert.match(message(await a.workflow.resetEmulator()), /is building \(two\)/);
    b.workflow.cancelBuild();
    await build;
    assert.equal(windows.runtimeInUse(a), undefined);

    // Beside an operation that must be alone, and beside a Runtime Setup, no window starts anything.
    class Alone extends FakeWorkflow {
        hold(body: () => Promise<void>) { return this.guarded('versions', undefined, async () => { await body(); return OK; }, { alone: true }); }
    }
    const c = new Alone({ onOutput: () => undefined, onState: () => undefined }, windows.shared, b.workflow.world);
    let end!: () => void;
    const change = c.hold(() => new Promise(resolve => { end = resolve; }));
    await tick();
    assert.match(message(await b.workflow.build(project('two'))), /changing the SDK or pebble-tool/);
    assert.match(message(await b.workflow.startEmulator('emery')), /changing the SDK or pebble-tool/);
    end();
    await change;
    windows.shared.blocked = () => 'A Runtime Setup is running.';
    assert.match(message(await a.workflow.startEmulator('emery')), /Runtime Setup/);
});

test('an update waits for the work of other windows, but not for their emulators or log streams', async () => {
    const { windows, a, b, project, run } = setup();
    await run(b, project('two'), 'basalt');
    await b.watch.startLogs({ kind: 'phone', address: '192.0.2.1' });
    assert.match(windows.busyElsewhere(a)!, /basalt emulator/);
    assert.equal(windows.unfinishedElsewhere(a), undefined);
    b.watch.stopLogs();
    b.workflow.forgetBuild();
    const build = b.workflow.build(project('two'));
    await until('the build', () => !!b.workflow.building);
    assert.equal(windows.unfinishedElsewhere(a), 'Another Workbench window is building (two).');
    assert.equal(windows.unfinishedElsewhere(b), undefined, 'its own work is the window\'s own check');
    b.workflow.cancelBuild();
    await build;
    assert.equal(windows.unfinishedElsewhere(a), undefined);
    const signIn = b.watch.startSignIn();
    assert.match(windows.unfinishedElsewhere(a)!, /sign-in open/);
    b.watch.cancel();
    await signIn;
    windows.shared.blocked = () => 'A Runtime Setup is running.';
    assert.equal(windows.unfinishedElsewhere(a), 'A Runtime Setup is running.');
});

test('the answer to a leftover emulator never touches the emulators of another window', async () => {
    const { world, a, b } = setup();
    await a.workflow.startEmulator('emery');
    // websockify's own process for the panel that is connected to it.
    const panel = { id: '9 websockify', command: `python -m websockify --heartbeat=30 127.0.0.1:40000 127.0.0.1:${5900 + a.workflow.use.displays[0]}` };
    world.live = [...world.live, panel];
    assert.deepEqual(await b.workflow.findUnattachedEmulator(), []);
    world.live = [...world.live, { id: '10 websockify', command: 'python -m websockify --heartbeat=30 127.0.0.1:40001 127.0.0.1:5999' }];
    assert.deepEqual(await b.workflow.findUnattachedEmulator(), [], 'a websockify without an emulator');
    world.live.pop();
    world.live = [...world.live, { id: '7 qemu-pebble', command: '' }, { id: '8 pypkjs', command: '' }];
    assert.deepEqual(await b.workflow.findUnattachedEmulator(), ['7 qemu-pebble', '8 pypkjs']);
    assert.equal((await b.workflow.stop()).ok, true);
    assert.deepEqual([world.live.length, world.live.includes(panel), world.pebbleKills, platforms(a)], [3, true, 0, ['emery']]);
    // Without emulators in any window, pebble kill as before.
    await a.workflow.stop();
    await b.workflow.stop();
    assert.equal(world.pebbleKills, 1);
});

test('at most four emulators run in all windows together', async () => {
    const { a, b } = setup();
    for (const p of ['aplite', 'basalt'] as const) { assert.equal((await a.workflow.startEmulator(p)).ok, true); }
    for (const p of ['emery', 'flint'] as const) { assert.equal((await b.workflow.startEmulator(p)).ok, true); }
    assert.match(message(await a.workflow.startEmulator('gabbro')), /4 emulators are running already in all Workbench windows together/);
});

test('watch: separate operations, one window per connection, one account', async () => {
    const { windows, a, b } = setup();
    const phone = { kind: 'phone', address: '192.0.2.1' } as const;
    assert.equal((await a.watch.startLogs(phone)).ok, true);
    assert.deepEqual([a.seen.watch!.logs, b.watch.state.logs, b.seen.text.watch], ['waiting', 'off', '']);
    assert.match(message(windows.watchRefusal(b, phone)!), /uses this watch connection \(its log stream\)/);
    assert.equal(windows.watchRefusal(b, { kind: 'phone', address: '192.0.2.2' }), undefined);
    assert.equal(windows.watchRefusal(a, phone), undefined);
    assert.match(message(windows.watchInUse(b)!), /streaming the logs of a watch/);
    b.watch.cancel();
    b.watch.stopLogs();
    assert.equal(a.watch.state.logs, 'waiting');
    a.watch.stopLogs();
    assert.equal(windows.watchInUse(b), undefined);

    const signIn = a.watch.startSignIn();
    assert.match(message(windows.watchRefusal(b, 'signIn')!), /sign-in is open in another/);
    a.watch.cancel();
    await signIn;
    const checked = a.watch.checkAccount();
    a.watch.processes.at(-1)!.finish();
    await checked;
    a.watch.adoptAccount({ state: 'signedOut' });
    assert.deepEqual([b.watch.state.account, b.seen.watch!.account], [{ state: 'signedOut' }, { state: 'signedOut' }]);
});
