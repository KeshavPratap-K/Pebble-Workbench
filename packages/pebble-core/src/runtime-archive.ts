import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as zlib from 'node:zlib';
import { HOME_RE, USER_RE } from './runtime-config.js';
import { parseMarker } from './runtime-discovery.js';
import { trimEndOf } from './trim-end.js';
import { XzError, decodeXz, readXzInfo } from './xz.js';

/**
 * Local archive import, the read-only half: what a user-supplied runtime archive is, without running
 * anything from it. `inspectArchive` identifies the format from the file's own bytes (not its extension), checks
 * what the container allows, and computes the SHA-256 that the user sees and consents to. `prepareTar` makes
 * the plain tar that `wsl --import` gets: one pass over the original (opened read only, never changed or
 * deleted) that hashes it, decompresses .tar.gz and .tar.xz, and writes into storage that setup owns.
 * `scanTar` then walks that tar's headers (it extracts nothing) and decides whether it is a Linux root file
 * system for this PC: required files, no unsafe paths, the architecture of its programs, and the login users
 * in its /etc/passwd. A marker inside the archive is read as provenance only.
 */

export type ArchiveFormat = 'tar' | 'tar.gz' | 'tar.xz';

export type ArchiveProblemCode =
    | 'unreadable' | 'not-a-file' | 'empty' | 'unsupported-format' | 'corrupt' | 'truncated' | 'too-large'
    | 'not-rootfs' | 'wrong-architecture' | 'unsafe-path' | 'changed';

export class ArchiveError extends Error {
    constructor(readonly code: ArchiveProblemCode, message: string) { super(message); this.name = 'ArchiveError'; }
}

export interface ArchiveLimits {
    /** The archive file itself. */
    maxFileBytes: number;
    /** The tar after decompression. */
    maxTarBytes: number;
    maxEntries: number;
    maxNameBytes: number;
}

export const ARCHIVE_LIMITS: ArchiveLimits = { maxFileBytes: 64 * 1024 ** 3, maxTarBytes: 64 * 1024 ** 3, maxEntries: 4_000_000, maxNameBytes: 4096 };

const FORMAT_LABEL: Record<ArchiveFormat, string> = { tar: '.tar', 'tar.gz': '.tar.gz', 'tar.xz': '.tar.xz' };

/** Formats that people try and that are not supported, by their first bytes. */
const OTHER_MAGIC: { magic: number[]; what: string }[] = [
    { magic: [0x50, 0x4b, 0x03, 0x04], what: 'a ZIP file' },
    { magic: [0x42, 0x5a, 0x68], what: 'a bzip2 file' },
    { magic: [0x28, 0xb5, 0x2f, 0xfd], what: 'a zstd file' },
    { magic: [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c], what: 'a 7-Zip file' },
    { magic: [0x52, 0x61, 0x72, 0x21], what: 'a RAR file' },
    { magic: [0x76, 0x68, 0x64, 0x78, 0x66, 0x69, 0x6c, 0x65], what: 'a VHDX disk image (importing a disk image is not supported in this release)' },
    { magic: [0x4d, 0x53, 0x57, 0x49, 0x4d], what: 'a WIM image' },
];

/** The text of a number field, which a NUL or a space ends. */
const beforeNul = (field: Buffer): string => field.toString('latin1').replace(/^([^\0]*)\0.*$/, '$1').trim();

/** The checksum a tar header carries over its own 512 bytes (the checksum field counts as spaces). */
function tarChecksumOk(header: Buffer): boolean {
    let unsigned = 0, signed = 0;
    for (let i = 0; i < 512; i++) {
        const b = i >= 148 && i < 156 ? 0x20 : header[i];
        unsigned += b;
        signed += b > 127 ? b - 256 : b;
    }
    const field = beforeNul(header.subarray(148, 156));
    if (!/^[0-7]+$/.test(field)) { return false; }
    const stored = parseInt(field, 8);
    return stored === unsigned || stored === signed;
}

/** The format of a file from its first 512 bytes. Throws `ArchiveError` for anything that is not a supported tar. */
export function detectFormat(head: Buffer): ArchiveFormat {
    if (head.length >= 6 && head.subarray(0, 6).equals(Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]))) { return 'tar.xz'; }
    if (head.length >= 3 && head[0] === 0x1f && head[1] === 0x8b && head[2] === 0x08) { return 'tar.gz'; }
    if (head.length >= 512 && tarChecksumOk(head) && head[0] !== 0) { return 'tar'; }
    const other = OTHER_MAGIC.find(m => head.length >= m.magic.length && m.magic.every((b, i) => head[i] === b));
    throw new ArchiveError('unsupported-format', other
        ? `This is ${other.what}. Only .tar, .tar.gz and .tar.xz archives (for example from "wsl --export") can be imported.`
        : 'This is not a .tar, .tar.gz or .tar.xz archive (its first bytes are not those of any of them).');
}

