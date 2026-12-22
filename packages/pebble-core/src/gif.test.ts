import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { GifEncoder } from './gif.js';
import { readGif } from './gif-test-support.js';

/** Canvas pixels of 0xRRGGBB colours (-1: transparent). */
const canvas = (colours: number[]) => Uint32Array.from(colours, c => c < 0 ? 0 : (0xff000000 | (c & 0xff) << 16 | c & 0xff00 | c >> 16) >>> 0);
/** Repeatable noise. */
const random = (seed: number) => () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 8;

test('a recording has exact colours, delays from the clock, and loops', () => {
    const red = 0xff0000, green = 0x00ff00, blue = 0x0000ff;
    const a = [red, red, green, red, red, red], b = [red, blue, green, red, red, red], gif = new GifEncoder(3, 2);
    gif.add(canvas(a), 0);
    gif.add(canvas(a), 50);
    gif.add(canvas(a), 1000);
    gif.add(canvas(b), 1234);
    gif.add(canvas(a), 1290);
    const r = readGif(gif.finish(2000));
    assert.deepEqual([r.width, r.height, r.loops], [3, 2, 0]);
    assert.deepEqual(r.frames.map(f => f.screen), [a, b, a]);
    // 0-1.23 s, 1.23-1.29 s, 1.29-2 s: unchanged screens add no frame, and rounding does not add up.
    assert.deepEqual(r.frames.map(f => f.delay), [123, 6, 71]);
    // Only the pixel that changed is stored.
    assert.deepEqual(r.frames.map(f => [f.left, f.top, f.width, f.height]), [[0, 0, 3, 2], [1, 0, 1, 1], [1, 0, 1, 1]]);
    assert.deepEqual(r.frames[0].colours, [red, green]);
});

test('unchanged pixels inside the changed rectangle and round corners are transparent', () => {
    const a = [-1, 1, 2, 3, 4, 5, 6, 7, -1], b = [-1, 9, 2, 3, 4, 5, 6, 9, -1], gif = new GifEncoder(3, 3);
    gif.add(canvas(a), 0);
    gif.add(canvas(b), 100);
    const { frames } = readGif(gif.finish(200));
    assert.deepEqual(frames.map(f => f.screen), [a, b]);
    assert.deepEqual([frames[1].top, frames[1].height, frames[1].width], [0, 3, 1]);
    assert.equal(frames[1].colours.length, 2);
});

test('a change right after the previous frame is kept for the next picture, and no delay is too short', () => {
    const gif = new GifEncoder(1, 1);
    gif.add(canvas([1]), 0);
    gif.add(canvas([2]), 8);
    gif.add(canvas([2]), 50);
    const { frames } = readGif(gif.finish(50));
    assert.deepEqual(frames.map(f => [f.screen[0], f.delay]), [[1, 5], [2, 2]]);
});

test('screens of any size and number of colours are decoded as they were', () => {
    // Up to more than 4096 codes, where the code table starts again, and across every code width.
    for (const [width, height] of [[1, 1], [2, 1], [7, 5], [16, 16], [144, 168], [180, 180]]) {
        for (const colours of [1, 2, 3, 4, 5, 16, 64, 160, 255]) {
            const next = random(width * colours), gif = new GifEncoder(width, height), screens: number[][] = [];
            for (let f = 0; f < 3; f++) {
                screens.push(Array.from({ length: width * height }, () => next() % colours * 0x0305));
                gif.add(canvas(screens[f]), f * 50);
            }
            const shown = readGif(gif.finish(150)).frames.map(f => f.screen);
            assert.deepEqual(shown.at(-1), screens[2], `${width}x${height}, ${colours} colours`);
            assert.deepEqual(shown[0], screens[0]);
        }
    }
});

test('the end code has the right width at every length', () => {
    for (let n = 1; n < 700; n++) {
        const next = random(n), colours = Array.from({ length: n }, () => next() % 4), gif = new GifEncoder(n, 1);
        gif.add(canvas(colours), 0);
        assert.deepEqual(readGif(gif.finish(50)).frames[0].screen, colours);
    }
});

test('with more colours than a palette holds, close ones are merged', () => {
    const colours = Array.from({ length: 4096 }, (_, i) => (i & 63) << 18 | (i >> 6) << 10), gif = new GifEncoder(64, 64);
    gif.add(canvas(colours), 0);
    const { screen } = readGif(gif.finish(50)).frames[0];
    const off = Math.max(...screen.flatMap((c, i) => [16, 8, 0].map(s => Math.abs((c >> s & 0xff) - (colours[i] >> s & 0xff)))));
    assert.ok(off < 32, `off by ${off}`);
});
