import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as zlib from 'node:zlib';

/**
 * A streaming .xz decoder (the xz container with LZMA2 blocks), because Node has no xz and `wsl --import`
 * must be given a plain or gzip tar. It checks everything the format lets it check: the header and index
 * checksums, each block's size and integrity check (CRC32, CRC64 or SHA-256), the index against the blocks
 * that were decoded, and the footer, so a truncated or damaged file is reported and never half-accepted.
 * Only what `xz` produces for a tar is supported: LZMA2 as the only filter, no BCJ or delta filters.
 * Memory is bounded by the dictionary size the file declares (refused above `maxDictionary`).
 */

export type XzErrorCode = 'corrupt' | 'truncated' | 'unsupported' | 'limit';

export class XzError extends Error {
    constructor(readonly code: XzErrorCode, message: string) { super(message); this.name = 'XzError'; }
}

export interface XzOptions {
    /** Largest LZMA2 dictionary accepted (default 256 MiB; `xz -9` uses 64 MiB). */
    maxDictionary?: number;
}

const HEADER_MAGIC = Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]);
const FOOTER_MAGIC = Buffer.from('YZ');

const crc32 = (data: Uint8Array, start = 0): number => zlib.crc32(data, start);

// ---- CRC64 (ECMA-182, as in xz) on two 32-bit halves, to stay out of BigInt in the hot path ----
const CRC64_LO = new Uint32Array(256);
const CRC64_HI = new Uint32Array(256);
(() => {
    const polyLo = 0xd7870f42, polyHi = 0xc96c5795;
    for (let i = 0; i < 256; i++) {
        let lo = i, hi = 0;
        for (let k = 0; k < 8; k++) {
            const carry = lo & 1;
            lo = ((lo >>> 1) | (hi << 31)) >>> 0;
            hi >>>= 1;
            if (carry) { lo = (lo ^ polyLo) >>> 0; hi = (hi ^ polyHi) >>> 0; }
        }
        CRC64_LO[i] = lo;
        CRC64_HI[i] = hi;
    }
})();

class Crc64 {
    private lo = 0xffffffff;
    private hi = 0xffffffff;
    update(data: Uint8Array): void {
        let { lo, hi } = this;
        for (let i = 0; i < data.length; i++) {
            const index = (lo ^ data[i]) & 0xff;
            lo = (((lo >>> 8) | (hi << 24)) ^ CRC64_LO[index]) >>> 0;
            hi = ((hi >>> 8) ^ CRC64_HI[index]) >>> 0;
        }
        this.lo = lo;
        this.hi = hi;
    }
    /** The value as the 8 bytes xz stores (little endian). */
    digest(): Buffer {
        const out = Buffer.alloc(8);
        out.writeUInt32LE((this.lo ^ 0xffffffff) >>> 0, 0);
        out.writeUInt32LE((this.hi ^ 0xffffffff) >>> 0, 4);
        return out;
    }
}

const CHECK_SIZE: Record<number, number> = { 0: 0, 1: 4, 4: 8, 10: 32 };

interface Checker { update(data: Buffer): void; digest(): Buffer }

function makeChecker(type: number): Checker | undefined {
    if (type === 0) { return undefined; }
    if (type === 1) {
        let value = 0;
        return { update: d => { value = crc32(d, value); }, digest: () => { const b = Buffer.alloc(4); b.writeUInt32LE(value >>> 0); return b; } };
    }
    if (type === 4) { const c = new Crc64(); return { update: d => c.update(d), digest: () => c.digest() }; }
    const h = createHash('sha256');
    return { update: d => { h.update(d); }, digest: () => h.digest() };
}

// ---- Input ----

/** Exact-length reads over an async stream of buffers. */
class Reader {
    private buf: Buffer = Buffer.alloc(0);
    private off = 0;
    private done = false;
    private readonly iterator: AsyncIterator<Buffer>;
    /** Bytes consumed so far (for sizes). */
    consumed = 0;
    /** When set, the bytes read are also kept here (to check a checksum over them). */
    tape?: Buffer[];

    constructor(source: AsyncIterable<Buffer | Uint8Array>) { this.iterator = (source as AsyncIterable<Buffer>)[Symbol.asyncIterator](); }

