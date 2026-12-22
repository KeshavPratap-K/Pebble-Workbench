import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { readGif } from './gif-test-support.js';
import { FinishedRecording, RECORDING_MAX_MS, ScreenRecorder, formatElapsed, maskRound, screenFileName } from './screen-recording.js';

/** A recorder on a clock that only moves when told to, with a screen of one pixel. */
function setup(maxBytes?: number) {
    const ended: FinishedRecording[] = [], screen: { pixels: Uint32Array | undefined; fail?: boolean } = { pixels: Uint32Array.of(0xff000001) };
    let now = 1000, timer: { ms: number; run: () => void; next: number } | undefined;
    const recorder = new ScreenRecorder({
        now: () => now,
        every: (ms, run) => { assert.equal(timer, undefined, 'one timer at a time'); timer = { ms, run, next: now + ms }; return () => { timer = undefined; }; },
    }, r => { assert.equal(recorder.elapsed, undefined, 'idle before the recording is handed over'); ended.push(r); }, maxBytes);
    const source = { width: 1, height: 1, grab: () => { if (screen.fail) { throw new Error('gone'); } return screen.pixels; } };
    const pass = (ms: number) => { for (const until = now + ms; now < until;) { now = Math.min(until, timer?.next ?? until); if (timer && now >= timer.next) { timer.next = now + timer.ms; timer.run(); } } };
    return { recorder, source, screen, ended, pass, jump: (ms: number) => { now += ms; }, ticking: () => !!timer };
}

test('records until stopped, then is ready for the next one', () => {
    const t = setup();
    assert.equal(t.recorder.elapsed, undefined);
    assert.ok(t.recorder.start(t.source));
    assert.ok(!t.recorder.start(t.source), 'one at a time');
    t.pass(1000);
    t.screen.pixels = Uint32Array.of(0xff000002);
    t.pass(500);
    assert.equal(t.recorder.elapsed, 1500);
    t.recorder.stop();
    t.recorder.stop();
    assert.deepEqual(t.ended.map(r => [r.end, r.ms]), [['user', 1500]]);
    assert.deepEqual(readGif(t.ended[0].gif).frames.map(f => f.delay), [105, 45]);
    assert.ok(!t.ticking());
    assert.ok(t.recorder.start(t.source));
});

test('stops by itself at the longest time, also after the PC slept', () => {
    const t = setup();
    t.recorder.start(t.source);
    t.pass(RECORDING_MAX_MS + 1000);
    t.recorder.start(t.source);
    t.jump(3 * RECORDING_MAX_MS);
    t.pass(50);
    assert.deepEqual(t.ended.map(r => [r.end, r.ms]), [['length', RECORDING_MAX_MS], ['length', RECORDING_MAX_MS]]);
    assert.deepEqual(readGif(t.ended[0].gif).frames.map(f => f.delay), [RECORDING_MAX_MS / 10]);
    assert.ok(!t.ticking());
});

test('a screen that goes away or cannot be read ends the recording and keeps it', () => {
    for (const lose of [(s: ReturnType<typeof setup>['screen']) => { s.pixels = undefined; }, (s: ReturnType<typeof setup>['screen']) => { s.fail = true; }]) {
        const t = setup();
        t.recorder.start(t.source);
        t.pass(400);
        lose(t.screen);
        t.pass(1000);
        assert.deepEqual(t.ended.map(r => [r.end, r.ms, readGif(r.gif).frames.length]), [['lost', 450, 1]]);
        assert.ok(!t.ticking());
    }
    const t = setup();
    t.screen.pixels = undefined;
    assert.ok(!t.recorder.start(t.source));
    assert.ok(!t.ticking() && t.recorder.elapsed === undefined);
});

test('a recording that gets too large ends', () => {
    const t = setup(200);
    t.recorder.start(t.source);
    for (let i = 0; i < 50 && !t.ended.length; i++) { t.screen.pixels = Uint32Array.of(0xff000000 + i); t.pass(50); }
    assert.equal(t.ended[0].end, 'size');
    assert.ok(t.ended[0].gif.length < 260);
});

test('round screens lose the same corners as in a screenshot', () => {
    // Pixels cut off at the left in rows of pebble-tool's tables.
    for (const [size, rows] of [[180, { 0: 76, 1: 71, 2: 66, 17: 36, 45: 11, 75: 1, 76: 0, 89: 0 }], [260, { 0: 119, 1: 110, 7: 86, 50: 27, 71: 14, 118: 1, 119: 0, 129: 0 }]] as const) {
        const pixels = new Uint32Array(size * size).fill(0xffffffff);
        maskRound(pixels, size);
        for (const [row, skip] of Object.entries(rows)) {
            for (const y of [Number(row), size - 1 - Number(row)]) {
                const line = [...pixels.subarray(y * size, (y + 1) * size)];
                assert.deepEqual([line.indexOf(0xffffffff), size - 1 - line.lastIndexOf(0xffffffff)], [skip, skip], `${size}, row ${y}`);
            }
        }
    }
});

test('names and times', () => {
    assert.equal(screenFileName('chalk', 'gif', new Date('2026-12-22T09:08:07.654Z')), 'chalk-20261222-090807.gif');
    assert.deepEqual([0, 999, 7000, 60000, 61500].map(formatElapsed), ['0:00', '0:00', '0:07', '1:00', '1:01']);
});
