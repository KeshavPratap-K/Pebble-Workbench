/**
 * Looping GIFs of a watch screen, without Node APIs, so that the window can use it. A Pebble screen has few
 * colours, so every frame carries its own exact palette. A frame holds only the rectangle that changed, with the
 * unchanged pixels in it transparent; each one is encoded when it is added, so only the output grows.
 *
 * Pixels are canvas RGBA bytes read as little-endian 32-bit numbers. Pixels with alpha 0 (the corners of a round
 * watch) stay transparent and have to be the same ones in every frame.
 */

/** The shortest time a frame is shown, 1/100 s: browsers slow down anything shorter. */
const MIN_DELAY = 2;
/** Colours in one frame; the 256th entry is the transparent one. */
const MAX_COLOURS = 255;
const TRANSPARENT = -1;

interface Pending { at: number; transparent: number | undefined; image: Uint8Array; }

export class GifEncoder {
    protected readonly chunks: Uint8Array[] = [];
    protected previous: Uint32Array | undefined;
    /** The newest frame: it is written when the next one, or the end, tells how long it was shown. */
    protected pending: Pending | undefined;
    protected bytes = 0;

    constructor(readonly width: number, readonly height: number) {
        this.write([...ascii('GIF89a'), ...u16(width), ...u16(height), 0x70, 0, 0]);
        this.write([0x21, 0xff, 11, ...ascii('NETSCAPE2.0'), 3, 1, 0, 0, 0]); // Loops for ever.
    }

    /** Bytes so far. */
    get size(): number { return this.bytes + (this.pending?.image.length ?? 0); }

    /**
     * Adds what the screen shows `ms` after the start. An unchanged screen adds nothing: the previous frame
     * lasts longer. So does one that changed too soon after it; the next call then has the change.
     */
    add(pixels: Uint32Array, ms: number): void {
        const at = Math.round(ms / 10);
        if (this.pending && at - this.pending.at < MIN_DELAY) { return; }
        const frame = this.encode(pixels);
        if (!frame) { return; }
        this.flush(at);
        this.pending = { at, ...frame };
        this.previous = pixels.slice();
    }

    /** Ends the last frame `ms` after the start and returns the file. */
    finish(ms: number): Uint8Array {
        this.flush(Math.round(ms / 10));
        this.write([0x3b]);
        const file = new Uint8Array(this.bytes);
        let offset = 0;
        for (const c of this.chunks) { file.set(c, offset); offset += c.length; }
        return file;
    }

    protected write(data: ArrayLike<number>): void {
        const chunk = Uint8Array.from(data);
        this.chunks.push(chunk);
        this.bytes += chunk.length;
    }

    protected flush(at: number): void {
        const frame = this.pending;
        if (!frame) { return; }
        this.pending = undefined;
        const delay = Math.min(0xffff, Math.max(MIN_DELAY, at - frame.at));
        // Disposal 1: the next frame is drawn over this one.
        this.write([0x21, 0xf9, 4, 1 << 2 | (frame.transparent === undefined ? 0 : 1), ...u16(delay), frame.transparent ?? 0, 0]);
        this.chunks.push(frame.image);
        this.bytes += frame.image.length;
    }