    private async fill(n: number): Promise<boolean> {
        while (this.buf.length - this.off < n) {
            if (this.done) { return false; }
            const next = await this.iterator.next();
            if (next.done) { this.done = true; return false; }
            const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
            this.buf = this.off === 0 && this.buf.length === 0 ? chunk : Buffer.concat([this.buf.subarray(this.off), chunk]);
            this.off = 0;
        }
        return true;
    }

    async read(n: number, what: string): Promise<Buffer> {
        if (n === 0) { return Buffer.alloc(0); }
        if (!await this.fill(n)) { throw new XzError('truncated', `The file ends inside ${what}.`); }
        const out = this.buf.subarray(this.off, this.off + n);
        this.off += n;
        this.consumed += n;
        this.tape?.push(out);
        return out;
    }

    /** The next `n` bytes without consuming them, or fewer at the end of the input. */
    async peek(n: number): Promise<Buffer> {
        await this.fill(n);
        return this.buf.subarray(this.off, Math.min(this.buf.length, this.off + n));
    }

    async atEnd(): Promise<boolean> { return !await this.fill(1); }
}

/** A variable-length integer (7 bits per byte, little endian), up to 63 bits. */
async function readVli(r: Reader, what: string): Promise<{ value: number; bytes: number }> {
    let value = 0, shift = 1, bytes = 0;
    for (;;) {
        const b = (await r.read(1, what))[0];
        bytes++;
        value += (b & 0x7f) * shift;
        if (!(b & 0x80)) { break; }
        shift *= 128;
        if (bytes >= 9) { throw new XzError('corrupt', `A size in ${what} is not valid.`); }
    }
    if (!Number.isSafeInteger(value)) { throw new XzError('unsupported', `A size in ${what} is too large.`); }
    return { value, bytes };
}

function parseVli(buf: Buffer, pos: number, what: string): { value: number; next: number } {
    let value = 0, shift = 1, p = pos;
    for (;;) {
        if (p >= buf.length) { throw new XzError('corrupt', `${what} ends inside a size.`); }
        const b = buf[p++];
        value += (b & 0x7f) * shift;
        if (!(b & 0x80)) { break; }
        shift *= 128;
        if (p - pos >= 9) { throw new XzError('corrupt', `A size in ${what} is not valid.`); }
    }
    return { value, next: p };
}

// ---- LZMA2 / LZMA ----

const PROB_INIT = 1024;
const LEN_PROBS = 2 + (16 << 3) + (16 << 3) + 256;

class Lzma2Decoder {
    readonly size: number;
    private readonly dict: Uint8Array;
    private pos = 0;
    /** Bytes written since the last dictionary reset (positions in contexts, and how far a match may reach). */
    private total = 0;
    private needDictReset = true;
    private needProps = true;
    private lc = 0; private lp = 0; private pb = 0;
    private literal = new Uint16Array(0);
    private readonly isMatch = new Uint16Array(12 << 4);
    private readonly isRep = new Uint16Array(12);
    private readonly isRepG0 = new Uint16Array(12);
    private readonly isRepG1 = new Uint16Array(12);
    private readonly isRepG2 = new Uint16Array(12);
    private readonly isRep0Long = new Uint16Array(12 << 4);
    private readonly posSlot = new Uint16Array(4 << 6);
    private readonly posSpecial = new Uint16Array(115);
    private readonly align = new Uint16Array(16);
    private readonly lenProbs = new Uint16Array(LEN_PROBS);
    private readonly repLenProbs = new Uint16Array(LEN_PROBS);
    private state = 0;
    private rep0 = 0; private rep1 = 0; private rep2 = 0; private rep3 = 0;
    // Range decoder of the chunk being decoded.
    private input: Buffer = Buffer.alloc(0);
    private ip = 0;
    private range = 0;
    private code = 0;

    constructor(dictionary: number) {
        // A multiple of 16 keeps "position since reset" and "position in the buffer" equal modulo the 4 bits that contexts use.
        this.size = Math.max(4096, (dictionary + 15) & ~15);
        this.dict = new Uint8Array(this.size);
    }

