import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { undoDimming } from './backlight.js';
import type { Platform } from './pebble.js';
import { showRealColors } from './real-colors.js';

/** pebble-tool's table: red, green and blue of the 64 colours, blue changing fastest. */
const REAL = [
    [0, 0, 0], [0, 30, 65], [0, 67, 135], [0, 104, 202],
    [43, 74, 44], [39, 81, 79], [22, 99, 141], [0, 125, 206],
    [94, 152, 96], [92, 155, 114], [87, 165, 162], [76, 180, 219],
    [142, 227, 145], [142, 230, 158], [138, 235, 192], [132, 245, 241],
    [74, 22, 27], [72, 39, 72], [64, 72, 138], [47, 107, 204],
    [86, 78, 54], [84, 84, 84], [79, 103, 144], [65, 128, 208],
    [117, 154, 100], [117, 157, 118], [113, 166, 164], [105, 181, 221],
    [158, 229, 148], [157, 231, 160], [155, 236, 194], [149, 246, 242],
    [153, 53, 63], [152, 62, 90], [149, 86, 148], [143, 116, 210],
    [157, 91, 77], [157, 96, 100], [154, 112, 153], [149, 135, 213],
    [175, 160, 114], [174, 163, 130], [171, 171, 171], [167, 186, 226],
    [201, 232, 157], [201, 234, 167], [199, 240, 200], [195, 249, 247],
    [227, 84, 98], [226, 88, 116], [225, 106, 163], [222, 131, 220],
    [230, 110, 107], [230, 114, 124], [227, 127, 167], [225, 148, 223],
    [241, 170, 134], [241, 173, 147], [239, 181, 184], [236, 195, 235],
    [255, 238, 171], [255, 241, 181], [255, 246, 211], [255, 255, 255],
];
const pixel = ([r, g, b]: readonly number[]) => (0xff000000 | b << 16 | g << 8 | r) >>> 0;
/** The 64 colours as the emulator draws them, with the given level for each of the four steps. */
const drawn = (levels: readonly number[]) => Uint32Array.from({ length: 64 }, (_, i) => pixel([levels[i >> 4], levels[i >> 2 & 3], levels[i & 3]]));
const shown = (pixels: Uint32Array, platform: Platform) => { const p = pixels.slice(); showRealColors(p, platform); return p; };

const LIT = { basalt: [0, 84, 169, 254], chalk: [0, 84, 169, 254], emery: [0, 85, 170, 255], gabbro: [0, 85, 170, 255] } as const;
const DIMMED = { basalt: [0, 56, 113, 170], chalk: [0, 56, 113, 170], emery: [0, 33, 66, 100], gabbro: [0, 60, 120, 180] } as const;
const PLATFORMS = ['basalt', 'chalk', 'emery', 'gabbro'] as const;

test('all 64 colours are those of pebble-tool, on every colour watch', () => {
    for (const platform of PLATFORMS) { assert.deepEqual(shown(drawn(LIT[platform]), platform), Uint32Array.from(REAL, pixel), platform); }
    // The examples by name, in case the table above is in the wrong order.
    for (const [raw, real] of [[[255, 0, 0], [227, 84, 98]], [[0, 255, 0], [142, 227, 145]], [[0, 0, 255], [0, 104, 202]], [[255, 255, 0], [255, 238, 171]]]) {
        assert.deepEqual(shown(Uint32Array.of(pixel(raw)), 'emery'), Uint32Array.of(pixel(real)));
    }
});

test('black, white and transparent pixels stay as they are', () => {
    const pixels = Uint32Array.of(0xff000000, 0xffffffff, 0xff000000, 0);
    assert.deepEqual(shown(pixels, 'emery'), pixels);
});

test('with the backlight off the colours are the same ones, only darker', () => {
    for (const platform of PLATFORMS) {
        const k = DIMMED[platform][3] / LIT[platform][3];
        shown(drawn(DIMMED[platform]), platform).forEach((p, i) => {
            for (const c of [0, 1, 2]) { assert.ok(Math.abs((p >> 8 * c & 0xff) - REAL[i][c] * k) <= 2.5, `${platform}, colour ${i}: ${p.toString(16)}`); }
        });
    }
});

test('a recording, with the dimming undone first, has the lit colours', () => {
    for (const platform of PLATFORMS) {
        const pixels = drawn(DIMMED[platform]);
        undoDimming(pixels, platform);
        assert.deepEqual(shown(pixels, platform), Uint32Array.from(REAL, pixel), platform);
    }
});
