import { undoDimming } from './backlight.js';
import type { Platform } from './pebble.js';

/**
 * What a real colour screen shows for each of the 64 Pebble colours, as 0xRRGGBB. In the order of the colours: red,
 * green, blue, each 0, 85, 170, 255 (a row is one red and green). One table serves all colour watches, so it is a close guide.
 *
 * Copied from pebble-tool 5.4.0, `ScreenshotCommand._correct_colours` in pebble_tool/commands/screenshot.py, which
 * `pebble screenshot` uses. MIT License, Copyright (c) 2015 Pebble Technology; its text is in third-party/source-notes.txt.
 */
const REAL_COLORS = [
    0x000000, 0x001e41, 0x004387, 0x0068ca, // 0, 0
    0x2b4a2c, 0x27514f, 0x16638d, 0x007dce, // 0, 85
    0x5e9860, 0x5c9b72, 0x57a5a2, 0x4cb4db, // 0, 170
    0x8ee391, 0x8ee69e, 0x8aebc0, 0x84f5f1, // 0, 255
    0x4a161b, 0x482748, 0x40488a, 0x2f6bcc, // 85, 0
    0x564e36, 0x545454, 0x4f6790, 0x4180d0, // 85, 85
    0x759a64, 0x759d76, 0x71a6a4, 0x69b5dd, // 85, 170
    0x9ee594, 0x9de7a0, 0x9becc2, 0x95f6f2, // 85, 255
    0x99353f, 0x983e5a, 0x955694, 0x8f74d2, // 170, 0
    0x9d5b4d, 0x9d6064, 0x9a7099, 0x9587d5, // 170, 85
    0xafa072, 0xaea382, 0xababab, 0xa7bae2, // 170, 170
    0xc9e89d, 0xc9eaa7, 0xc7f0c8, 0xc3f9f7, // 170, 255
    0xe35462, 0xe25874, 0xe16aa3, 0xde83dc, // 255, 0
    0xe66e6b, 0xe6727c, 0xe37fa7, 0xe194df, // 255, 85
    0xf1aa86, 0xf1ad93, 0xefb5b8, 0xecc3eb, // 255, 170
    0xffeeab, 0xfff1b5, 0xfff6d3, 0xffffff, // 255, 255
];

/** The same as canvas pixels (see GifEncoder for the format) without alpha. */
const PIXELS = Uint32Array.from(REAL_COLORS, c => (c & 0xff) << 16 | c & 0xff00 | c >> 16);
/** Which of a colour's four steps a level is: the emulators draw full brightness as 254 or 255. */
const STEP = Uint8Array.from({ length: 256 }, (_, v) => Math.round(v / 85));

/**
 * Gives the screen of a colour watch (see GifEncoder for the format) the colours of a real one. A screen that the
 * emulator draws darker, with the backlight off, stays as much darker.
 */
export function showRealColors(pixels: Uint32Array, platform: Platform): void {
    const lit = pixels.slice();
    undoDimming(lit, platform);
    // Neighbours mostly have the same colour.
    let last = 0, shown = 0;
    for (let i = 0; i < pixels.length; i++) {
        const p = pixels[i];
        if (p !== last) {
            last = p;
            const l = lit[i], real = PIXELS[STEP[l & 0xff] << 4 | STEP[l >> 8 & 0xff] << 2 | STEP[l >> 16 & 0xff]];
            const k = p === l ? 1 : brightest(p) / brightest(l);
            shown = (p & 0xff000000 | Math.round((real >> 16) * k) << 16 | Math.round((real >> 8 & 0xff) * k) << 8 | Math.round((real & 0xff) * k)) >>> 0;
        }
        pixels[i] = shown;
    }
}

const brightest = (p: number): number => Math.max(p & 0xff, p >> 8 & 0xff, p >> 16 & 0xff);