    /** An uncompressed chunk (control 1 or 2). */
    copyChunk(data: Buffer, reset: boolean): Buffer {
        if (reset) { this.pos = 0; this.total = 0; this.needDictReset = false; } else if (this.needDictReset) { throw new XzError('corrupt', 'A data chunk comes before the dictionary was reset.'); }
        for (let i = 0; i < data.length; i++) {
            this.dict[this.pos] = data[i];
            if (++this.pos === this.size) { this.pos = 0; }
        }
        this.total += data.length;
        return Buffer.from(data);
    }

    /** An LZMA chunk (control 0x80 and up): resets as the control byte says, then decodes `outSize` bytes. */
    lzmaChunk(control: number, props: number | undefined, data: Buffer, outSize: number): Buffer {
        const mode = (control >> 5) & 3;
        if (mode === 3) { this.pos = 0; this.total = 0; this.needDictReset = false; } else if (this.needDictReset) { throw new XzError('corrupt', 'An LZMA chunk comes before the dictionary was reset.'); }
        if (mode >= 2) {
            let d = props!;
            if (d > 224) { throw new XzError('corrupt', 'The LZMA properties are not valid.'); }
            this.pb = Math.floor(d / 45); d -= this.pb * 45;
            this.lp = Math.floor(d / 9); this.lc = d - this.lp * 9;
            if (this.lc + this.lp > 4) { throw new XzError('unsupported', 'LZMA2 allows at most 4 literal context and position bits together.'); }
            this.literal = new Uint16Array(0x300 << (this.lc + this.lp));
            this.needProps = false;
        } else if (this.needProps) { throw new XzError('corrupt', 'An LZMA chunk has no properties.'); }
        if (mode >= 1) { this.resetState(); }
        this.input = data;
        this.ip = 0;
        this.initRange();
        // A chunk can be larger than the dictionary, so its bytes are copied out as they are produced.
        const out = Buffer.allocUnsafe(outSize);
        this.decode(outSize, out);
        if (this.ip !== data.length) { throw new XzError('corrupt', 'An LZMA chunk has the wrong size.'); }
        return out;
    }

    private resetState(): void {
        for (const p of [this.literal, this.isMatch, this.isRep, this.isRepG0, this.isRepG1, this.isRepG2, this.isRep0Long, this.posSlot, this.posSpecial, this.align, this.lenProbs, this.repLenProbs]) { p.fill(PROB_INIT); }
        this.state = 0;
        this.rep0 = this.rep1 = this.rep2 = this.rep3 = 0;
    }

    private initRange(): void {
        if (this.input.length < 5 || this.input[0] !== 0) { throw new XzError('corrupt', 'An LZMA chunk does not start correctly.'); }
        this.code = this.input.readUInt32BE(1);
        this.range = 0xffffffff;
        this.ip = 5;
    }

    private bit(probs: Uint16Array, index: number): number {
        const p = probs[index];
        const bound = (this.range >>> 11) * p;
        let result: number;
        if (this.code < bound) {
            this.range = bound;
            probs[index] = p + ((2048 - p) >>> 5);
            result = 0;
        } else {
            this.range -= bound;
            this.code -= bound;
            probs[index] = p - (p >>> 5);
            result = 1;
        }
        if (this.range < 0x1000000) {
            this.range = (this.range << 8) >>> 0;
            this.code = ((this.code << 8) | (this.input[this.ip++] ?? 0)) >>> 0;
        }
        return result;
    }

    private tree(probs: Uint16Array, offset: number, bits: number): number {
        let m = 1;
        for (let i = 0; i < bits; i++) { m = (m << 1) | this.bit(probs, offset + m); }
        return m - (1 << bits);
    }

    private reverseTree(probs: Uint16Array, offset: number, bits: number): number {
        let m = 1, result = 0;
        for (let i = 0; i < bits; i++) { const b = this.bit(probs, offset + m); m = (m << 1) | b; result |= b << i; }
        return result;
    }

    private direct(bits: number): number {
        let result = 0;
        for (let i = 0; i < bits; i++) {
            this.range >>>= 1;
            let b = 0;
            if (this.code >= this.range) { this.code -= this.range; b = 1; }
            result = result * 2 + b;
            if (this.range < 0x1000000) {
                this.range = (this.range << 8) >>> 0;
                this.code = ((this.code << 8) | (this.input[this.ip++] ?? 0)) >>> 0;
            }
        }
        return result;
    }