export interface ArchiveFacts { format: ArchiveFormat; uncompressedBytes?: number }

/** The format (from the file's own bytes) and, for .xz, the unpacked size its index states. Throws `ArchiveError` for a file that cannot be used. */
export async function archiveFacts(file: string, limits: ArchiveLimits = ARCHIVE_LIMITS): Promise<ArchiveFacts> {
    try {
        const stat = fs.statSync(file);
        if (!stat.isFile()) { throw new ArchiveError('not-a-file', 'That path is not a file.'); }
        if (stat.size === 0) { throw new ArchiveError('empty', 'The file is empty.'); }
        if (stat.size > limits.maxFileBytes) { throw new ArchiveError('too-large', `The file is ${(stat.size / 1024 ** 3).toFixed(1)} GiB; at most ${(limits.maxFileBytes / 1024 ** 3).toFixed(0)} GiB is accepted.`); }
        const handle = await fs.promises.open(file, 'r');
        let head: Buffer;
        try { head = Buffer.alloc(Math.min(512, stat.size)); await handle.read(head, 0, head.length, 0); } finally { await handle.close(); }
        const format = detectFormat(head);
        if (format === 'tar.xz') {
            const info = await readXzInfo(file);
            if (info.uncompressedBytes !== undefined && info.uncompressedBytes > limits.maxTarBytes) {
                throw new ArchiveError('too-large', `Unpacked it would be ${(info.uncompressedBytes / 1024 ** 3).toFixed(1)} GiB; at most ${(limits.maxTarBytes / 1024 ** 3).toFixed(0)} GiB is accepted.`);
            }
            return { format, uncompressedBytes: info.uncompressedBytes };
        }
        if (format === 'tar' && stat.size % 512 !== 0) { throw new ArchiveError('truncated', 'The tar file\'s size is not a multiple of 512 bytes, so it is cut off or damaged.'); }
        return { format };
    } catch (e) {
        if (e instanceof XzError) { throw new ArchiveError(xzProblem(e), e.message); }
        if (e instanceof ArchiveError) { throw e; }
        throw new ArchiveError('unreadable', `The file cannot be read (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}).`);
    }
}

export interface ArchiveInspection {
    ok: boolean;
    file: string;
    name: string;
    bytes?: number;
    /** Of the whole file, as the user is shown it and binds the consent to. */
    sha256?: string;
    format?: ArchiveFormat;
    /** The tar's size when the container states it (xz). */
    uncompressedBytes?: number;
    /** Always this: a local file's provenance is not established by Pebble Workbench. */
    origin: 'local-unverified';
    problem?: { code: ArchiveProblemCode; message: string };
    notes: string[];
}

export interface InspectOptions { signal?: AbortSignal; limits?: ArchiveLimits; onProgress?(bytes: number, total: number): void }

/** SHA-256 of a file, read once and read only. */
export async function hashFile(file: string, signal?: AbortSignal, onProgress?: (bytes: number) => void): Promise<string> {
    const hash = createHash('sha256');
    let n = 0;
    for await (const chunk of fs.createReadStream(file, { signal, highWaterMark: 1 << 20 })) {
        hash.update(chunk as Buffer);
        n += (chunk as Buffer).length;
        onProgress?.(n);
    }
    return hash.digest('hex');
}

/**
 * What the user is shown before they trust the file: its size, SHA-256, format and, when its container is
 * damaged or unsupported, why it cannot be used. Reads the file only; runs and extracts nothing.
 */
