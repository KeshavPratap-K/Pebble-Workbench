import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { PLATFORMS, PebbleWorkflow, WorkflowState } from './pebble.js';
import { controlUnavailable, deviceState, localToUnixSeconds, pcTimeZone } from './device.js';
import { QemuPacket, accelPackets, appLaunchMessage, buttonPackets, phoneConnectionPackets, relayToEmulator } from './qemu-relay.js';
import type { WslProcess, WslResult } from './wsl.js';

// No emulator here: validation, capabilities and which session a control belongs to.

test('capabilities and what a disconnected phone makes unavailable', () => {
    for (const p of PLATFORMS) {
        const compass = ['aplite', 'basalt', 'chalk'].includes(p);
        assert.equal(controlUnavailable('compass', p, true) === undefined, compass, p);
        assert.deepEqual(Object.keys(deviceState(p, true, '24h').unavailable), [...compass ? [] : ['compass'], ...p === 'emery' ? [] : ['heartRate'], ...['emery', 'flint', 'gabbro'].includes(p) ? [] : ['steps', 'sleep']], p);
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

/** A workflow with an attached emulator and pebble-tool commands that end when the test says so. */
class FakeWorkflow extends PebbleWorkflow {
    readonly commands: { args: string[]; finish(exitCode: number): void }[] = [];
    constructor() { super({ onOutput: () => undefined, onState: () => undefined }); }
    /** Adds a running emulator of `platform` and shows it. */
    attach(platform: WorkflowState['platform']): void {
        const p = platform!;
        this.emulators.set(p, { id: `${p}-${++this.nextId}`, runtime: 'test', platform: p, sdk: '4.44', processes: [], display: { vnc: 11, wsPort: 1 }, phoneConnected: true, timeFormat: this.timeFormat });
        this.active = p;
        this.setState({});
    }
    detach(): void { this.emulators.clear(); this.active = undefined; this.setState({}); }
    cancelControl(): void { this.control?.kill(); }
    protected override startTool(args: string[]): WslProcess {
        let resolve!: (r: WslResult) => void;
        const result = new Promise<WslResult>(r => { resolve = r; });
        const end = (exitCode: number | null, cancelled: boolean) =>
            resolve({ commandLine: [], exitCode, stdout: '', stderr: exitCode ? 'boom' : '', timedOut: false, cancelled, truncated: false, durationMs: 1 });
        this.commands.push({ args, finish: code => end(code, false) });
        return { result, kill: () => end(null, true) };
    }
    async next(n: number): Promise<{ args: string[]; finish(exitCode: number): void }> {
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
        { kind: 'button', button: 'up', durationMs: 20_000 }, { kind: 'bluetooth', connected: 'no' }, { kind: 'compass', heading: 90, calibrated: true }, { kind: 'x' },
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
    const run = wf.switchPlatform(), stop = wf.stop();
    await new Promise(r => setImmediate(r));
    end();
    await Promise.all([run, stop]);
    assert.equal(wf.cancelled, true);
});

test('steps and sleep: only the 4.44 firmware emulators take them', async () => {
    const wf = new FakeWorkflow();
    for (const p of ['aplite', 'basalt', 'chalk', 'diorite'] as const) {
        wf.attach(p);
        for (const command of [{ kind: 'steps', count: 10 }, { kind: 'sleep', minutes: 60, restfulMinutes: 0 }] as const) {
            const r = await wf.emulatorCommand(command);
            assert.equal(r.ok, false, p);
            assert.match(r.diagnostics[0].message, /takes no steps or sleep/);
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