    private length(probs: Uint16Array, posState: number): number {
        if (this.bit(probs, 0) === 0) { return this.tree(probs, 2 + (posState << 3), 3); }
        if (this.bit(probs, 1) === 0) { return 8 + this.tree(probs, 2 + (16 << 3) + (posState << 3), 3); }
        return 16 + this.tree(probs, 2 + (32 << 3), 8);
    }

    private decode(outSize: number, out: Buffer): void {
        const { dict, size } = this;
        const pbMask = (1 << this.pb) - 1, lpMask = (1 << this.lp) - 1, lc = this.lc;
        let produced = 0;
        let pos = this.pos, total = this.total;
        const put = (byte: number) => { dict[pos] = byte; out[produced] = byte; if (++pos === size) { pos = 0; } total++; produced++; };
        while (produced < outSize) {
            if (this.ip > this.input.length + 4) { throw new XzError('corrupt', 'An LZMA chunk is shorter than its data needs.'); }
            const posState = total & pbMask;
            const state = this.state;
            if (this.bit(this.isMatch, (state << 4) + posState) === 0) {
                const prev = total === 0 ? 0 : dict[pos === 0 ? size - 1 : pos - 1];
                const base = 0x300 * (((total & lpMask) << lc) + (prev >>> (8 - lc)));
                let symbol = 1;
                if (state >= 7) {
                    let matchByte = dict[(pos - this.rep0 - 1 + size) % size];
                    let offset = 0x100;
                    do {
                        matchByte <<= 1;
                        const matchBit = matchByte & offset;
                        const b = this.bit(this.literal, base + offset + matchBit + symbol);
                        symbol = (symbol << 1) | b;
                        offset &= b ? matchBit : ~matchBit;
                    } while (symbol < 0x100);
                } else {
                    do { symbol = (symbol << 1) | this.bit(this.literal, base + symbol); } while (symbol < 0x100);
                }
                put(symbol & 0xff);
                this.state = state < 4 ? 0 : state < 10 ? state - 3 : state - 6;
                continue;
            }
            let len: number;
            if (this.bit(this.isRep, state) === 0) {
                this.rep3 = this.rep2; this.rep2 = this.rep1; this.rep1 = this.rep0;
                len = this.length(this.lenProbs, posState);
                this.state = state < 7 ? 7 : 10;
                const lenState = len < 4 ? len : 3;
                const slot = this.tree(this.posSlot, lenState << 6, 6);
                if (slot < 4) { this.rep0 = slot; } else {
                    const direct = (slot >>> 1) - 1;
                    let distance = (2 | (slot & 1)) * 2 ** direct;
                    if (slot < 14) { distance += this.reverseTree(this.posSpecial, distance - slot - 1, direct); } else {
                        distance += this.direct(direct - 4) * 16;
                        distance += this.reverseTree(this.align, 0, 4);
                    }
                    this.rep0 = distance;
                }
                if (this.rep0 === 0xffffffff) { throw new XzError('corrupt', 'An LZMA chunk has an end marker, which LZMA2 does not allow.'); }
            } else {
                if (total === 0) { throw new XzError('corrupt', 'A repeated match comes before any data.'); }
                if (this.bit(this.isRepG0, state) === 0) {
                    if (this.bit(this.isRep0Long, (state << 4) + posState) === 0) {
                        if (this.rep0 >= total || this.rep0 >= size) { throw new XzError('corrupt', 'A match reaches before the start of the data.'); }
                        this.state = state < 7 ? 9 : 11;
                        put(dict[(pos - this.rep0 - 1 + size) % size]);
                        continue;
                    }
                } else {
                    let distance: number;
                    if (this.bit(this.isRepG1, state) === 0) { distance = this.rep1; } else {
                        if (this.bit(this.isRepG2, state) === 0) { distance = this.rep2; } else { distance = this.rep3; this.rep3 = this.rep2; }
                        this.rep2 = this.rep1;
                    }
                    this.rep1 = this.rep0;
                    this.rep0 = distance;
                }
                len = this.length(this.repLenProbs, posState);
                this.state = state < 7 ? 8 : 11;
            }
            len += 2;
            if (this.rep0 >= total || this.rep0 >= size) { throw new XzError('corrupt', 'A match reaches before the start of the data.'); }
            if (produced + len > outSize) { throw new XzError('corrupt', 'A match runs past the end of its chunk.'); }
            let src = pos - this.rep0 - 1;
            if (src < 0) { src += size; }
            for (let i = 0; i < len; i++) {
                out[produced + i] = dict[pos] = dict[src];
                if (++pos === size) { pos = 0; }
                if (++src === size) { src = 0; }
            }
            total += len;
            produced += len;
        }
        this.pos = pos;
        this.total = total;
    }
}