export async function inspectArchive(file: string, options: InspectOptions = {}): Promise<ArchiveInspection> {
    const limits = options.limits ?? ARCHIVE_LIMITS;
    const result: ArchiveInspection = { ok: false, file, name: path.win32.basename(file), origin: 'local-unverified', notes: [] };
    const fail = (code: ArchiveProblemCode, message: string): ArchiveInspection => ({ ...result, ok: false, problem: { code, message } });
    if (typeof file !== 'string' || !path.win32.isAbsolute(file) || /[\0\r\n]/.test(file)) { return fail('unreadable', 'Enter the full path of the archive file (for example D:\\Downloads\\pebble-dev.tar.xz).'); }
    let stat: fs.Stats;
    try { stat = fs.statSync(file); } catch (e) { return fail('unreadable', `The file cannot be read (${(e as NodeJS.ErrnoException).code ?? 'error'}).`); }
    if (!stat.isFile()) { return fail('not-a-file', 'That path is not a file.'); }
    result.bytes = stat.size;
    if (stat.size === 0) { return fail('empty', 'The file is empty.'); }
    if (stat.size > limits.maxFileBytes) { return fail('too-large', `The file is ${(stat.size / 1024 ** 3).toFixed(1)} GiB; at most ${(limits.maxFileBytes / 1024 ** 3).toFixed(0)} GiB is accepted.`); }
    try {
        const facts = await archiveFacts(file, limits);
        result.format = facts.format;
        result.uncompressedBytes = facts.uncompressedBytes;
        const ext = /\.(tar\.xz|txz|tar\.gz|tgz|tar)$/i.exec(file)?.[1].toLowerCase();
        const claimed = ext === 'txz' ? 'tar.xz' : ext === 'tgz' ? 'tar.gz' : ext;
        if (claimed && claimed !== result.format) { result.notes.push(`The file name says ${FORMAT_LABEL[claimed as ArchiveFormat] ?? claimed}, but its content is ${FORMAT_LABEL[result.format]}; the content is what counts.`); }
        result.sha256 = await hashFile(file, options.signal, n => options.onProgress?.(n, stat.size));
    } catch (e) {
        if (e instanceof ArchiveError) { return fail(e.code, e.message); }
        if (e instanceof XzError) { return fail(xzProblem(e), e.message); }
        if ((e as Error).name === 'AbortError') { throw e; }
        return fail('unreadable', `The file cannot be read (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}).`);
    }
    return { ...result, ok: true };
}

const xzProblem = (e: XzError): ArchiveProblemCode => e.code === 'truncated' ? 'truncated' : e.code === 'unsupported' ? 'unsupported-format' : e.code === 'limit' ? 'too-large' : 'corrupt';

export interface PrepareResult { sha256: string; sourceBytes: number; tarBytes: number }

export interface PrepareOptions {
    format: ArchiveFormat;
    signal?: AbortSignal;
    limits?: ArchiveLimits;
    /** Bytes of the original read so far, and its size. */
    onProgress?(read: number, total: number): void;
}

/**
 * One read-only pass over the original: its SHA-256, and the plain tar in `dest` (a new file; an existing one
 * is never overwritten). Any damage found while decompressing ends it with an `ArchiveError`; the partial
 * `dest` is the caller's to remove (it is in the transaction's own folder).
 */
export async function prepareTar(source: string, dest: string, options: PrepareOptions): Promise<PrepareResult> {
    const limits = options.limits ?? ARCHIVE_LIMITS;
    const total = fs.statSync(source).size;
    const hash = createHash('sha256');
    let read = 0, written = 0;
    const tap = new Transform({
        transform(chunk: Buffer, _enc, done) { hash.update(chunk); read += chunk.length; options.onProgress?.(read, total); done(null, chunk); },
    });
    const limit = new Transform({
        transform(chunk: Buffer, _enc, done) {
            written += chunk.length;
            if (written > limits.maxTarBytes) { done(new ArchiveError('too-large', `The archive unpacks to more than ${(limits.maxTarBytes / 1024 ** 3).toFixed(0)} GiB, which is the most that is accepted.`)); return; }
            done(null, chunk);
        },
    });
    const out = fs.createWriteStream(dest, { flags: 'wx' });
    try {
        const input = fs.createReadStream(source, { highWaterMark: 1 << 20, flags: 'r' });
        const signal = options.signal;
        if (options.format === 'tar.xz') {
            await pipeline(input, tap, async function* (src: AsyncIterable<Buffer>) { yield* decodeXz(src); }, limit, out, { signal });
        } else if (options.format === 'tar.gz') {
            await pipeline(input, tap, zlib.createGunzip(), limit, out, { signal });
        } else {
            await pipeline(input, tap, limit, out, { signal });
        }
    } catch (e) {
        if (e instanceof ArchiveError) { throw e; }
        if (e instanceof XzError) { throw new ArchiveError(xzProblem(e), e.message); }
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'Z_BUF_ERROR' || /unexpected end of file/i.test((e as Error).message)) { throw new ArchiveError('truncated', 'The gzip data ends early: the archive is cut off.'); }
        if (typeof code === 'string' && code.startsWith('Z_')) { throw new ArchiveError('corrupt', `The gzip data is damaged (${code}).`); }
        throw e;
    }
    if (read !== total) { throw new ArchiveError('corrupt', 'There is data after the end of the compressed archive that is not part of it.'); }
    return { sha256: hash.digest('hex'), sourceBytes: total, tarBytes: written };
}

