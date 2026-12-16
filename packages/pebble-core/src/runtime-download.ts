import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as https from 'node:https';

/**
 * A verified HTTPS download for Runtime Setup: the file is streamed into a `.partial` file next to `dest`,
 * hashed on the way, and renamed to `dest` only when its SHA-256 is the expected one. There is no unverified
 * fallback and no resume: a transient failure (network error, time-out, 408, 429, 5xx) is retried a bounded
 * number of times from the start, and each retry is reported. Redirects must stay on https.
 */

export interface DownloadProgress { bytes: number; total?: number; bytesPerSecond?: number }

export type DownloadErrorCode = 'network' | 'http' | 'redirect' | 'checksum' | 'too-large' | 'disk' | 'cancelled';

export class DownloadError extends Error {
    constructor(readonly code: DownloadErrorCode, message: string, readonly transient = false) { super(message); }
}

export interface TransportResponse {
    status: number;
    location?: string;
    contentLength?: number;
    body: AsyncIterable<Buffer>;
}

/** One GET request. The real one is `httpsTransport`; tests use a stand-in. */
export interface Transport {
    get(url: string, signal: AbortSignal): Promise<TransportResponse>;
}

/** Node's https: certificates are always verified; a socket that is idle for 60 s fails the attempt. */
export const httpsTransport: Transport = {
    get: (url, signal) => new Promise((resolve, reject) => {
        const req = https.get(url, { signal, timeout: 60_000, headers: { 'User-Agent': 'pebble-workbench-setup/1' } }, res => {
            const length = Number(res.headers['content-length']);
            resolve({ status: res.statusCode ?? 0, location: res.headers.location, contentLength: Number.isFinite(length) && length >= 0 ? length : undefined, body: res });
        });
        req.on('timeout', () => req.destroy(new DownloadError('network', 'the server stopped answering', true)));
        req.on('error', reject);
    }),
};

export interface DownloadRequest {
    url: string;
    sha256: string;
    dest: string;
    signal: AbortSignal;
    transport?: Transport;
    /** Refuses bodies larger than this (default 1 GiB). */
    maxBytes?: number;
    attempts?: number;
    /** Pause before retry n (the last value repeats). */
    backoffMs?: number[];
    sleep?: (ms: number) => Promise<void>;
    onProgress?(progress: DownloadProgress): void;
    /** Called before each retry with the failure that caused it. */
    onRetry?(attempt: number, error: DownloadError): void;
}

export interface DownloadResult { bytes: number; sha256: string; finalUrl: string; attempts: number }

const TRANSIENT_ERRNO = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ECONNABORTED', 'UND_ERR_SOCKET']);

/** Classifies anything thrown by the transport or the file system. */
export function asDownloadError(e: unknown, signal?: AbortSignal): DownloadError {
    if (e instanceof DownloadError) { return e; }
    if (signal?.aborted || (e as Error)?.name === 'AbortError') { return new DownloadError('cancelled', 'cancelled'); }
    const code = (e as NodeJS.ErrnoException)?.code ?? '';
    if (code === 'ENOSPC' || code === 'EACCES' || code === 'EPERM' || code === 'EROFS') { return new DownloadError('disk', `cannot write the download (${code})`); }
    if (/^ERR_TLS|CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code)) { return new DownloadError('network', `the secure connection failed (${code})`); }
    return new DownloadError('network', `network error${code ? ` (${code})` : ''}: ${(e as Error)?.message ?? String(e)}`, TRANSIENT_ERRNO.has(code) || !code);
}

const sleepFor = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export async function downloadVerified(req: DownloadRequest): Promise<DownloadResult> {
    const attempts = Math.max(1, req.attempts ?? 3);
    const backoff = req.backoffMs ?? [2_000, 5_000];
    const sleep = req.sleep ?? sleepFor;
    for (let attempt = 1; ; attempt++) {
        try {
            return { ...(await downloadOnce(req)), attempts: attempt };
        } catch (e) {
            const error = asDownloadError(e, req.signal);
            await fs.promises.rm(req.dest + '.partial', { force: true }).catch(() => undefined);
            if (error.code === 'cancelled' || !error.transient || attempt >= attempts) { throw error; }
            req.onRetry?.(attempt, error);
            await sleep(backoff[Math.min(attempt - 1, backoff.length - 1)]);
            if (req.signal.aborted) { throw new DownloadError('cancelled', 'cancelled'); }
        }
    }
}

async function downloadOnce(req: DownloadRequest): Promise<Omit<DownloadResult, 'attempts'>> {
    const transport = req.transport ?? httpsTransport;
    const maxBytes = req.maxBytes ?? 1024 ** 3;
    let url = req.url;
    let res: TransportResponse | undefined;
    for (let hop = 0; ; hop++) {
        // Without the query: a signed download address carries its signature there.
        if (!/^https:\/\//i.test(url)) { throw new DownloadError('redirect', `refusing a non-https address: ${url.split(/[?#]/)[0]}`); }
        res = await transport.get(url, req.signal);
        if (res.status >= 300 && res.status < 400 && res.location) {
            if (hop >= 5) { throw new DownloadError('redirect', 'too many redirects'); }
            url = new URL(res.location, url).toString();
            await drain(res.body);
            continue;
        }
        break;
    }
    if (res.status !== 200) {
        await drain(res.body);
        const transient = res.status === 408 || res.status === 429 || res.status >= 500;
        throw new DownloadError('http', `the server answered HTTP ${res.status}`, transient);
    }
    if (res.contentLength !== undefined && res.contentLength > maxBytes) {
        await res.body[Symbol.asyncIterator]().return?.();
        throw new DownloadError('too-large', `the file is larger than expected (${res.contentLength} bytes)`);
    }
    const partial = req.dest + '.partial';
    const hash = createHash('sha256');
    const file = await fs.promises.open(partial, 'w');
    let bytes = 0;
    const started = Date.now();
    let reported = 0;
    try {
        for await (const chunk of res.body) {
            if (req.signal.aborted) { throw new DownloadError('cancelled', 'cancelled'); }
            bytes += chunk.length;
            if (bytes > maxBytes) { throw new DownloadError('too-large', `the file is larger than expected (over ${maxBytes} bytes)`); }
            hash.update(chunk);
            await file.write(chunk);
            const now = Date.now();
            if (now - reported >= 250) {
                reported = now;
                const seconds = (now - started) / 1000;
                req.onProgress?.({ bytes, total: res.contentLength, bytesPerSecond: seconds >= 1 ? Math.round(bytes / seconds) : undefined });
            }
        }
        await file.sync();
    } finally {
        await file.close();
    }
    if (res.contentLength !== undefined && bytes !== res.contentLength) {
        throw new DownloadError('network', `the transfer ended early (${bytes} of ${res.contentLength} bytes)`, true);
    }
    req.onProgress?.({ bytes, total: res.contentLength ?? bytes });
    const sha256 = hash.digest('hex');
    if (sha256 !== req.sha256.toLowerCase()) {
        throw new DownloadError('checksum', `SHA-256 mismatch: got ${sha256}, expected ${req.sha256.toLowerCase()}. The download was discarded.`);
    }
    await fs.promises.rename(partial, req.dest);
    return { bytes, sha256, finalUrl: url };
}

async function drain(body: AsyncIterable<Buffer>): Promise<void> {
    try { for await (const _ of body) { /* discard */ } } catch { /* the next step reports */ }
}

/** SHA-256 of a file, for a verified copy in the download cache. */
export async function sha256File(file: string, signal?: AbortSignal): Promise<string> {
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(file, { signal })) { hash.update(chunk as Buffer); }
    return hash.digest('hex');
}