/** The dictionary size an LZMA2 filter declares in its one property byte. */
export function lzma2DictionarySize(byte: number): number {
    const bits = byte & 0x3f;
    if (bits > 40) { throw new XzError('corrupt', 'The LZMA2 dictionary size is not valid.'); }
    return bits === 40 ? 0xffffffff : (2 | (bits & 1)) * 2 ** ((bits >>> 1) + 11);
}

// ---- The container ----

interface BlockRecord { unpadded: number; uncompressed: number }

async function* decodeBlock(r: Reader, header: Buffer, checkType: number, maxDictionary: number, record: BlockRecord): AsyncGenerator<Buffer> {
    const headerSize = header.length;
    const flags = header[1];
    const filters = (flags & 3) + 1;
    let p = 2;
    let declaredCompressed: number | undefined, declaredUncompressed: number | undefined;
    if (flags & 0x40) { const v = parseVli(header, p, 'a block header'); declaredCompressed = v.value; p = v.next; }
    if (flags & 0x80) { const v = parseVli(header, p, 'a block header'); declaredUncompressed = v.value; p = v.next; }
    if (flags & 0x3c) { throw new XzError('unsupported', 'A block header uses flags this decoder does not know.'); }
    let dictionary = 0;
    for (let i = 0; i < filters; i++) {
        const id = parseVli(header, p, 'a block header'); p = id.next;
        const propSize = parseVli(header, p, 'a block header'); p = propSize.next;
        if (id.value !== 0x21 || filters !== 1) { throw new XzError('unsupported', `The file uses a filter (id ${id.value}) other than plain LZMA2, which is not supported.`); }
        if (propSize.value !== 1 || p >= headerSize - 4) { throw new XzError('corrupt', 'The LZMA2 filter properties are not valid.'); }
        dictionary = lzma2DictionarySize(header[p]);
        p += 1;
    }
    for (let i = p; i < headerSize - 4; i++) { if (header[i] !== 0) { throw new XzError('corrupt', 'A block header has non-zero padding.'); } }
    if (dictionary > maxDictionary) { throw new XzError('limit', `The file needs a ${Math.round(dictionary / 1048576)} MiB dictionary; at most ${Math.round(maxDictionary / 1048576)} MiB is accepted.`); }

    const decoder = new Lzma2Decoder(dictionary);
    const checker = makeChecker(checkType);
    const startConsumed = r.consumed;
    let uncompressed = 0;
    let props: number | undefined;
    for (;;) {
        const control = (await r.read(1, 'a data block'))[0];
        if (control === 0) { break; }
        let out: Buffer;
        if (control < 0x80) {
            if (control > 2) { throw new XzError('corrupt', 'A data block has an unknown chunk type.'); }
            const n = (await r.read(2, 'a data block')).readUInt16BE(0) + 1;
            out = decoder.copyChunk(await r.read(n, 'a data block'), control === 1);
        } else {
            const rest = await r.read(4, 'a data block');
            const outSize = (((control & 0x1f) << 16) | rest.readUInt16BE(0)) + 1;
            const inSize = rest.readUInt16BE(2) + 1;
            if (((control >> 5) & 3) >= 2) { props = (await r.read(1, 'a data block'))[0]; }
            out = decoder.lzmaChunk(control, props, await r.read(inSize, 'a data block'), outSize);
        }
        uncompressed += out.length;
        checker?.update(out);
        yield out;
    }
    const compressed = r.consumed - startConsumed;
    await r.read((4 - (compressed % 4)) % 4, 'a data block padding');
    const checkSize = CHECK_SIZE[checkType];
    const stored = await r.read(checkSize, 'a block check');
    if (declaredCompressed !== undefined && declaredCompressed !== compressed) { throw new XzError('corrupt', 'A block does not have the compressed size its header declares.'); }
    if (declaredUncompressed !== undefined && declaredUncompressed !== uncompressed) { throw new XzError('corrupt', 'A block does not have the uncompressed size its header declares.'); }
    if (checker && !checker.digest().equals(stored)) { throw new XzError('corrupt', 'A block failed its integrity check: the file is damaged.'); }
    record.unpadded = headerSize + compressed + checkSize;
    record.uncompressed = uncompressed;
}