// ---- Login users (from /etc/passwd) ----

export interface PasswdUser { name: string; uid: number; gid: number; home: string; shell: string }

export function parsePasswd(text: string): PasswdUser[] {
    return text.replace(/^\uFEFF/, '').split(/\r?\n/).flatMap(line => {
        const f = line.split(':');
        if (f.length < 7 || !/^\d+$/.test(f[2]) || !/^\d+$/.test(f[3])) { return []; }
        return [{ name: f[0], uid: Number(f[2]), gid: Number(f[3]), home: f[5], shell: f[6] }];
    });
}

/** Accounts that a person logs in with: not root, not a system or the "nobody" account, a real shell and home, a name Pebble Workbench can pass to wsl.exe. */
export function loginUsers(users: readonly PasswdUser[]): PasswdUser[] {
    return users.filter(u => u.uid >= 1000 && u.uid < 60000 && u.name !== 'root' && USER_RE.test(u.name) && HOME_RE.test(u.home) && u.home !== '/' && u.home !== '/nonexistent'
        && u.shell !== '' && !/(nologin|\/false)$/.test(u.shell));
}

export type UserChoice = { ok: true; user: PasswdUser } | { ok: false; reason: 'none' | 'not-usable' | 'several'; candidates: PasswdUser[] };

/** The account to develop as: the one asked for if it qualifies, otherwise `pebble` (our own export), otherwise the only candidate. Never invents one. */
export function chooseUser(users: readonly PasswdUser[], requested?: string): UserChoice {
    const candidates = loginUsers(users);
    if (requested !== undefined) {
        const found = candidates.find(u => u.name === requested);
        return found ? { ok: true, user: found } : { ok: false, reason: 'not-usable', candidates };
    }
    const pebble = candidates.find(u => u.name === 'pebble');
    if (pebble) { return { ok: true, user: pebble }; }
    if (candidates.length === 1) { return { ok: true, user: candidates[0] }; }
    return { ok: false, reason: candidates.length === 0 ? 'none' : 'several', candidates };
}

// ---- Looking into the tar ----

export interface TarScan {
    entries: number;
    /** Sum of the declared sizes of the regular files. */
    contentBytes: number;
    osRelease?: { id?: string; versionId?: string; pretty?: string };
    /** `x86_64` for the only supported value; the programs' machine type otherwise. */
    architecture: string;
    users: PasswdUser[];
    /** What an ownership marker inside the archive says. Provenance, never proof. */
    archiveMarker?: { installId?: string; distro?: string };
    warnings: string[];
}

export interface ScanOptions { limits?: ArchiveLimits; signal?: AbortSignal }

const ELF_MACHINE: Record<number, string> = { 0x3e: 'x86_64', 0xb7: 'aarch64', 0x28: 'arm', 0x03: 'i386', 0xf3: 'riscv', 0x15: 'ppc64', 0x16: 's390x' };

function octal(field: Buffer): number | undefined {
    if (field[0] & 0x80) {
        // GNU base-256 for sizes that do not fit the octal field.
        let v = field[0] & 0x7f;
        for (let i = 1; i < field.length; i++) { v = v * 256 + field[i]; if (!Number.isSafeInteger(v)) { return undefined; } }
        return v;
    }
    const text = beforeNul(field);
    return text === '' ? 0 : /^[0-7]+$/.test(text) ? parseInt(text, 8) : undefined;
}

const cString = (buf: Buffer) => { const end = buf.indexOf(0); return buf.toString('utf8', 0, end < 0 ? buf.length : end); };

