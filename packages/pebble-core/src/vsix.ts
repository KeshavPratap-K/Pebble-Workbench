import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as zlib from 'node:zlib';
import { isLoopbackHost } from './extension-source-rules.js';

/**
 * What a .vsix says about itself, and downloading one from a URL. Nothing is extracted or run here:
 * installing is Theia's own deployment. Only the two manifests are read, with limits on the archive.
 */

export const VSIX_LIMITS = { bytes: 200 * 1024 * 1024, entries: 50000, unpacked: 1024 * 1024 * 1024, manifest: 4 * 1024 * 1024 };

export interface VsixInfo {
    /** publisher.name, lower case. */
    id: string;
    publisher: string;
    name: string;
    version: string;
    displayName: string;
    description: string;
    /** engines.vscode: the VS Code API versions the extension says it works with. */
    engine?: string;
    /** From extension.vsixmanifest, e.g. win32-x64; absent for packages that run everywhere. */
    targetPlatform?: string;
    preRelease: boolean;
    dependencies: string[];
    packed: string[];
    license?: string;
    /** Has code that runs in the extension host or the window. */
    hasCode: boolean;
    sha256: string;
    size: number;
}

interface ZipEntry { name: string; method: number; packed: number; size: number; local: number; }

function entries(data: Buffer, limits: typeof VSIX_LIMITS): ZipEntry[] {
    const end = data.lastIndexOf('PK\x05\x06', undefined, 'latin1');
    // The end record is 22 bytes; a signature closer to the end than that is not one.
    if (data.length < 22 || data.readUInt32LE(0) !== 0x04034b50 || end < 0 || end + 22 > data.length) { throw new Error('It is not a VSIX package (not a ZIP archive).'); }
    const count = data.readUInt16LE(end + 10), start = data.readUInt32LE(end + 16);
    if (count === 0xffff || start === 0xffffffff || count > limits.entries) { throw new Error('The package has too many files.'); }
    const list: ZipEntry[] = [];
    let total = 0;
    for (let i = 0, at = start; i < count; i++) {
        if (at + 46 > data.length || data.readUInt32LE(at) !== 0x02014b50) { throw new Error('The package is damaged.'); }
        const nameLength = data.readUInt16LE(at + 28);
        const entry = { method: data.readUInt16LE(at + 10), packed: data.readUInt32LE(at + 20), size: data.readUInt32LE(at + 24), local: data.readUInt32LE(at + 42), name: data.toString('utf8', at + 46, at + 46 + nameLength) };
        const normal = entry.name.replace(/\\/g, '/');
        if (normal.startsWith('/') || /^[a-z]:/i.test(normal) || normal.split('/').includes('..')) { throw new Error('The package contains a path that leaves its folder.'); }
        if ((total += entry.size) > limits.unpacked) { throw new Error('The package unpacks to more than the allowed size.'); }
        list.push(entry);
        at += 46 + nameLength + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32);
    }
    return list;
}

function read(data: Buffer, entry: ZipEntry, max: number): string {
    if (entry.size > max || entry.local + 30 > data.length) { throw new Error(`${entry.name} in the package is too large or damaged.`); }
    const start = entry.local + 30 + data.readUInt16LE(entry.local + 26) + data.readUInt16LE(entry.local + 28);
    const packed = data.subarray(start, start + entry.packed);
    try {
        if (entry.method === 0) { return packed.toString('utf8'); }
        if (entry.method === 8) { return zlib.inflateRawSync(packed, { maxOutputLength: max }).toString('utf8'); }
    } catch {
        throw new Error('The package is damaged.');
    }
    throw new Error(`${entry.name} in the package uses an unsupported compression.`);
}

