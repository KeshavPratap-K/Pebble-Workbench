// Pure functions only: this file also runs in the browser (the Pebble panel's App size line).

/**
 * How much of a watch an app needs, against the limits of the SDK that built it. Memory is counted as in the SDK's
 * own build report (`arm-none-eabi-size`: text + data + bss), from the ELF file of the build. The report itself is
 * no source: waf prints it only for the platforms it links again.
 */

/** Bytes. */
export interface SizeUse { used: number; limit: number }

/** What is known of one platform; a value that could not be read is left out. */
export interface PlatformSize {
    platform: string;
    /** Code, data and bss of the app, against the memory the app gets. */
    memory?: SizeUse;
    /** The same for the background worker, when there is one. */
    worker?: SizeUse;
    /** The resource pack, against what the app store accepts. */
    resources?: SizeUse;
}

/** The sizes in bytes of one platform's build. */
export interface BuiltSize { platform: string; memory?: number; worker?: number; resources?: number }

export interface PlatformLimits { memory?: number; worker?: number; resources?: number }

const LIMIT_KEYS: Record<string, keyof PlatformLimits> = {
    MAX_APP_MEMORY_SIZE: 'memory', MAX_WORKER_MEMORY_SIZE: 'worker', MAX_RESOURCES_SIZE_APPSTORE: 'resources',
};