/** The `path`, `linkpath` and `size` records of a pax extended header ("<length> <key>=<value>\n" each). */
function parsePax(data: Buffer): Map<string, string> {
    const map = new Map<string, string>();
    let p = 0;
    while (p < data.length) {
        const space = data.indexOf(0x20, p);
        const len = Number(data.toString('latin1', p, space));
        if (space < 0 || !Number.isInteger(len) || len < 4 || p + len > data.length) { throw new ArchiveError('corrupt', 'A pax extended header in the tar is damaged.'); }
        const record = data.toString('utf8', space + 1, p + len - 1);
        const eq = record.indexOf('=');
        if (eq > 0) { map.set(record.slice(0, eq), record.slice(eq + 1)); }
        p += len;
    }
    return map;
}

function parseOsRelease(text: string): TarScan['osRelease'] {
    const value = (key: string) => new RegExp(`^${key}=(.*)$`, 'm').exec(text)?.[1].replace(/^["']|["']$/g, '').trim();
    return { id: value('ID'), versionId: value('VERSION_ID'), pretty: value('PRETTY_NAME') };
}

/**
 * Walks the tar's 512-byte headers (reading no file content beyond a few small files) and returns what
 * setup needs to decide, or throws an `ArchiveError` that says why this cannot be a runtime for this PC.
 */
export async function scanTar(file: string, options: ScanOptions = {}): Promise<TarScan> {
    const limits = options.limits ?? ARCHIVE_LIMITS;
    const handle = await fs.promises.open(file, 'r');
    try {
        const { size } = await handle.stat();
        if (size % 512 !== 0) { throw new ArchiveError('truncated', 'The tar\'s size is not a multiple of 512 bytes: it is cut off or damaged.'); }
        const read = async (position: number, length: number): Promise<Buffer> => {
            const buf = Buffer.alloc(length);
            let done = 0;
            while (done < length) {
                const { bytesRead } = await handle.read(buf, done, length - done, position + done);
                if (bytesRead === 0) { throw new ArchiveError('truncated', 'The tar ends inside an entry: it is cut off.'); }
                done += bytesRead;
            }
            return buf;
        };
        let pos = 0, zero = 0, ended = false;
        let entries = 0, contentBytes = 0;
        let longName: string | undefined, pax: Map<string, string> | undefined;
        let sawBin = false, sawUsr = false, sawEtc = false;
        const want: Record<'passwd' | 'osRelease' | 'osRelease2' | 'marker', { offset: number; size: number } | undefined> = { passwd: undefined, osRelease: undefined, osRelease2: undefined, marker: undefined };
        const elf: { name: string; offset: number }[] = [];
        while (pos < size) {
            options.signal?.throwIfAborted();
            const header = await read(pos, 512);
            if (header.every(b => b === 0)) { pos += 512; if (++zero >= 2) { ended = true; break; } continue; }
            zero = 0;
            if (!tarChecksumOk(header)) { throw new ArchiveError('corrupt', `The tar has a damaged entry header at byte ${pos}.`); }
            const type = header[156] === 0 ? '0' : String.fromCharCode(header[156]);
            const declared = octal(header.subarray(124, 136));
            if (declared === undefined) { throw new ArchiveError('corrupt', `The tar has an entry with an invalid size at byte ${pos}.`); }
            const paxSize = type !== 'x' && type !== 'g' && pax?.has('size') ? Number(pax.get('size')) : undefined;
            const dataSize = paxSize !== undefined && Number.isSafeInteger(paxSize) ? paxSize : declared;
            const hasData = '0' === type || '7' === type || 'x' === type || 'g' === type || 'L' === type || 'K' === type || 'S' === type;
            const length = hasData ? dataSize : 0;
            const dataStart = pos + 512;
            if (dataStart + length > size) { throw new ArchiveError('truncated', 'The tar ends inside a file: it is cut off.'); }
            const next = dataStart + Math.ceil(length / 512) * 512;
            if (type === 'L' || type === 'K' || type === 'x' || type === 'g') {
                if (length > 1024 ** 2) { throw new ArchiveError('corrupt', 'The tar has an oversized extended header.'); }
                const data = await read(dataStart, length);
                if (type === 'L') { longName = cString(data); } else if (type === 'x') { pax = parsePax(data); }
                pos = next;
                continue;
            }
            let name: string;
            if (longName !== undefined) { name = longName; } else if (pax?.has('path')) { name = pax.get('path')!; } else {
                const base = cString(header.subarray(0, 100));
                const prefix = header.subarray(257, 262).toString('latin1') === 'ustar' ? cString(header.subarray(345, 500)) : '';
                name = prefix ? `${prefix}/${base}` : base;
            }
            longName = undefined; pax = undefined;
            if (Buffer.byteLength(name) > limits.maxNameBytes) { throw new ArchiveError('corrupt', 'The tar has an entry with an unreasonably long name.'); }
            name = trimEndOf(name.replace(/^(\.\/)+/, ''), '/');
            if (name === '' || name === '.') { pos = next; continue; }
            if (name.startsWith('/') || /^[A-Za-z]:/.test(name) || name.split('/').includes('..') || name.includes('\\')) {
                throw new ArchiveError('unsafe-path', `The tar contains an entry whose path is not inside the file system (${JSON.stringify(name.slice(0, 120))}). It is refused.`);
            }
            if (++entries > limits.maxEntries) { throw new ArchiveError('too-large', `The tar has more than ${limits.maxEntries} entries.`); }
            const regular = type === '0' || type === '7';
            if (regular) { contentBytes += dataSize; }
            if (name === 'bin' || name === 'usr/bin' || name.startsWith('bin/') || name.startsWith('usr/bin/')) { sawBin = true; }
            if (name === 'usr' || name.startsWith('usr/') || name === 'lib' || name.startsWith('lib/')) { sawUsr = true; }
            if (name === 'etc' || name.startsWith('etc/')) { sawEtc = true; }
            if (regular) {
                const target = name === 'etc/passwd' ? 'passwd' : name === 'etc/os-release' ? 'osRelease' : name === 'usr/lib/os-release' ? 'osRelease2' : name === 'etc/pebble-workbench/owner.json' ? 'marker' : undefined;
                if (target) { want[target] = { offset: dataStart, size: dataSize }; }
                if (elf.length < 12 && dataSize >= 64 && /^(usr\/)?s?bin\/[^/]+$/.test(name)) { elf.push({ name, offset: dataStart }); }
            }
            pos = next;
        }
        if (!ended) { throw new ArchiveError('truncated', 'The tar has no end-of-archive marker: it is cut off.'); }

        const warnings: string[] = [];
        if (!want.passwd || !sawBin || !sawUsr || !sawEtc) {
            const missing = [!want.passwd && '/etc/passwd', !sawBin && '/bin or /usr/bin', !sawUsr && '/usr or /lib', !sawEtc && '/etc'].filter(Boolean).join(', ');
            throw new ArchiveError('not-rootfs', `This does not look like a Linux root file system: it has no ${missing}. Use an archive made with "wsl --export" or an Ubuntu Base tarball.`);
        }
        const small = async (w: { offset: number; size: number } | undefined, max: number) => w && w.size <= max ? (await read(w.offset, w.size)).toString('utf8') : undefined;
        const users = parsePasswd(await small(want.passwd, 1024 ** 2) ?? '');
        const osText = await small(want.osRelease, 65_536) ?? await small(want.osRelease2, 65_536);
        const osRelease = osText ? parseOsRelease(osText) : undefined;
        if (!osRelease) { warnings.push('It has no readable /etc/os-release, so its Linux distribution is unknown.'); }
        let marker: TarScan['archiveMarker'];
        const markerText = await small(want.marker, 65_536);
        if (markerText !== undefined) {
            const m = parseMarker(markerText);
            let distro: string | undefined;
            try { distro = (JSON.parse(markerText) as { distro?: string }).distro; } catch { /* unreadable marker: provenance only */ }
            marker = { installId: m.state === 'present' ? m.installId : undefined, distro };
            warnings.push('It carries an ownership marker of another installation. That is recorded as where it came from only; this import creates its own identity.');
        }
        // The programs' machine type: the first ELF executable among the candidates.
        let architecture: string | undefined;
        for (const c of elf) {
            const head = await read(c.offset, 20);
            if (head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) {
                const machine = head[5] === 2 ? head.readUInt16BE(18) : head.readUInt16LE(18);
                architecture = head[4] === 2 && head[5] === 1 && machine === 0x3e ? 'x86_64' : ELF_MACHINE[machine] ?? `machine type ${machine}`;
                break;
            }
        }
        if (!architecture) { throw new ArchiveError('not-rootfs', 'No executable programs were found in /bin or /usr/bin of the archive, so it is not a usable root file system.'); }
        if (architecture !== 'x86_64') { throw new ArchiveError('wrong-architecture', `The programs in this archive are for ${architecture}; Pebble Workbench's runtime needs x86_64 (AMD64).`); }
        return { entries, contentBytes, osRelease, architecture, users, archiveMarker: marker, warnings };
    } finally {
        await handle.close();
    }
}