export function inspectVsixData(data: Buffer, limits = VSIX_LIMITS): VsixInfo {
    const list = entries(data, limits);
    const manifestEntry = list.find(e => e.name === 'extension/package.json');
    if (!manifestEntry) { throw new Error('It is not a VSIX package: extension/package.json is missing.'); }
    let manifest: any;
    try { manifest = JSON.parse(read(data, manifestEntry, limits.manifest).replace(/^\uFEFF/, '')); } catch (e) {
        throw new Error(e instanceof SyntaxError ? 'The package manifest (package.json) is not valid.' : (e as Error).message);
    }
    const text = (v: unknown) => typeof v === 'string' ? v : '';
    const publisher = text(manifest.publisher), name = text(manifest.name), version = text(manifest.version);
    if (![publisher, name].every(v => /^[a-z0-9][a-z0-9._-]*$/i.test(v)) || !/^\d+\.\d+\.\d+([-+][0-9a-z.+-]+)?$/i.test(version)) {
        throw new Error('The package manifest has no valid publisher, name and version.');
    }
    const extra = list.find(e => e.name === 'extension.vsixmanifest');
    const xml = extra ? read(data, extra, limits.manifest) : '';
    const ids = (v: unknown) => Array.isArray(v) ? v.filter((i): i is string => typeof i === 'string') : [];
    // package.nls.json holds the texts of "%key%" names.
    const nlsEntry = list.find(e => e.name === 'extension/package.nls.json');
    let nls: Record<string, unknown> = {};
    try { nls = nlsEntry ? JSON.parse(read(data, nlsEntry, limits.manifest)) : {}; } catch { /* names stay as written */ }
    const label = (v: unknown) => { const s = text(v), key = /^%(.+)%$/.exec(s)?.[1]; return key ? text(nls[key]) : s; };
    return {
        id: `${publisher}.${name}`.toLowerCase(), publisher, name, version,
        displayName: label(manifest.displayName) || name,
        description: label(manifest.description),
        engine: text(manifest.engines?.vscode) || undefined,
        targetPlatform: /<Identity\b[^>]*\bTargetPlatform="([^"]+)"/.exec(xml)?.[1],
        preRelease: /Id="Microsoft\.VisualStudio\.Code\.PreRelease"\s+Value="true"/.test(xml),
        dependencies: ids(manifest.extensionDependencies),
        packed: ids(manifest.extensionPack),
        license: text(manifest.license) || undefined,
        hasCode: !!(manifest.main || manifest.browser),
        sha256: createHash('sha256').update(data).digest('hex'),
        size: data.length,
    };
}

export function inspectVsix(file: string, limits = VSIX_LIMITS): VsixInfo {
    const { size } = fs.statSync(file);
    if (size > limits.bytes) { throw new Error(`The package is larger than ${Math.round(limits.bytes / 1048576)} MB.`); }
    return inspectVsixData(fs.readFileSync(file), limits);
}

/** Why the package cannot run here; empty when nothing in its manifest says so. `satisfies` is semver.satisfies. */
export function vsixProblems(info: VsixInfo, host: { apiVersion: string; platform: string; satisfies: (version: string, range: string) => boolean }): string[] {
    const problems: string[] = [];
    if (!info.engine) { problems.push('The package does not say which VS Code API it needs (engines.vscode).'); }
    else if (!host.satisfies(host.apiVersion, info.engine)) { problems.push(`It needs VS Code API ${info.engine}; Pebble Workbench provides ${host.apiVersion}.`); }
    if (info.targetPlatform && !['universal', 'web', host.platform].includes(info.targetPlatform)) { problems.push(`It is built for ${info.targetPlatform}; this computer needs ${host.platform} or a universal package.`); }
    return problems;
}

export interface DownloadOptions {
    signal?: AbortSignal;
    maxBytes?: number;
    maxRedirects?: number;
    /** The download fails when the server sends nothing for this long (default 30 s). */
    stallMs?: number;
    /** An overall limit, so that a server that trickles bytes cannot hold a download forever (default 15 min). */
    totalMs?: number;
    fetch?: typeof fetch;
}

/** A URL without the parts that can hold secrets, for messages and records. */
export function publicUrl(value: string): string {
    try { const url = new URL(value); return url.origin + url.pathname; } catch { return '(invalid URL)'; }
}

