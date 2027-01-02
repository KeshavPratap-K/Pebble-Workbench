import { TestContext, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { EmulatorCommand, PLATFORMS, PebbleWorkflow, Platform, WorkflowState } from './pebble.js';
import { CONTENT_SIZES, contentSizeUnavailable, controlUnavailable, defaultContentSize, deviceState, localToUnixSeconds, pcTimeZone, watchTime } from './device.js';
import { QemuPacket, accelPackets, appLaunchMessage, buttonPackets, phoneConnectionPackets, relayToEmulator } from './qemu-relay.js';
import type { WslProcess, WslResult, WslRunOptions } from './wsl.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { forgetContentSizes, rememberContentSize, startContentSize, textSizesPath } from './text-sizes.js';
import { PinForm, SEND_NOTIFICATION, appMessageArgs, pinFromForm, pinFromJson } from './phone.js';
import { LIST_DATA_LOGGING, dictationArgs, micArgs, parseDataLoggingList } from './voice.js';

// No emulator here: validation, capabilities and which session a control belongs to.

test('capabilities and what a disconnected phone makes unavailable', () => {
    for (const p of PLATFORMS) {
        const compass = ['aplite', 'basalt', 'chalk'].includes(p);
        assert.equal(controlUnavailable('compass', p, true) === undefined, compass, p);
        assert.deepEqual(Object.keys(deviceState(p, true, '24h').unavailable), [...compass ? [] : ['compass'], ...p === 'emery' ? [] : ['heartRate'], ...['emery', 'flint', 'gabbro'].includes(p) ? [] : ['steps', 'sleep', 'distance', 'calories', 'activeTime'], ...p === 'chalk' ? ['quickView'] : [],
            ...p === 'aplite' ? ['dictation'] : [], ...['emery', 'flint', 'gabbro'].includes(p) ? ['dataLogDownload'] : ['mic', 'micPermission']], p);
        const frozen = compass || p === 'diorite';
        const off = deviceState(p, false, '24h').unavailable;
        assert.equal(off.bluetooth, undefined, 'the phone can always be connected again');
        assert.equal(off.button, undefined);
        assert.ok(off.settings);
        assert.equal(off.battery !== undefined, frozen, p);
        assert.equal(off.screenshot !== undefined, frozen, p);
    }
});

test('time zone and date conversion', () => {
    const at = (offset: number) => pcTimeZone({ getTimezoneOffset: () => -offset } as Date);
    assert.deepEqual(at(330), { offsetMinutes: 330, tz: 'PCT-05:30' });
    assert.deepEqual(at(-570), { offsetMinutes: -570, tz: 'PCT+09:30' });
    assert.deepEqual(at(0), { offsetMinutes: 0, tz: 'PCT-00:00' });
    assert.equal(localToUnixSeconds('2027-03-14T09:26:05', 330), Date.UTC(2027, 2, 14, 3, 56, 5) / 1000);
    assert.equal(localToUnixSeconds('2027-03-14T09:26', -60), Date.UTC(2027, 2, 14, 10, 26) / 1000);
    for (const bad of ['', '2027-02-31T10:00', '2027-01-01T24:00', '2027-01-01T10:60', '2027-01-01T10:00:61', '1990-01-01T00:00', '2040-01-01T00:00', '10:00:00']) {
        assert.throws(() => localToUnixSeconds(bad, 0), /date/i, bad);
    }
});

test('time in another time zone', () => {
    const utc = (...d: [number, number, number, number, number]) => Date.UTC(...d) / 1000;
    assert.deepEqual(watchTime('2027-01-15T09:30', 'Asia/Tokyo'), { seconds: utc(2027, 0, 15, 0, 30), tz: 'PCT-09:00' });
    assert.deepEqual(watchTime('2027-01-15T09:30', 'America/New_York'), { seconds: utc(2027, 0, 15, 14, 30), tz: 'PCT+05:00' });
    assert.deepEqual(watchTime('2027-07-15T09:30', 'America/New_York'), { seconds: utc(2027, 6, 15, 13, 30), tz: 'PCT+04:00' }, 'summer time');
    assert.deepEqual(watchTime('2027-03-14T01:30', 'America/New_York'), { seconds: utc(2027, 2, 14, 6, 30), tz: 'PCT+05:00' }, 'just before the clocks change');
    assert.deepEqual(watchTime('2027-03-14T03:30', 'America/New_York'), { seconds: utc(2027, 2, 14, 7, 30), tz: 'PCT+04:00' }, 'just after it');
    assert.deepEqual(watchTime(undefined, 'Asia/Kathmandu', 1_800_000_000_000), { seconds: 1_800_000_000, tz: 'PCT-05:45' });
    assert.throws(() => watchTime(undefined, 'Mars/Base'), /Unknown time zone/);
});

test('compass, location and time zone: arguments and validation', async () => {
    const wf = new FakeWorkflow();
    wf.attach('basalt');
    for (const bad of [{ kind: 'compass', heading: 1, calibration: '--help' }, { kind: 'compass', heading: 1 }, { kind: 'datetime', zone: 'Mars/Base' }, { kind: 'location', latitude: undefined }]) {
        assert.equal((await wf.emulatorCommand(bad as never)).ok, false, JSON.stringify(bad));
    }
    assert.equal(wf.commands.length, 0);
    let n = 0;
    for (const [command, args] of [
        [{ kind: 'compass', heading: 7, calibration: 'uncalibrated' }, ['emu-compass', '--heading', '7', '--uncalibrated']],
        [{ kind: 'location', latitude: null }, ['emu-set-location', '--clear']],
        [{ kind: 'datetime', local: '2027-01-15T09:30', zone: 'Asia/Tokyo' }, ['emu-set-time', '1799973000']],
    ] as [EmulatorCommand, string[]][]) {
        const r = wf.emulatorCommand(command), run = await wf.next(++n);
        assert.deepEqual(run.args, [...args, '--emulator', 'basalt']);
        if (command.kind === 'datetime') { assert.ok(run.env.includes('TZ=PCT-09:00'), 'pebble-tool gives the watch the zone in TZ'); }
        run.finish(0);
        assert.equal((await r).ok, true);
    }
    // Only the state changes: the heading comes from the other side first, or apps would not hear of it.
    const same = wf.emulatorCommand({ kind: 'compass', heading: 7, calibration: 'calibrated' });
    for (const heading of ['187', '7']) {
        const run = await wf.next(++n);
        assert.deepEqual(run.args, ['emu-compass', '--heading', heading, '--calibrated', '--emulator', 'basalt']);
        run.finish(0);
    }
    assert.equal((await same).ok, true);
});

test('relay packets', () => {
    assert.deepEqual(phoneConnectionPackets(false), [{ protocol: 3, data: [0] }]);
    assert.deepEqual(buttonPackets('select', 800), [{ protocol: 8, data: [4], pauseMs: 800 }, { protocol: 8, data: [0] }]);
    // One sample, three big-endian signed 16-bit values (libpebble2's QemuAccel).
    assert.deepEqual(accelPackets({ x: 300, y: -400, z: -1000 }), [{ protocol: 6, data: [1, 0x01, 0x2c, 0xfe, 0x70, 0xfc, 0x18] }]);
    // Relayed to the watch as is: length 17, endpoint 0x34 (AppRunState), start, then the UUID (libpebble2's AppRunStateStart).
    assert.deepEqual([...appLaunchMessage('5b2c8d8e-6c43-4d0b-9f5e-3a7d1c0f4b21')],
        [0x01, 0x00, 0x11, 0x00, 0x34, 0x01, 0x5b, 0x2c, 0x8d, 0x8e, 0x6c, 0x43, 0x4d, 0x0b, 0x9f, 0x5e, 0x3a, 0x7d, 0x1c, 0x0f, 0x4b, 0x21]);
    assert.throws(() => appLaunchMessage('not-a-uuid'), /Not an app UUID/);
    assert.throws(() => appLaunchMessage('5b2c8d8e-6c43-4d0b-9f5e-3a7d1c0f4b'), /Not an app UUID/);
});

/** A data folder of its own, so that the user's is not written. */
function temporaryData(t: TestContext): void {
    const before = process.env.PEBBLE_WORKBENCH_DATA_DIR, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pebble-device-'));
    process.env.PEBBLE_WORKBENCH_DATA_DIR = dir;
    t.after(() => {
        if (before === undefined) { delete process.env.PEBBLE_WORKBENCH_DATA_DIR; } else { process.env.PEBBLE_WORKBENCH_DATA_DIR = before; }
        fs.rmSync(dir, { recursive: true, force: true });
    });
}

/** A workflow with an attached emulator and pebble-tool commands that end when the test says so. */
class FakeWorkflow extends PebbleWorkflow {
    readonly commands: { args: string[]; env: string[]; finish(exitCode: number): void; say(text: string): void; killed: boolean }[] = [];
    constructor() { super({ onOutput: () => undefined, onState: () => undefined }); this.backgroundSettleMs = 20; }
    /** Adds a running emulator of `platform` and shows it. */
    attach(platform: WorkflowState['platform']): void {
        const p = platform!;
        this.emulators.set(p, { id: `${p}-${++this.nextId}`, runtime: 'test', platform: p, sdk: '4.44', processes: [], display: { vnc: 11, wsPort: 1 }, phoneConnected: true, timeFormat: this.timeFormat });
        this.active = p;
        this.setState({});
    }
    detach(): void { this.emulators.clear(); this.active = undefined; this.setState({}); }
    cancelControl(): void { this.control?.kill(); }
    stdout = '';
    /** As wslpath does for a drive path, without WSL. */
    protected override async linuxPath(windowsPath: string): Promise<string> {
        return windowsPath.replace(/^([A-Za-z]):\\/, (_m, d: string) => `/mnt/${d.toLowerCase()}/`).replace(/\\/g, '/');
    }
    protected override startTool(args: string[], options: WslRunOptions = {}, env: string[] = []): WslProcess {
        let resolve!: (r: WslResult) => void;
        const result = new Promise<WslResult>(r => { resolve = r; });
        const end = (exitCode: number | null, cancelled: boolean) =>
            resolve({ commandLine: [], exitCode, stdout: this.stdout, stderr: exitCode ? 'boom' : '', timedOut: false, cancelled, truncated: false, durationMs: 1 });
        const command = { args, env, finish: (code: number) => end(code, false), say: (text: string) => options.onOutput?.(text, 'stdout'), killed: false };
        this.commands.push(command);
        return { result, kill: () => { command.killed = true; end(null, true); } };
    }
    /** The app running on the emulator shown, with its message keys, and its pypkjs port. */
    runApp(uuid = '5b2c8d8e-6c43-4d0b-9f5e-3a7d1c0f4b21', messageKeys: Record<string, number> = { PING: 10003, PLACE: 10005 }): void {
        Object.assign(this.emulators.get(this.active!)!, { app: { uuid, name: 'app', watchface: false, configurable: false }, messageKeys, port: 45678 });
        this.setState({});
    }
    readonly pinPath = path.join(os.tmpdir(), `pw-pin-test-${process.pid}.json`);
    protected override async pinFile(): Promise<{ windows: string; linux: string }> { return { windows: this.pinPath, linux: '/mnt/c/pin.json' }; }
    protected override startPython(args: string[]): WslProcess { return this.startTool(['python', ...args]); }
    async next(n: number): Promise<FakeWorkflow['commands'][number]> {
        while (this.commands.length < n) { await new Promise(r => setImmediate(r)); }
        return this.commands[n - 1];
    }
}

test('controls: arguments, validation, and state only after success', async () => {
    const wf = new FakeWorkflow();
    assert.equal((await wf.emulatorCommand({ kind: 'battery', percent: 1, charging: false })).ok, false, 'no emulator');
    wf.attach('emery');
    for (const bad of [
        { kind: 'battery', percent: 101, charging: false }, { kind: 'battery', percent: 1.5, charging: false }, { kind: 'battery', percent: NaN, charging: false },
        { kind: 'datetime', local: 'x' }, { kind: 'timeFormat', format: '13h' }, { kind: 'tap', direction: 'w+' }, { kind: 'accel', preset: 'custom' },
        { kind: 'location', latitude: 91, longitude: 0 }, { kind: 'location', latitude: NaN, longitude: 0 }, { kind: 'button', button: 'side' },
        { kind: 'button', button: 'up', durationMs: 20_000 }, { kind: 'bluetooth', connected: 'no' }, { kind: 'compass', heading: 90, calibration: 'calibrated' }, { kind: 'x' },
    ]) {
        assert.equal((await wf.emulatorCommand(bad as never)).ok, false, JSON.stringify(bad));
    }
    assert.equal(wf.commands.length, 0, 'nothing invalid reaches pebble-tool');

    const before = wf.state.device!.timeFormat, other = before === '12h' ? '24h' : '12h';
    const failing = wf.emulatorCommand({ kind: 'timeFormat', format: other });
    const first = await wf.next(1);
    assert.deepEqual(first.args, ['emu-time-format', '--format', other, '--emulator', 'emery']);
    first.finish(1);
    assert.equal((await failing).ok, false);
    assert.equal(wf.state.device!.timeFormat, before, 'a failed command does not change the state');
    const working = wf.emulatorCommand({ kind: 'timeFormat', format: other });
    (await wf.next(2)).finish(0);
    assert.equal((await working).ok, true);
    assert.equal(wf.state.device!.timeFormat, other);
    wf.detach();
    assert.equal(wf.state.device, undefined);
    wf.attach('emery');
    assert.equal(wf.state.device!.timeFormat, other, 'the choice is kept for the next emulator');
});

test('a control never reaches a later emulator session', async () => {
    const wf = new FakeWorkflow();
    wf.attach('basalt');
    const running = wf.emulatorCommand({ kind: 'battery', percent: 10, charging: false });
    const queued = wf.emulatorCommand({ kind: 'battery', percent: 20, charging: false });
    await wf.next(1);
    wf.cancelControl(); // as killEmulator does
    wf.detach();
    wf.attach('emery');
    assert.match((await running).diagnostics[0].message, /stopped before/);
    assert.match((await queued).diagnostics[0].message, /restarted/);
    assert.equal(wf.commands.length, 1);

    const late = wf.emulatorCommand({ kind: 'timeFormat', format: '24h' });
    const command = await wf.next(2);
    wf.detach();
    command.finish(0);
    assert.equal((await late).ok, true);
    assert.equal(wf.state.device, undefined, 'a late answer does not bring the state back');
});

test('two emulators: a control goes to the emulator it was sent to; selecting one restarts nothing', async () => {
    const wf = new FakeWorkflow();
    wf.attach('emery');
    const emery = wf.state.activeEmulator!;
    wf.attach('gabbro');
    const gabbro = wf.state.activeEmulator!;
    assert.deepEqual(wf.state.emulators!.map(e => [e.platform, e.id]), [['emery', emery], ['gabbro', gabbro]]);
    assert.equal(wf.state.platform, 'gabbro');
    const before = wf.state.device!.timeFormat, other = before === '12h' ? '24h' : '12h';
    // Sent while gabbro is shown, to emery: emery changes, gabbro does not.
    const sent = wf.emulatorCommand({ kind: 'timeFormat', format: other }, emery);
    const command = await wf.next(1);
    assert.deepEqual(command.args, ['emu-time-format', '--format', other, '--emulator', 'emery']);
    command.finish(0);
    assert.equal((await sent).ok, true);
    assert.equal(wf.state.device!.timeFormat, before, 'the emulator shown keeps its own state');
    assert.equal(wf.selectEmulator(emery).ok, true);
    assert.deepEqual([wf.state.platform, wf.state.activeEmulator, wf.state.device!.timeFormat], ['emery', emery, other]);
    assert.equal(wf.commands.length, 1, 'selecting sends nothing to pebble-tool');
    // Without an id: the one shown when it was sent.
    const shown = wf.emulatorCommand({ kind: 'battery', percent: 30, charging: false });
    (await wf.next(2)).finish(0);
    assert.equal((await shown).ok, true);
    assert.deepEqual(wf.commands[1].args.slice(-2), ['--emulator', 'emery']);
    // The battery state is the emulator's own, and only what it took.
    assert.deepEqual(wf.state.device!.battery, { percent: 30, charging: false });
    assert.equal(wf.selectEmulator(gabbro).ok, true);
    assert.equal(wf.state.device!.battery, undefined);
    assert.equal(wf.selectEmulator(emery).ok, true);
    const failed = wf.emulatorCommand({ kind: 'battery', percent: 70, charging: true });
    (await wf.next(3)).finish(1);
    assert.equal((await failed).ok, false);
    assert.deepEqual(wf.state.device!.battery, { percent: 30, charging: false }, 'a failed command does not change the state');
    // An emulator that stopped (or restarted: a new id) gets nothing.
    assert.match((await wf.emulatorCommand({ kind: 'battery', percent: 30, charging: false }, 'gabbro-0')).diagnostics[0].message, /no longer running/);
    assert.equal(wf.selectEmulator('gabbro-0').ok, false);
    assert.equal(wf.commands.length, 3);
});

test('sensors: validation, transport, and each emulator keeps what it took', async () => {
    const relayed: [string, QemuPacket[]][] = [];
    let broken = false;
    class Sensors extends FakeWorkflow {
        protected override async relay(e: { platform: string }, packets: QemuPacket[]): Promise<void> {
            if (broken) { throw new Error('pypkjs is gone'); }
            relayed.push([e.platform, packets]);
        }
    }
    const wf = new Sensors();
    wf.attach('gabbro');
    const gabbro = wf.state.activeEmulator!;
    wf.attach('emery');
    for (const bad of [
        { kind: 'accel', x: 1001, y: 0, z: 0 }, { kind: 'accel', x: 0, y: -1001, z: 0 }, { kind: 'accel', x: 0, y: 0.5, z: 0 }, { kind: 'accel', x: 0, y: 0 }, { kind: 'accel', x: NaN, y: 0, z: 0 },
        { kind: 'heartRate', bpm: 39, quality: 'good' }, { kind: 'heartRate', bpm: 201, quality: 'good' }, { kind: 'heartRate', bpm: 0, quality: 'good' }, { kind: 'heartRate', bpm: 60.5, quality: 'good' },
        { kind: 'heartRate', bpm: 60, quality: 'great' },
    ]) {
        assert.equal((await wf.emulatorCommand(bad as never)).ok, false, JSON.stringify(bad));
    }
    assert.equal(wf.commands.length + relayed.length, 0, 'nothing invalid is sent');
    assert.equal(wf.state.device!.accel, undefined);

    // A position goes over the relay, not through a pebble-tool process.
    assert.equal((await wf.emulatorCommand({ kind: 'accel', x: 1000, y: -1000, z: 0 })).ok, true);
    assert.deepEqual(relayed, [['emery', accelPackets({ x: 1000, y: -1000, z: 0 })]]);
    assert.deepEqual(wf.state.device!.accel, { x: 1000, y: -1000, z: 0 });
    assert.equal(wf.commands.length, 0);
    broken = true;
    const failed = await wf.emulatorCommand({ kind: 'accel', x: 10, y: 10, z: 10 });
    assert.match(failed.diagnostics[0].message, /pypkjs is gone/);
    assert.deepEqual(wf.state.device!.accel, { x: 1000, y: -1000, z: 0 }, 'a failed send does not change the state');
    broken = false;

    // A preset is pebble-tool's command; the state is its last sample.
    const preset = wf.emulatorCommand({ kind: 'accel', preset: 'tilt-left' });
    const tilt = await wf.next(1);
    assert.deepEqual(tilt.args, ['emu-accel', 'tilt-left', '--emulator', 'emery']);
    tilt.finish(0);
    assert.equal((await preset).ok, true);
    assert.deepEqual(wf.state.device!.accel, { x: -1000, y: 0, z: 0 });

    const heart = wf.emulatorCommand({ kind: 'heartRate', bpm: 72, quality: 'off-wrist' });
    const reading = await wf.next(2);
    assert.deepEqual(reading.args, ['emu-heart-rate', '72', '--quality', 'off-wrist', '--emulator', 'emery']);
    reading.finish(0);
    assert.equal((await heart).ok, true);
    assert.deepEqual(wf.state.device!.heartRate, { bpm: 72, quality: 'off-wrist' });
    const lost = wf.emulatorCommand({ kind: 'heartRate', bpm: 90, quality: 'good' });
    (await wf.next(3)).finish(1);
    assert.equal((await lost).ok, false);
    assert.deepEqual(wf.state.device!.heartRate, { bpm: 72, quality: 'off-wrist' });

    // The other emulator has neither, takes no heart rate, and a position sent to it by id stays its own.
    assert.match((await wf.emulatorCommand({ kind: 'heartRate', bpm: 90, quality: 'good' }, gabbro)).diagnostics[0].message, /gabbro takes no heart rate/);
    assert.equal((await wf.emulatorCommand({ kind: 'accel', x: 1, y: 2, z: 3 }, gabbro)).ok, true);
    assert.equal(relayed.at(-1)![0], 'gabbro');
    assert.deepEqual(wf.state.device!.accel, { x: -1000, y: 0, z: 0 }, 'emery, still shown, is unchanged');
    wf.selectEmulator(gabbro);
    assert.deepEqual([wf.state.device!.accel, wf.state.device!.heartRate], [{ x: 1, y: 2, z: 3 }, undefined]);
    assert.equal((await wf.emulatorCommand({ kind: 'accel', x: 0, y: 0, z: 0 }, 'emery-0')).ok, false, 'a restarted emulator gets nothing');
    assert.equal(wf.commands.length, 3);

    // While charging the watch drops a reading, so none is sent.
    wf.selectEmulator(wf.state.emulators!.find(e => e.platform === 'emery')!.id);
    const charge = wf.emulatorCommand({ kind: 'battery', percent: 50, charging: true });
    (await wf.next(4)).finish(0);
    assert.equal((await charge).ok, true);
    assert.match(wf.state.device!.unavailable.heartRate!, /while it is charging/);
    assert.match((await wf.emulatorCommand({ kind: 'heartRate', bpm: 90, quality: 'good' })).diagnostics[0].message, /while it is charging/);
    assert.equal(wf.commands.length, 4);
});

test('a second stop waits for the first', async () => {
    let end!: () => void;
    let kills = 0;
    class Stopping extends FakeWorkflow {
        protected override async doKillEmulator() { kills++; await new Promise<void>(r => { end = r; }); return { ok: true, diagnostics: [] }; }
    }
    const wf = new Stopping();
    wf.attach('emery');
    let closed = false;
    const first = wf.stop(), second = wf.stop().then(() => { closed = true; });
    await new Promise(r => setTimeout(r, 20));
    assert.deepEqual([kills, closed, wf.state.operation], [1, false, 'stopping']);
    end();
    await Promise.all([first, second]);
    assert.equal(wf.state.operation, 'none');
});

test('Stop while Run replaces an emulator cancels the Run', async () => {
    let end!: () => void;
    class Switching extends FakeWorkflow {
        cancelled: boolean | undefined;
        protected override async doKillEmulator() { await new Promise<void>(r => { end = r; }); return { ok: true, diagnostics: [] }; }
        switchPlatform() { return this.guarded('installing', undefined, async () => { await this.killEmulator(); this.cancelled = this.stopRequested; return { ok: true, diagnostics: [] }; }); }
    }
    const wf = new Switching();
    const run = wf.switchPlatform();
    // The old emulator is being stopped when Stop comes; earlier, the Run would not even begin.
    await new Promise(r => setImmediate(r));
    const stop = wf.stop();
    await new Promise(r => setImmediate(r));
    end();
    await Promise.all([run, stop]);
    assert.equal(wf.cancelled, true);
});

test('health data: only the 4.44 firmware emulators take it', async () => {
    const wf = new FakeWorkflow();
    for (const p of ['aplite', 'basalt', 'chalk', 'diorite'] as const) {
        wf.attach(p);
        for (const command of [{ kind: 'steps', count: 10 }, { kind: 'sleep', minutes: 60, restfulMinutes: 0 }, { kind: 'distance', meters: 10 },
            { kind: 'calories', active: 10, resting: 10 }, { kind: 'activeTime', minutes: 10 }] as const) {
            const r = await wf.emulatorCommand(command);
            assert.equal(r.ok, false, p);
            assert.match(r.diagnostics[0].message, /takes no health data/);
        }
        wf.detach();
    }
    assert.equal(wf.commands.length, 0, 'pebble-tool would report success and the watch would drop them');
});

test('steps and sleep: arguments, validation, and state per emulator only after success', async () => {
    const wf = new FakeWorkflow();
    wf.attach('flint');
    for (const bad of [
        { kind: 'steps', count: -1 }, { kind: 'steps', count: 1.5 }, { kind: 'steps', count: NaN }, { kind: 'steps', count: 100_001 },
        { kind: 'sleep', minutes: -1, restfulMinutes: 0 }, { kind: 'sleep', minutes: 1441, restfulMinutes: 0 },
        { kind: 'sleep', minutes: 60, restfulMinutes: 61 }, { kind: 'sleep', minutes: 60, restfulMinutes: -1 }, { kind: 'sleep', minutes: 60 },
    ]) {
        assert.equal((await wf.emulatorCommand(bad as never)).ok, false, JSON.stringify(bad));
    }
    assert.equal(wf.commands.length, 0, 'nothing invalid reaches pebble-tool');

    const failing = wf.emulatorCommand({ kind: 'steps', count: 4321 });
    const first = await wf.next(1);
    assert.deepEqual(first.args, ['emu-steps', '4321', '--emulator', 'flint']);
    first.finish(1);
    assert.equal((await failing).ok, false);
    assert.equal(wf.state.device!.steps, undefined);

    const steps = wf.emulatorCommand({ kind: 'steps', count: 4321 });
    (await wf.next(2)).finish(0);
    assert.equal((await steps).ok, true);
    const sleep = wf.emulatorCommand({ kind: 'sleep', minutes: 400, restfulMinutes: 90 });
    const third = await wf.next(3);
    assert.deepEqual(third.args, ['emu-sleep', '400', '--restful', '90', '--emulator', 'flint']);
    third.finish(0);
    assert.equal((await sleep).ok, true);
    assert.equal(wf.state.device!.steps, 4321);
    assert.deepEqual(wf.state.device!.sleep, { minutes: 400, restfulMinutes: 90 });

    const flint = wf.state.activeEmulator!;
    wf.attach('emery');
    assert.equal(wf.state.device!.steps, undefined, 'each emulator has its own values');
    assert.equal(wf.state.device!.sleep, undefined);
    assert.equal(wf.selectEmulator(flint).ok, true);
    assert.equal(wf.state.device!.steps, 4321);
});

test('each watch is offered the text sizes it has', () => {
    const sizes = (platform: Platform) => CONTENT_SIZES.filter(s => !contentSizeUnavailable(s, platform)).join();
    assert.deepEqual((['basalt', 'flint', 'emery', 'gabbro'] as const).map(sizes), ['small,medium,large', 'small,medium,large', 'medium,large,x-large', 'medium,large']);
    assert.match(contentSizeUnavailable('small', 'gabbro')!, /no Small/);
    assert.match(contentSizeUnavailable('x-large', 'gabbro')!, /does not set it there yet/);
});

test('the text size shown at the start is the one the watch has', async t => {
    temporaryData(t);
    assert.deepEqual(PLATFORMS.map(defaultContentSize), ['medium', 'medium', 'medium', 'medium', 'large', 'medium', 'large']);
    const emery = { runtime: 'test', sdk: '4.44', platform: 'emery' } as const;
    assert.equal(startContentSize(emery), 'large');

    const wf = new FakeWorkflow();
    wf.attach('emery');
    for (const [i, exitCode] of [1, 0].entries()) {
        const sent = wf.emulatorCommand({ kind: 'contentSize', size: 'medium' });
        (await wf.next(i + 1)).finish(exitCode);
        assert.equal((await sent).ok, exitCode === 0);
        assert.equal(startContentSize(emery), exitCode === 0 ? 'medium' : 'large', 'only what the watch took is remembered');
    }
    assert.equal(startContentSize({ ...emery, platform: 'gabbro' }), 'large');
    assert.equal(startContentSize({ ...emery, sdk: '4.45' }), 'large', 'another SDK has emulators of its own');

    rememberContentSize({ ...emery, sdk: '4.45' }, 'x-large');
    forgetContentSizes('test', '4.44');
    assert.deepEqual([startContentSize(emery), startContentSize({ ...emery, sdk: '4.45' })], ['large', 'x-large'], 'a wipe is of one SDK');
    forgetContentSizes('test');
    assert.equal(startContentSize({ ...emery, sdk: '4.45' }), 'large');
    for (const broken of ['[]', 'null', '{', '{"test/4.44/emery":"huge"}']) {
        fs.writeFileSync(textSizesPath(), broken);
        assert.equal(startContentSize(emery), 'large', broken);
    }
});

test('distance, calories, active time, Quick View and text size: arguments, validation and state', async t => {
    temporaryData(t);
    const wf = new FakeWorkflow();
    wf.attach('flint');
    for (const bad of [
        { kind: 'distance', meters: -1 }, { kind: 'distance', meters: 1.5 }, { kind: 'distance', meters: 1_000_001 },
        { kind: 'calories', active: -1, resting: 0 }, { kind: 'calories', active: 10 }, { kind: 'calories', active: 0, resting: 100_001 },
        { kind: 'activeTime', minutes: 1441 }, { kind: 'activeTime', minutes: NaN },
        { kind: 'quickView', on: 'yes' }, { kind: 'contentSize', size: 'huge' },
        { kind: 'contentSize', size: 'x-large' }, // only emery and gabbro have it
    ]) {
        assert.equal((await wf.emulatorCommand(bad as never)).ok, false, JSON.stringify(bad));
    }
    assert.equal(wf.commands.length, 0, 'nothing invalid reaches pebble-tool');
    const cases = [
        [{ kind: 'distance', meters: 2500 }, ['emu-distance', '2500']],
        [{ kind: 'calories', active: 300, resting: 1400 }, ['emu-calories', '300', '--resting', '1400']],
        [{ kind: 'activeTime', minutes: 45 }, ['emu-active-time', '45']],
        [{ kind: 'quickView', on: true }, ['emu-set-timeline-quick-view', 'on']],
        [{ kind: 'contentSize', size: 'large' }, ['emu-set-content-size', 'large']],
    ] as const;
    for (const [i, [command, args]] of cases.entries()) {
        const r = wf.emulatorCommand(command);
        const run = await wf.next(i + 1);
        assert.deepEqual(run.args, [...args, '--emulator', 'flint']);
        run.finish(0);
        assert.equal((await r).ok, true);
    }
    const d = wf.state.device!;
    assert.deepEqual([d.distance, d.calories, d.activeMinutes, d.quickView, d.contentSize], [2500, { active: 300, resting: 1400 }, 45, true, 'large']);

    wf.attach('emery');
    assert.equal((await wf.emulatorCommand({ kind: 'contentSize', size: 'small' })).ok, false, 'emery has no Small');
    assert.equal(wf.state.device!.distance, undefined, 'each emulator has its own values');
});

test('a phone-info message that pypkjs sends on its own does not end a relay early', async () => {
    const sent: number[][] = [];
    class FakeSocket extends EventTarget {
        binaryType = 'arraybuffer';
        constructor() {
            super();
            setTimeout(() => {
                this.dispatchEvent(new Event('open'));
                // pypkjs's own phone-info message, before the relay has asked.
                this.dispatchEvent(new MessageEvent('message', { data: Uint8Array.of(0x06).buffer }));
            }, 0);
        }
        send(data: Uint8Array): void {
            sent.push([...data]);
            if (data.length === 1 && data[0] === 0x06) { setTimeout(() => this.dispatchEvent(new MessageEvent('message', { data: Uint8Array.of(0x06, 1).buffer })), 0); }
        }
        close(): void { /* nothing to close */ }
    }
    const real = globalThis.WebSocket;
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    try {
        await relayToEmulator(1, buttonPackets('select', 50));
    } finally {
        globalThis.WebSocket = real;
    }
    // Press, release, then the phone-info request: all sent before the relay ended.
    assert.deepEqual(sent, [[0x0b, 8, 4], [0x0b, 8, 0], [0x06]]);
});

test('Phone tab: notification, pins and AppMessages: arguments, validation and state', async () => {
    const wf = new FakeWorkflow();
    wf.attach('basalt');
    const notification = { kind: 'notification', title: 'Hi "there"', body: 'Body', sender: 'Ann', actions: ['Yes', 'No'] } satisfies EmulatorCommand;
    const pin = { id: 'p1', title: 'Lunch', body: '', layout: 'genericPin', startsIn: 30, duration: 0, notify: true, reminders: [10] } satisfies PinForm;
    for (const bad of [
        { ...notification, title: '', body: '' }, { ...notification, actions: ['a', 'b', 'c', 'd'] }, { ...notification, actions: [' '] }, { ...notification, body: 'x'.repeat(513) },
        { kind: 'insertPin', form: { ...pin, id: '' } }, { kind: 'insertPin', form: { ...pin, reminders: [1, 2, 3, 4] } }, { kind: 'insertPin', form: { ...pin, layout: 'mapPin' } },
        { kind: 'insertPin', form: { ...pin, startsIn: 1.5 } }, { kind: 'insertPin', json: '{' }, { kind: 'insertPin', json: '{"id":"a","time":"later","layout":{"type":"genericPin","title":"t"}}' },
        { kind: 'deletePin', id: 'a"b' }, { kind: 'deletePin', id: 'x'.repeat(65) },
        { kind: 'appMessage', entries: [] }, { kind: 'appMessage', entries: [{ key: 'PING', type: 'int', value: '1' }] }, // no app yet
    ]) {
        assert.equal((await wf.emulatorCommand(bad as never)).ok, false, JSON.stringify(bad));
    }
    wf.runApp();
    for (const entries of [
        [{ key: 'NOPE', type: 'int', value: '1' }], [{ key: 'PING', type: 'int', value: '2147483648' }], [{ key: 'PING', type: 'uint', value: '-1' }],
        [{ key: 'PING', type: 'bytes', value: 'ABC' }], [{ key: 'PING', type: 'string', value: 'say "hi"' }], [{ key: 'PING', type: 'float', value: '1' }],
        [{ key: 'PING', type: 'int', value: '1' }, { key: '10003', type: 'int', value: '2' }],
    ]) {
        assert.equal((await wf.emulatorCommand({ kind: 'appMessage', entries } as never)).ok, false, JSON.stringify(entries));
    }
    assert.equal(wf.commands.length, 0, 'nothing invalid reaches pebble-tool');

    let r = wf.emulatorCommand(notification);
    let run = await wf.next(1);
    assert.deepEqual(run.args.slice(0, 4), ['python', '-c', SEND_NOTIFICATION, '45678']);
    assert.doesNotMatch(SEND_NOTIFICATION, /"/, 'wsl.ts refuses double quotes in arguments');
    assert.deepEqual(JSON.parse(Buffer.from(run.args[4], 'base64').toString('utf8')), { title: 'Hi "there"', body: 'Body', sender: 'Ann', actions: ['Yes', 'No'] }, 'any text passes as base64');
    run.finish(0);
    assert.equal((await r).ok, false, 'success needs the script to say it sent it');

    r = wf.emulatorCommand({ kind: 'insertPin', form: pin });
    run = await wf.next(2);
    assert.deepEqual(run.args, ['insert-pin', '/mnt/c/pin.json', '--app-uuid', '5b2c8d8e-6c43-4d0b-9f5e-3a7d1c0f4b21', '--emulator', 'basalt']);
    const sent = JSON.parse(fs.readFileSync(wf.pinPath, 'utf8'));
    assert.equal(sent.id, 'p1');
    assert.equal(sent.createNotification.layout.type, 'genericNotification');
    run.finish(0);
    assert.equal((await r).ok, true);
    assert.equal(fs.existsSync(wf.pinPath), false, 'the pin file is removed');
    assert.deepEqual(wf.state.device!.pins, ['p1']);

    r = wf.emulatorCommand({ kind: 'appMessage', entries: [{ key: 'PING', type: 'int', value: '-5' }, { key: '7', type: 'string', value: 'a b' }, { key: 'PLACE', type: 'bytes', value: 'de ad' }] });
    run = await wf.next(3);
    assert.deepEqual(run.args, ['send-app-message', '--int', '10003=-5', '--string', '7=a b', '--bytes', '10005=dead', '--app-uuid', '5b2c8d8e-6c43-4d0b-9f5e-3a7d1c0f4b21', '--emulator', 'basalt']);
    run.finish(0);
    assert.equal((await r).ok, true);

    r = wf.emulatorCommand({ kind: 'deletePin', id: 'p1' });
    run = await wf.next(4);
    assert.deepEqual(run.args, ['delete-pin', '--id=p1', '--emulator', 'basalt']);
    run.finish(1);
    assert.equal((await r).ok, false);
    assert.deepEqual(wf.state.device!.pins, ['p1'], 'a failed delete keeps the pin listed');
    r = wf.emulatorCommand({ kind: 'deletePin', id: 'p1' });
    (await wf.next(5)).finish(0);
    assert.equal((await r).ok, true);
    assert.deepEqual(wf.state.device!.pins, []);
    const again = await wf.emulatorCommand({ kind: 'insertPin', form: pin });
    assert.match(again.diagnostics[0].message, /p1 was deleted.*another id/, 'pypkjs would ignore it without an error');

    const off = deviceState('basalt', false, '24h').unavailable;
    assert.ok(off.notification && off.insertPin && off.deletePin && off.appMessage, 'basalt takes nothing from the phone while it is disconnected');
    assert.equal(deviceState('flint', false, '24h').unavailable.notification, undefined, 'flint does (as for AppMessage from PebbleKit JS)');
});

test('pin JSON: form fields, reminders and notification', () => {
    const now = Date.UTC(2027, 0, 1, 9, 0, 20);
    const pin = pinFromForm({ id: 'w', title: ' Rain ', body: 'Bring a coat', layout: 'weatherPin', startsIn: 60, duration: 30, notify: false, reminders: [15, 0] }, now);
    assert.deepEqual(pin, {
        id: 'w', time: '2027-01-01T10:00:00Z', duration: 30,
        layout: { type: 'weatherPin', title: 'Rain', tinyIcon: 'system://images/TIMELINE_SUN', body: 'Bring a coat', locationName: 'Test' },
        reminders: [
            { time: '2027-01-01T09:45:00Z', layout: { type: 'genericReminder', title: 'Rain in 15 min', tinyIcon: 'system://images/NOTIFICATION_REMINDER' } },
            { time: '2027-01-01T10:00:00Z', layout: { type: 'genericReminder', title: 'Rain', tinyIcon: 'system://images/NOTIFICATION_REMINDER' } },
        ],
    });
    const open = { id: 'o', title: 'Open', body: '', layout: 'genericPin', startsIn: 1, duration: 0, notify: false, reminders: [] } satisfies PinForm;
    assert.deepEqual(pinFromForm({ ...open, launchCode: 42 }, now).actions, [{ type: 'openWatchApp', title: 'Open app', launchCode: 42 }]);
    assert.equal('actions' in pinFromForm(open, now), false);
    for (const launchCode of [-1, 1.5, 2 ** 32, NaN]) { assert.throws(() => pinFromForm({ ...open, launchCode }, now), /launch argument/); }
    assert.equal(pinFromJson('{"id":"a","time":"2027-01-01T09:00:00Z","layout":{"type":"genericPin","title":"t","tinyIcon":"system://images/NOTIFICATION_FLAG"}}').id, 'a');
    assert.throws(() => pinFromJson('[]'));
    assert.throws(() => pinFromJson('{"id":"a","time":"2027-01-01T09:00:00Z","layout":{"type":"genericPin","title":"t"},"reminders":[{},{},{},{}]}'));
    assert.deepEqual(appMessageArgs([{ key: '4294967295', type: 'uint', value: '4294967295' }], {}, '5b2c8d8e-6c43-4d0b-9f5e-3a7d1c0f4b21'),
        ['send-app-message', '--uint', '4294967295=4294967295', '--app-uuid', '5b2c8d8e-6c43-4d0b-9f5e-3a7d1c0f4b21']);
});

test('Voice: dictation reply and microphone run until stopped; permission; availability', async () => {
    const wf = new FakeWorkflow();
    wf.attach('flint');
    for (const bad of [
        { kind: 'dictation', reply: { text: '' } }, { kind: 'dictation', reply: { text: 'say "hi"' } }, { kind: 'dictation', reply: { text: 'a\nb' } },
        { kind: 'dictation', reply: { text: 'x'.repeat(257) } }, { kind: 'dictation', reply: { error: 'timeout' } },
        { kind: 'mic', input: { source: 'tone', hz: 9000, volume: 25 } }, { kind: 'mic', input: { source: 'tone', hz: 440, volume: 0 } },
        { kind: 'mic', input: { source: 'noise', volume: 25, duration: 0 } }, { kind: 'mic', input: { source: 'noise', volume: 25, duration: 3601 } },
        { kind: 'mic', input: { source: 'file', file: 'C:\\nope\\missing.wav', loop: false } }, { kind: 'mic', input: { source: 'live' } },
        { kind: 'micPermission', state: 'grant' }, // no app yet
    ]) {
        assert.equal((await wf.emulatorCommand(bad as never)).ok, false, JSON.stringify(bad));
    }
    assert.equal(wf.commands.length, 0, 'nothing invalid reaches pebble-tool');
    assert.deepEqual(dictationArgs({ text: '-5 degrees' }, 'flint'), ['transcribe', '--emulator', 'flint', '--', '-5 degrees'], 'a leading dash is no option');
    assert.deepEqual(micArgs({ source: 'file', file: 'C:\\a.wav', loop: true, duration: 2.5 }, '/mnt/c/a.wav'), ['emu-mic', '--file', '/mnt/c/a.wav', '--loop', '--duration', '2.5']);

    // A reply: transcribe keeps running; it counts as set once it has not failed for a moment.
    let r = wf.emulatorCommand({ kind: 'dictation', reply: { text: 'Hello there' } });
    const first = await wf.next(1);
    assert.deepEqual(first.args, ['transcribe', '--emulator', 'flint', '--', 'Hello there']);
    assert.equal((await r).ok, true);
    assert.deepEqual(wf.state.device!.dictationReply, { text: 'Hello there' });
    // Another reply replaces it: the first one ends first.
    r = wf.emulatorCommand({ kind: 'dictation', reply: { error: 'no-speech-detected' } });
    const second = await wf.next(2);
    assert.equal(first.killed, true);
    assert.deepEqual(second.args, ['transcribe', '--emulator', 'flint', '--error', 'no-speech-detected']);
    assert.equal((await r).ok, true);
    assert.deepEqual(wf.state.device!.dictationReply, { error: 'no-speech-detected' });
    // One that fails at once is reported, and nothing is answering.
    r = wf.emulatorCommand({ kind: 'dictation', reply: { text: 'x' } });
    (await wf.next(3)).finish(1);
    assert.equal((await r).ok, false);
    assert.equal(wf.state.device!.dictationReply, undefined);

    // The microphone: started once emu-mic says it plays; it ends by itself after a duration.
    r = wf.emulatorCommand({ kind: 'mic', input: { source: 'tone', hz: 1000, volume: 50, duration: 2 } });
    const mic = await wf.next(4);
    assert.deepEqual(mic.args, ['emu-mic', '--tone', '1000', '--volume', '50', '--duration', '2', '--emulator', 'flint']);
    mic.say('Playing a 1000.0 Hz tone into the watch microphone. Ctrl-C stops.\n');
    assert.equal((await r).ok, true);
    assert.equal(wf.state.device!.micPlaying, '1000 Hz tone at 50 % for 2 s');
    mic.finish(0);
    await new Promise(res => setImmediate(res));
    assert.equal(wf.state.device!.micPlaying, undefined, 'it ended by itself');
    r = wf.emulatorCommand({ kind: 'mic', input: { source: 'noise', volume: 10 } });
    const noise = await wf.next(5);
    noise.say('Playing white noise into the watch microphone. Ctrl-C stops.\n');
    assert.equal((await r).ok, true);
    assert.equal((await wf.emulatorCommand({ kind: 'mic', input: null })).ok, true);
    assert.equal(noise.killed, true, 'Stop ends it');
    assert.equal(wf.state.device!.micPlaying, undefined);

    wf.runApp();
    r = wf.emulatorCommand({ kind: 'micPermission', state: 'deny' });
    const perm = await wf.next(6);
    assert.deepEqual(perm.args, ['emu-permission', 'WatchMicrophone', '--deny', '--uuid', '5b2c8d8e-6c43-4d0b-9f5e-3a7d1c0f4b21', '--emulator', 'flint']);
    perm.finish(0);
    assert.equal((await r).ok, true);
    assert.equal(wf.state.device!.micPermission, 'deny');

    // Stopping the emulator ends the reply first (a pebble command without an emulator would start one).
    r = wf.emulatorCommand({ kind: 'dictation', reply: { text: 'bye' } });
    const last = await wf.next(7);
    assert.equal((await r).ok, true);
    await wf.stopAll();
    assert.equal(last.killed, true);

    // Where it cannot work.
    assert.match(controlUnavailable('dictation', 'aplite', true)!, /no microphone/);
    assert.equal(controlUnavailable('dictation', 'basalt', true), undefined);
    assert.match(controlUnavailable('mic', 'basalt', true)!, /older firmware/);
    assert.equal(controlUnavailable('mic', 'gabbro', true), undefined);
    assert.ok(controlUnavailable('dictation', 'basalt', false), 'basalt takes it only while the phone is connected');
});

test('data logging: list parsing, download into a new file, and screenshots of every platform refused while emulators run', async () => {
    const listed = '[{"session_id": 2, "app_uuid": "5b2c8d8e-6c43-4d0b-9f5e-3a7d1c0f4b21", "timestamp": 1781000000, "log_tag": 20567, "data_item_type": 2, "data_item_size": 4}]\n';
    const [session] = parseDataLoggingList(listed);
    assert.deepEqual(session, { id: 2, tag: 20567, appUuid: '5b2c8d8e-6c43-4d0b-9f5e-3a7d1c0f4b21', itemType: 2, itemSize: 4 });
    assert.deepEqual(parseDataLoggingList('[]\n'), []);
    assert.throws(() => parseDataLoggingList('Traceback'), /Unexpected output/);
    assert.doesNotMatch(LIST_DATA_LOGGING, /"/, 'wsl.ts refuses double quotes in arguments');

    const wf = new FakeWorkflow();
    wf.attach('basalt');
    wf.runApp();
    wf.stdout = listed;
    let r = wf.emulatorCommand({ kind: 'dataLogging' });
    let run = await wf.next(1);
    assert.deepEqual(run.args, ['python', '-c', LIST_DATA_LOGGING, '45678'], 'libpebble2 through the emulator\'s pypkjs');
    run.finish(0);
    assert.equal((await r).ok, true);
    assert.equal(wf.state.device!.dataLogs![0].id, 2);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-dlog-'));
    wf.stdout = 'Session 2 has no data\n';
    r = wf.emulatorCommand({ kind: 'dataLogDownload', sessionId: 2, dir });
    run = await wf.next(2);
    assert.deepEqual([...run.args.slice(0, 2), ...run.args.slice(3)], ['data-logging', 'download', '--session-id', '2', '--emulator', 'basalt']);
    assert.match(run.args[2], /^\/.+basalt-session-2-\d{8}-\d{6}\.bin$/, 'the file right after download');
    run.finish(0);
    const nothing = await r;
    assert.equal(nothing.ok, false, 'nothing was written');
    assert.match(nothing.diagnostics[0].message, /no data/);
    assert.equal((await wf.emulatorCommand({ kind: 'dataLogDownload', sessionId: -1, dir })).ok, false);
    assert.match(controlUnavailable('dataLogDownload', 'flint', true)!, /sends no data/, 'the 4.44 firmware gives no data');
    fs.rmSync(dir, { recursive: true, force: true });

    const shots = await wf.screenshotAllPlatforms(dir);
    assert.equal(shots.ok, false);
    assert.match(shots.diagnostics[0].message, /would stop them/);
    assert.equal(wf.commands.length, 2, 'nothing started');
});
