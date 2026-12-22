import * as assert from 'node:assert/strict';

interface Frame { left: number; top: number; width: number; height: number; delay: number; colours: number[]; screen: number[]; }

/** A strict GIF reader for the tests: every frame with the whole screen after it, as 0xRRGGBB or -1 (transparent). */
export function readGif(gif: Uint8Array): { width: number; height: number; loops: number | undefined; frames: Frame[] } {
    const b = Buffer.from(gif);
    assert.equal(b.toString('latin1', 0, 6), 'GIF89a');
    const width = b.readUInt16LE(6), height = b.readUInt16LE(8);
    assert.equal(b[10] & 0x80, 0, 'no global palette');
    const screen = new Array<number>(width * height).fill(-1), frames: Frame[] = [];
    let at = 13, loops: number | undefined, control: { delay: number; transparent: number } | undefined;
    const blocks = () => { const parts: Buffer[] = []; while (b[at]) { parts.push(b.subarray(at + 1, at + 1 + b[at])); at += b[at] + 1; } at++; return Buffer.concat(parts); };
    for (; b[at] !== 0x3b;) {
        if (b[at] === 0x21 && b[at + 1] === 0xf9) {
            assert.equal(b[at + 3] >> 2 & 7, 1, 'frames are drawn over each other');
            control = { delay: b.readUInt16LE(at + 4), transparent: b[at + 3] & 1 ? b[at + 6] : -1 };
            at += 8;
        } else if (b[at] === 0x21) {
            assert.equal(b.toString('latin1', at + 3, at + 14), 'NETSCAPE2.0');
            loops = b.readUInt16LE(at + 16);
            at += 19;
        } else {
            assert.equal(b[at], 0x2c);
            const [left, top, w, h] = [1, 3, 5, 7].map(o => b.readUInt16LE(at + o)), entries = 2 << (b[at + 9] & 7);
            const colours = Array.from({ length: entries }, (_, i) => b.readUIntBE(at + 10 + i * 3, 3));
            at += 10 + entries * 3;
            const minBits = b[at++], indices = unpack(blocks(), minBits);
            assert.ok(control, 'every frame has a delay');
            assert.equal(indices.length, w * h);
            indices.forEach((c, i) => {
                if (c === control!.transparent) { return; }
                assert.ok(c < entries);
                screen[(top + Math.floor(i / w)) * width + left + i % w] = colours[c];
            });
            frames.push({ left, top, width: w, height: h, delay: control.delay, colours, screen: [...screen] });
            control = undefined;
        }
    }
    assert.equal(at, b.length - 1, 'nothing after the end');
    return { width, height, loops, frames };
}

function unpack(data: Buffer, minBits: number): number[] {
    const clear = 1 << minBits, end = clear + 1, out: number[] = [];
    let table: number[][] = [], width = minBits + 1, bit = 0, last: number[] | undefined;
    for (; ;) {
        let code = 0;
        for (let i = 0; i < width; i++, bit++) { assert.ok(bit >> 3 < data.length, 'the end code is there'); code |= (data[bit >> 3] >> (bit & 7) & 1) << i; }
        if (code === end) { assert.ok(data.length - Math.ceil(bit / 8) === 0, 'the end code is last'); return out; }
        if (code === clear) { table = Array.from({ length: end + 1 }, (_, i) => [i]); width = minBits + 1; last = undefined; continue; }
        assert.ok(code < table.length || (last && code === table.length), 'a known code');
        const entry = table[code] ?? [...last!, last![0]];
        out.push(...entry);
        if (last && table.length < 4096) { table.push([...last, entry[0]]); }
        if (table.length === 1 << width && width < 12) { width++; }
        last = entry;
    }
}