    /** The changed rectangle with its palette, or undefined when nothing changed. */
    protected encode(pixels: Uint32Array): Omit<Pending, 'at'> | undefined {
        const { width, height, previous } = this;
        let left = width, top = height, right = -1, bottom = -1;
        for (let i = 0; i < pixels.length; i++) {
            if (previous && pixels[i] === previous[i]) { continue; }
            const x = i % width, y = (i - x) / width;
            if (x < left) { left = x; }
            if (x > right) { right = x; }
            if (y < top) { top = y; }
            bottom = y;
        }
        if (right < 0) { return undefined; }
        const w = right - left + 1, h = bottom - top + 1;
        const drawn = new Int32Array(w * h);
        for (let y = 0, n = 0; y < h; y++) {
            for (let x = 0; x < w; x++, n++) {
                const i = (top + y) * width + left + x, p = pixels[i];
                drawn[n] = p >>> 24 === 0 || (previous && p === previous[i]) ? TRANSPARENT : p & 0xffffff;
            }
        }
        const { palette, indices } = indexColours(drawn);
        const transparent = indices.includes(palette.length) ? palette.length : undefined;
        let bits = 1;
        while (1 << bits < palette.length + (transparent === undefined ? 0 : 1)) { bits++; }
        const table = new Uint8Array(3 << bits);
        palette.forEach((c, i) => table.set([c & 0xff, c >> 8 & 0xff, c >> 16], i * 3));
        const head = [0x2c, ...u16(left), ...u16(top), ...u16(w), ...u16(h), 0x80 | bits - 1];
        const codeSize = Math.max(2, bits), data = lzw(indices, codeSize);
        const image = new Uint8Array(head.length + table.length + 1 + data.length);
        image.set(head);
        image.set(table, head.length);
        image[head.length + table.length] = codeSize;
        image.set(data, head.length + table.length + 1);
        return { transparent, image };
    }
}

/**
 * The colours used and each pixel's index; a transparent pixel gets the index after the last colour. Exact up to
 * MAX_COLOURS; above that (not seen on a Pebble screen) close colours are merged, by as few low bits as needed.
 */
function indexColours(pixels: Int32Array): { palette: number[]; indices: Uint8Array } {
    for (let dropped = 0; ; dropped++) {
        const low = (1 << dropped) - 1, mask = 0xffffff & ~(low * 0x010101);
        const palette: number[] = [], found = new Map<number, number>(), indices = new Uint8Array(pixels.length);
        let fits = true;
        for (let i = 0; i < pixels.length; i++) {
            const p = pixels[i];
            if (p === TRANSPARENT) { continue; }
            const key = p & mask;
            let index = found.get(key);
            if (index === undefined) {
                if (palette.length === MAX_COLOURS) { fits = false; break; }
                index = palette.length;
                found.set(key, index);
                palette.push(p); // The first colour of a merged group stands for all of it.
            }
            indices[i] = index;
        }
        if (!fits) { continue; }
        for (let i = 0; i < pixels.length; i++) { if (pixels[i] === TRANSPARENT) { indices[i] = palette.length; } }
        return { palette, indices };
    }
}

/** GIF's LZW: codes of growing width, in blocks of at most 255 bytes, with the empty block at the end. */
function lzw(indices: Uint8Array, minBits: number): Uint8Array {
    const clear = 1 << minBits, end = clear + 1;
    // At most 12 bits per pixel, a clear code now and then, and one length byte per 255.
    const out = new Uint8Array(Math.ceil(indices.length * 1.6) + 16);
    let size = 0, block = 0, buffer = 0, bits = 0;
    let width = minBits + 1, next = end + 1;
    let codes = new Map<number, number>();
    const byte = (b: number) => {
        if (size === block || size - block === 256) { block = size++; }
        out[size++] = b;
        out[block] = size - block - 1;
    };
    const emit = (code: number) => {
        buffer |= code << bits;
        bits += width;
        while (bits >= 8) { byte(buffer & 0xff); buffer >>>= 8; bits -= 8; }
    };
    emit(clear);
    let prefix = indices[0];
    for (let i = 1; i < indices.length; i++) {
        const key = prefix << 8 | indices[i], known = codes.get(key);
        if (known !== undefined) { prefix = known; continue; }
        emit(prefix);
        prefix = indices[i];
        if (next === 4096) {
            emit(clear);
            codes = new Map();
            width = minBits + 1;
            next = end + 1;
        } else {
            if (next === 1 << width) { width++; }
            codes.set(key, next++);
        }
    }
    emit(prefix);
    if (next === 1 << width && width < 12) { width++; }
    emit(end);
    if (bits) { byte(buffer & 0xff); }
    out[size++] = 0;
    return out.slice(0, size);
}

function ascii(text: string): number[] { return [...text].map(c => c.charCodeAt(0)); }
function u16(n: number): [number, number] { return [n & 0xff, n >> 8]; }
