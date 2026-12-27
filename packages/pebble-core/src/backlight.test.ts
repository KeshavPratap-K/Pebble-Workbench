import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { undoDimming } from './backlight.js';

/** Canvas pixels of the 64 Pebble colours, with the given level for each of the four steps. */
const palette = (levels: number[]) => Uint32Array.from({ length: 64 }, (_, i) => (0xff000000 | levels[i >> 4] << 16 | levels[i >> 2 & 3] << 8 | levels[i & 3]) >>> 0);
/** As the emulator draws basalt and chalk (measured through whole fades). */
const drawn = (peak: number) => [0, Math.floor(peak / 3), Math.floor(peak * 2 / 3), peak];
const undone = (pixels: Uint32Array, platform: Parameters<typeof undoDimming>[1]) => { const p = pixels.slice(); undoDimming(p, platform); return p; };

test('basalt and chalk: every step of the fade gets the lit colours', () => {
    assert.deepEqual([drawn(254), drawn(238), drawn(170)], [[0, 84, 169, 254], [0, 79, 158, 238], [0, 56, 113, 170]]);
    for (const platform of ['basalt', 'chalk'] as const) {
        for (let peak = 170; peak <= 254; peak++) { assert.deepEqual(undone(palette(drawn(peak)), platform), palette(drawn(254)), `${platform}, ${peak}`); }
    }
});

test('basalt and chalk: a screen of one colour and black is recognised too', () => {
    for (const step of [1, 2, 3]) {
        for (const peak of [170, 254]) {
            const screen = (p: number) => Uint32Array.of(0xff000000, (0xff000000 | drawn(p)[step]) >>> 0);
            assert.deepEqual(undone(screen(peak), 'basalt'), screen(254), `step ${step}, ${peak}`);
        }
    }
    assert.deepEqual(undone(Uint32Array.of(0xff000000, 0), 'chalk'), Uint32Array.of(0xff000000, 0));
});

test('chalk: blended edges come back close to their colour, and lit ones are untouched', () => {
    const pure = palette(drawn(170)), lit = palette(drawn(254));
    for (let v = 1; v < 254; v++) {
        const blended = (peak: number) => (0xff000000 | Math.floor(v * peak / 254)) >>> 0;
        const back = undone(Uint32Array.of(...pure, blended(170)), 'chalk')[64] & 0xff;
        assert.ok(Math.abs(back - v) <= 2, `${v} came back as ${back}`);
        assert.equal(undone(Uint32Array.of(...lit, blended(254)), 'chalk')[64] & 0xff, v);
    }
});

test('emery and gabbro: every step of the fade gets the lit colours', () => {
    for (const [platform, off] of [['emery', 100], ['gabbro', 180]] as const) {
        for (let peak = off; peak <= 255; peak++) { assert.deepEqual(undone(palette(drawn(peak)), platform), palette(drawn(255)), `${platform}, ${peak}`); }
        for (const step of [1, 2, 3]) {
            for (const peak of [off, 255]) {
                const screen = (p: number) => Uint32Array.of(0xff000000, (0xff000000 | drawn(p)[step]) >>> 0);
                assert.deepEqual(undone(screen(peak), platform), screen(255), `${platform}, only step ${step}, ${peak}`);
            }
        }
    }
});

test('the other platforms: levels as in pebble-tool, lit screens unchanged', () => {
    for (const [platform, off, on] of [
        ['emery', [0, 33, 66, 100], [0, 85, 170, 255]], ['gabbro', [0, 60, 120, 180], [0, 85, 170, 255]],
        ['aplite', [0, 170, 170, 170], [0, 254, 254, 254]], ['diorite', [0, 170, 170, 170], [0, 226, 226, 226]], ['flint', [0, 180, 180, 180], [0, 255, 255, 255]],
    ] as const) {
        assert.deepEqual(undone(palette([...off]), platform), palette([...on]), platform);
        assert.deepEqual(undone(palette([...on]), platform), palette([...on]), `${platform}, lit`);
    }
});