/**
 * Decodes `source` (the bytes of an .xz file) to the original bytes. Throws `XzError` for a file that is
 * truncated, damaged or unsupported, after the last good block was yielded; the consumer must treat any
 * error as "the output so far is not the file".
 */
export async function* decodeXz(source: AsyncIterable<Buffer | Uint8Array>, options: XzOptions = {}): AsyncGenerator<Buffer> {
    const maxDictionary = options.maxDictionary ?? 256 * 1024 ** 2;
    const r = new Reader(source);
    let streams = 0;
    for (;;) {
        // Stream padding: zero bytes in multiples of four between streams and at the end.
        if (streams > 0) {
            for (;;) {
                const next = await r.peek(4);
                if (next.length === 0) { break; }
                if (next.length === 4 && next.every(b => b === 0)) { await r.read(4, 'stream padding'); continue; }
                if (next.every(b => b === 0)) { throw new XzError('corrupt', 'The padding after the last stream is not a multiple of four bytes.'); }
                break;
            }
            if (await r.atEnd()) { return; }
        }
        const header = await r.read(12, 'the stream header');
        if (!header.subarray(0, 6).equals(HEADER_MAGIC)) {
            throw new XzError(streams === 0 ? 'unsupported' : 'corrupt', streams === 0 ? 'This is not an xz file.' : 'There is data after the xz stream that is not another xz stream.');
        }
        if (header[6] !== 0 || (header[7] & 0xf0) !== 0 || crc32(header.subarray(6, 8)) !== header.readUInt32LE(8)) { throw new XzError('corrupt', 'The xz stream header is damaged.'); }
        const checkType = header[7] & 0x0f;
        if (!(checkType in CHECK_SIZE)) { throw new XzError('unsupported', `The file uses an integrity check (type ${checkType}) that is not supported.`); }
        const records: BlockRecord[] = [];
        for (;;) {
            const first = (await r.read(1, 'a block header'))[0];
            if (first === 0) { break; }
            const size = (first + 1) * 4;
            const rest = await r.read(size - 1, 'a block header');
            const blockHeader = Buffer.concat([Buffer.from([first]), rest]);
            if (crc32(blockHeader.subarray(0, size - 4)) !== blockHeader.readUInt32LE(size - 4)) { throw new XzError('corrupt', 'A block header is damaged.'); }
            const record: BlockRecord = { unpadded: 0, uncompressed: 0 };
            yield* decodeBlock(r, blockHeader, checkType, maxDictionary, record);
            records.push(record);
        }
        // Index (its indicator byte, 0, was read above).
        r.tape = [Buffer.from([0])];
        let indexBytes = 1;
        const count = await readVli(r, 'the index'); indexBytes += count.bytes;
        if (count.value !== records.length) { throw new XzError('corrupt', 'The index lists a different number of blocks than the file has.'); }
        for (let i = 0; i < records.length; i++) {
            const unpadded = await readVli(r, 'the index'); const uncompressed = await readVli(r, 'the index');
            indexBytes += unpadded.bytes + uncompressed.bytes;
            if (unpadded.value !== records[i].unpadded || uncompressed.value !== records[i].uncompressed) { throw new XzError('corrupt', 'The index does not match the blocks that were decoded.'); }
        }
        const padding = await r.read((4 - (indexBytes % 4)) % 4, 'the index');
        if (padding.some(b => b !== 0)) { throw new XzError('corrupt', 'The index has non-zero padding.'); }
        indexBytes += padding.length;
        const indexCrc = await r.read(4, 'the index');
        const indexBody = Buffer.concat(r.tape.slice(0, -1));
        r.tape = undefined;
        if (crc32(indexBody) !== indexCrc.readUInt32LE(0)) { throw new XzError('corrupt', 'The xz index is damaged.'); }
        indexBytes += 4;
        const footer = await r.read(12, 'the stream footer');
        if (crc32(footer.subarray(4, 10)) !== footer.readUInt32LE(0)) { throw new XzError('corrupt', 'The xz stream footer is damaged.'); }
        if (!footer.subarray(10, 12).equals(FOOTER_MAGIC) || footer[8] !== header[6] || footer[9] !== header[7]) { throw new XzError('corrupt', 'The xz stream footer does not match its header.'); }
        if ((footer.readUInt32LE(4) + 1) * 4 !== indexBytes) { throw new XzError('corrupt', 'The xz stream footer does not match its index.'); }
        streams++;
    }
}

