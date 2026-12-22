import type { Platform } from './pebble.js';

/** Brightest level on basalt and chalk: with the backlight on, and off. It slides from one to the other in about 0.3 s. */
const PEAK = 254, PEAK_OFF = 170;

/**
 * The other emulators' levels with the backlight off and what they are with it on, from pebble-tool's
 * screenshot.py. The two sets have no value in common, so a lit screen stays as it is.
 */
const OFF_LEVELS: Partial<Record<Platform, Record<number, number>>> = {
    emery: { 33: 85, 66: 170, 100: 255 },
    gabbro: { 60: 85, 120: 170, 180: 255 },
};
/** Black and white screens have one level: from it, dimmed, up to it, lit. */
const WHITE: Partial<Record<Platform, [off: number, on: number]>> = { aplite: [170, 254], diorite: [170, 226], flint: [180, 255] };

/**
 * Gives a screen (see GifEncoder for the format) the colours it has with the backlight on. The emulator draws it
 * darker once the watch's backlight goes off, which a recording should not show.
 */
export function undoDimming(pixels: Uint32Array, platform: Platform): void {
    const levels = Uint8Array.from({ length: 256 }, (_, v) => v);
    const white = WHITE[platform];
    if (white) {
        levels.fill(white[1], white[0]);
    } else if (OFF_LEVELS[platform]) {
        for (const [off, on] of Object.entries(OFF_LEVELS[platform])) { levels[Number(off)] = on; }
    } else {
        const peak = findPeak(pixels);
        if (peak === PEAK) { return; }
        for (let v = 1; v < 256; v++) { levels[v] = Math.min(PEAK, Math.floor((v + 0.5) * PEAK / peak)); }
        // Pure colours exactly; chalk's blended edges can be off by a level or two.
        for (const third of [1, 2, 3]) { levels[Math.floor(peak * third / 3)] = Math.floor(PEAK * third / 3); }
    }
    for (let i = 0; i < pixels.length; i++) {
        const p = pixels[i];
        pixels[i] = (p & 0xff000000 | levels[p >> 16 & 0xff] << 16 | levels[p >> 8 & 0xff] << 8 | levels[p & 0xff]) >>> 0;
    }
}

/**
 * How bright basalt or chalk is drawn: the peak whose levels (a third, two thirds and all of it, rounded down)
 * the most pixels have. Blended colours have others, but a screen is mostly pure ones.
 */
function findPeak(pixels: Uint32Array): number {
    const count = new Uint32Array(256);
    for (const p of pixels) { count[p & 0xff]++; count[p >> 8 & 0xff]++; count[p >> 16 & 0xff]++; }
    let best = PEAK, most = 0;
    for (let peak = PEAK; peak >= PEAK_OFF; peak--) {
        const n = count[peak] + count[Math.floor(peak * 2 / 3)] + count[Math.floor(peak / 3)];
        if (n > most) { most = n; best = peak; }
    }
    return best;
}