export function checkDownloadUrl(value: string): URL {
    let url: URL;
    try { url = new URL(value.trim()); } catch { throw new Error('Enter a complete URL of a VSIX file.'); }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') { throw new Error('Only https:// and http:// addresses can be downloaded.'); }
    if (url.username || url.password) { throw new Error('Do not put credentials into the URL.'); }
    return url;
}

/**
 * Saves what the URL sends to `destination` and returns where it finally came from (without query).
 * No cookies or authorization headers are sent. The file is removed again when anything fails.
 */
export async function downloadVsix(address: string, destination: string, options: DownloadOptions = {}): Promise<{ finalUrl: string }> {
    // Checked before any timer starts: a refused address must leave nothing running.
    let url = checkDownloadUrl(address);
    const { maxBytes = VSIX_LIMITS.bytes, maxRedirects = 5, stallMs = 30000, totalMs = 15 * 60000 } = options;
    // A slow link is fine as long as bytes keep arriving: the stall timer restarts with every answer and chunk.
    const guard = new AbortController();
    let expired: 'stalled' | 'total' | undefined;
    const totalTimer = setTimeout(() => { expired ??= 'total'; guard.abort(); }, totalMs);
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    const alive = () => { clearTimeout(stallTimer); stallTimer = setTimeout(() => { expired ??= 'stalled'; guard.abort(); }, stallMs); };
    alive();
    const signal = options.signal ? AbortSignal.any([options.signal, guard.signal]) : guard.signal;
    const startedSecure = url.protocol === 'https:';
    let handle: fs.promises.FileHandle | undefined;
    try {
        let response: Response;
        for (let redirects = 0; ; redirects++) {
            response = await (options.fetch ?? fetch)(url, { redirect: 'manual', signal, headers: { Accept: 'application/octet-stream, */*' }, credentials: 'omit' });
            alive();
            const location = response.headers.get('location');
            if (response.status < 300 || response.status >= 400 || !location) { break; }
            await response.body?.cancel();
            if (redirects >= maxRedirects) { throw new Error('Too many redirects.'); }
            const from = url;
            url = checkDownloadUrl(new URL(location, url).href);
            // A server on the network cannot send this PC's own services a request.
            if (!isLoopbackHost(from.hostname) && isLoopbackHost(url.hostname)) { throw new Error('The download was redirected to this computer itself.'); }
            if (startedSecure && url.protocol !== 'https:' && !isLoopbackHost(url.hostname)) { throw new Error('The download was redirected from HTTPS to plain HTTP.'); }
        }
        if (response.status !== 200 || !response.body) { await response.body?.cancel(); throw new Error(`The server answered with HTTP ${response.status}.`); }
        const limit = () => new Error(`The file is larger than ${Math.round(maxBytes / 1048576)} MB.`);
        if (Number(response.headers.get('content-length')) > maxBytes) { await response.body.cancel(); throw limit(); }
        handle = await fs.promises.open(destination, 'w');
        let total = 0;
        const reader = response.body.getReader();
        for (let part = await reader.read(); !part.done; part = await reader.read()) {
            if ((total += part.value.length) > maxBytes) { await reader.cancel(); throw limit(); }
            await handle.write(part.value);
            alive();
        }
        await handle.close();
        handle = undefined;
        return { finalUrl: url.origin + url.pathname };
    } catch (e) {
        await handle?.close().catch(() => undefined);
        await fs.promises.rm(destination, { force: true });
        if (options.signal?.aborted) { throw new Error('The download was cancelled.'); }
        if (expired === 'stalled') { throw new Error(`The download stalled: the server sent nothing for ${Math.round(stallMs / 1000)} seconds.`); }
        if (expired) { throw new Error('The download took too long.'); }
        // fetch's own errors name only the kind of problem; never repeat the full address.
        const error = e as Error & { cause?: { code?: string } };
        throw new Error(error.message === 'fetch failed' ? `The server cannot be reached (${error.cause?.code ?? 'network error'}).` : error.message);
    } finally {
        clearTimeout(stallTimer);
        clearTimeout(totalTimer);
    }
}