/** The limits in an SDK's pebble_sdk_platform.py: one dict per platform, with "NAME" and plain numbers. */
export function parsePlatformLimits(python: string): Record<string, PlatformLimits> {
    const limits: Record<string, PlatformLimits> = {};
    for (const dict of python.matchAll(/^\w+\s*=\s*\{([\s\S]*?)^\}/gm)) {
        const name = /["']NAME["']\s*:\s*["'](\w+)["']/.exec(dict[1])?.[1];
        if (!name) { continue; }
        const found: PlatformLimits = {};
        for (const [, key, value] of dict[1].matchAll(/["'](MAX_\w+)["']\s*:\s*(0[xX][0-9a-fA-F]+|\d+)\s*(?=[,}#\r\n]|$)/g)) {
            if (LIMIT_KEYS[key] && Number(value) > 0) { found[LIMIT_KEYS[key]] = Number(value); }
        }
        limits[name] = found;
    }
    return limits;
}

const SHF_ALLOC = 2;

/**
 * Of a 32-bit little-endian ELF file: `size`, the sum of what is loaded (text + data + bss), and `end`, where .bss
 * (else .data) ends, which the SDK writes into the app's header. Undefined when it is not such a file.
 */
export function elfSize(file: Uint8Array): { size: number; end: number } | undefined {
    const data = new DataView(file.buffer, file.byteOffset, file.byteLength);
    try {
        if (data.getUint32(0) !== 0x7f454c46 || data.getUint8(4) !== 1 || data.getUint8(5) !== 1) { return undefined; }
        const table = data.getUint32(32, true), entry = data.getUint16(46, true), count = data.getUint16(48, true);
        const at = (section: number, field: number) => data.getUint32(table + section * entry + field, true);
        const names = at(data.getUint16(50, true), 16);
        const nameOf = (section: number) => {
            let name = '';
            for (let i = names + at(section, 0); data.getUint8(i) !== 0; i++) { name += String.fromCharCode(data.getUint8(i)); }
            return name;
        };
        const ends: Record<string, number> = {};
        let size = 0;
        for (let i = 0; i < count; i++) {
            if (!(at(i, 8) & SHF_ALLOC)) { continue; }
            size += at(i, 20);
            ends[nameOf(i)] = at(i, 12) + at(i, 20);
        }
        const end = ends['.bss'] ?? ends['.data'];
        return size > 0 && end !== undefined ? { size, end } : undefined;
    } catch (e) {
        if (e instanceof RangeError) { return undefined; }
        throw e;
    }
}

/** virtual_size in the PebbleProcessInfo at the start of a pebble-app.bin; 24 bits from struct version 16.1 on. */
export function headerVirtualSize(bin: Uint8Array): number | undefined {
    if (bin.length < 0x84 || String.fromCharCode(...bin.subarray(0, 8)) !== 'PBLAPP\0\0') { return undefined; }
    const wide = bin[8] > 0x10 || (bin[8] === 0x10 && bin[9] >= 1);
    return bin[0x80] + bin[0x81] * 0x100 + (wide ? bin[0x83] * 0x10000 : 0);
}

/** Memory of a binary in the bundle, from its ELF file; undefined when that file is not the one it was made from. */
export function binaryMemory(bin?: Uint8Array, elf?: Uint8Array): number | undefined {
    const built = elf && elfSize(elf);
    return built && bin && headerVirtualSize(bin) === built.end ? built.size : undefined;
}

/** Puts sizes and limits together; what misses either is left out, and so is a platform without anything left. */
export function withLimits(sizes: readonly BuiltSize[], limits: Record<string, PlatformLimits>): PlatformSize[] {
    return sizes.flatMap(size => {
        const row: PlatformSize = { platform: size.platform };
        for (const kind of SIZE_KINDS) {
            const used = size[kind], limit = limits[size.platform]?.[kind];
            if (used !== undefined && limit !== undefined) { row[kind] = { used, limit }; }
        }
        return SIZE_KINDS.some(kind => row[kind]) ? [row] : [];
    });
}

export type SizeKind = 'memory' | 'worker' | 'resources';
export const SIZE_KINDS: readonly SizeKind[] = ['memory', 'worker', 'resources'];

/** `high`: from 85 % of the limit; `over`: above it. */
export type SizeLevel = 'ok' | 'high' | 'over';
export const LEVEL_TEXT: Record<Exclude<SizeLevel, 'ok'>, string> = { high: 'nearly full', over: 'over the limit' };

export function sizeLevel({ used, limit }: SizeUse): SizeLevel {
    return used > limit ? 'over' : used >= limit * 0.85 ? 'high' : 'ok';
}

const RANK: readonly SizeLevel[] = ['ok', 'high', 'over'];
const worst = (levels: SizeLevel[]): SizeLevel => RANK[Math.max(0, ...levels.map(l => RANK.indexOf(l)))];

/** The worst level of a platform. */
export function platformLevel(size: PlatformSize): SizeLevel {
    return worst(SIZE_KINDS.flatMap(kind => size[kind] ? [sizeLevel(size[kind])] : []));
}

/** KB (1024 bytes) as a short number: one decimal below 10 KB and close to the limit. What is over never reads as the limit itself. */
export function usedKb(use: SizeUse): string {
    const kb = use.used / 1024, level = sizeLevel(use);
    if (level === 'over') { return String(Math.ceil(kb * 10) / 10); }
    // Rounded down here, so that something below the limit does not read as the limit.
    if (level === 'high') { return String(Math.floor(kb * 10) / 10); }
    return kb >= 10 ? String(Math.round(kb)) : String(use.used > 0 ? Math.max(0.1, Math.round(kb * 10) / 10) : 0);
}

export const limitKb = (use: SizeUse): string => String(Math.round(use.limit / 102.4) / 10);

export interface SizeLine {
    /** "emery: 18 KB of 128 KB memory". */
    text: string;
    /** "nearly full", or "aplite over the limit" when it is about other watches; undefined when all is well. */
    warnings: { level: Exclude<SizeLevel, 'ok'>; text: string }[];
}

/** The closed line: the watch selected for Run (else the first built one), and every kind of trouble on any watch. */
export function sizeLine(sizes: readonly PlatformSize[], selected?: string): SizeLine | undefined {
    const main = sizes.find(s => s.platform === selected) ?? sizes[0];
    if (!main) { return undefined; }
    const level = platformLevel(main);
    // Memory, unless something else of this watch is the problem.
    const kinds = SIZE_KINDS.filter(kind => main[kind]);
    const kind = level === 'ok' ? kinds[0] : kinds.find(k => sizeLevel(main[k]!) === level)!;
    const use = main[kind]!;
    const warnings: SizeLine['warnings'] = level === 'ok' ? [] : [{ level, text: LEVEL_TEXT[level] }];
    for (const other of ['over', 'high'] as const) {
        const names = sizes.filter(s => s !== main && platformLevel(s) === other).map(s => s.platform);
        if (names.length) { warnings.push({ level: other, text: `${names.length > 2 ? `${names[0]} and ${names.length - 1} more` : names.join(' and ')} ${LEVEL_TEXT[other]}` }); }
    }
    return { text: `${main.platform}: ${usedKb(use)} KB of ${limitKb(use)} KB ${kind === 'worker' ? 'worker memory' : kind}`, warnings };
}