/** What the footer and index of a single-stream .xz file say, without decoding it. */
export interface XzInfo {
    blocks: number;
    /** Undefined when the file is not a single plain stream (padding or several streams). */
    uncompressedBytes?: number;
    checkType: number;
}

/** Reads the first stream header and the last stream's footer and index. Throws `XzError` when they are damaged or the file is cut. */
export async function readXzInfo(file: string): Promise<XzInfo> {
    const handle = await fs.promises.open(file, 'r');
    try {
        const { size } = await handle.stat();
        if (size < 32) { throw new XzError(size < 12 ? 'truncated' : 'corrupt', size < 12 ? 'The file is too short to be an xz file.' : 'The xz file is too short; it is cut or damaged.'); }
        const read = async (position: number, length: number) => {
            const buf = Buffer.alloc(length);
            const { bytesRead } = await handle.read(buf, 0, length, position);
            if (bytesRead !== length) { throw new XzError('truncated', 'The file ends early.'); }
            return buf;
        };
        const header = await read(0, 12);
        if (!header.subarray(0, 6).equals(HEADER_MAGIC)) { throw new XzError('unsupported', 'This is not an xz file.'); }
        if (header[6] !== 0 || (header[7] & 0xf0) !== 0 || crc32(header.subarray(6, 8)) !== header.readUInt32LE(8)) { throw new XzError('corrupt', 'The xz stream header is damaged.'); }
        const checkType = header[7] & 0x0f;
        // Trailing stream padding (zeros) is skipped back to the footer.
        let end = size;
        const tail = await read(Math.max(0, size - 4096), Math.min(size, 4096));
        let t = tail.length;
        while (t >= 4 && tail.readUInt32LE(t - 4) === 0 && t > 12) { t -= 4; end -= 4; }
        const footer = await read(end - 12, 12);
        if (!footer.subarray(10, 12).equals(FOOTER_MAGIC)) { throw new XzError('truncated', 'The file does not end with an xz stream footer: it is cut or not an xz file.'); }
        if (crc32(footer.subarray(4, 10)) !== footer.readUInt32LE(0)) { throw new XzError('corrupt', 'The xz stream footer is damaged.'); }
        const indexSize = (footer.readUInt32LE(4) + 1) * 4;
        if (indexSize + 24 > end) { throw new XzError('corrupt', 'The xz index is larger than the file.'); }
        if (indexSize > 64 * 1024 ** 2) { throw new XzError('limit', 'The xz index is unreasonably large.'); }
        const index = await read(end - 12 - indexSize, indexSize);
        if (index[0] !== 0 || crc32(index.subarray(0, indexSize - 4)) !== index.readUInt32LE(indexSize - 4)) { throw new XzError('corrupt', 'The xz index is damaged.'); }
        const count = parseVli(index, 1, 'the index');
        let p = count.next, uncompressed = 0, blockBytes = 0;
        for (let i = 0; i < count.value; i++) {
            const unpadded = parseVli(index, p, 'the index'); const raw = parseVli(index, unpadded.next, 'the index');
            p = raw.next;
            uncompressed += raw.value;
            blockBytes += Math.ceil(unpadded.value / 4) * 4;
        }
        const single = end === size && 12 + blockBytes + indexSize + 12 === size;
        return { blocks: count.value, uncompressedBytes: single ? uncompressed : undefined, checkType };
    } finally {
        await handle.close();
    }
}
