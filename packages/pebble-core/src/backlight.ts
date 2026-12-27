import type { Platform } from './pebble.js';

/** Colour screens: the brightest level with the backlight off and on. It slides from one to the other in about 0.3 s. */
const PEAKS: Partial<Record<Platform, [off: number, on: number]>> = { basalt: [170, 254], chalk: [170, 254], emery: [100, 255], gabbro: [180, 255] };
/** Black and white screens have one level: from it, dimmed, up to it, lit. */
const WHITE: Partial<Record<Platform, [off: number, on: number]>> = { aplite: [170, 254], diorite: [170, 226], flint: [180, 255] };

/**
 * Gives a screen (see GifEncoder for the format) the colours it has with the backlight on. The emulator draws it
 * darker once the watch's backlight goes off, which a recording should not show.
 */
export function undoDimming(pixels: Uint32Array, platform: Platform): void {
    const levels = Uint8Array.from({ length: 256 }, (_, v) => v);
    const white = WHITE[platform], peaks = PEAKS[platform];
    if (white) {
        levels.fill(white[1], white[0]);
    } else if (peaks) {
        const on = peaks[1], peak = findPeak(pixels, peaks);
        if (peak === on) { return; }
        for (let v = 1; v < 256; v++) { levels[v] = Math.min(on, Math.floor((v + 0.5) * on / peak)); }
        // Pure colours exactly; chalk's blended edges can be off by a level or two.
        for (const third of [1, 2, 3]) { levels[Math.floor(peak * third / 3)] = Math.floor(on * third / 3); }
    }
    for (let i = 0; i < pixels.length; i++) {
        const p = pixels[i];
        pixels[i] = (p & 0xff000000 | levels[p >> 16 & 0xff] << 16 | levels[p >> 8 & 0xff] << 8 | levels[p & 0xff]) >>> 0;
    }
}

/**
 * How bright a colour screen is drawn: the peak whose levels (a third, two thirds and all of it, rounded down)
 * the most pixels have. Blended colours have others, but a screen is mostly pure ones. One with a single level can
 * fit several peaks: fully on and off come first, as the fade is short.
 */
function findPeak(pixels: Uint32Array, [off, on]: [off: number, on: number]): number {
    const count = new Uint32Array(256);
    for (const p of pixels) { count[p & 0xff]++; count[p >> 8 & 0xff]++; count[p >> 16 & 0xff]++; }
    let best = on, most = 0;
    for (const peak of [on, ...Array.from({ length: on - off }, (_, i) => off + i)]) {
        const n = count[peak] + count[Math.floor(peak * 2 / 3)] + count[Math.floor(peak / 3)];
        if (n > most) { most = n; best = peak; }
    }
    return best;
}
