import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DownloadError, Transport, TransportResponse, downloadVerified, sha256File } from './runtime-download.js';

const DATA = Buffer.from('ubuntu base stand-in '.repeat(1000));
const SHA = createHash('sha256').update(DATA).digest('hex');
const body = (b: Buffer, cut?: number) => (async function* () { yield b.subarray(0, cut ?? b.length); })();

function scripted(responses: (Partial<TransportResponse> | Error)[], urls: string[] = []): Transport {
    return {
        get: async url => {
            urls.push(url);
            const r = responses.length > 1 ? responses.shift()! : responses[0];
            if (r instanceof Error) { throw r; }
            return { status: 200, body: body(DATA), contentLength: DATA.length, ...r };
        },
    };
}

function dest(): string { return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pw-dl-')), 'base.tar.gz'); }
const run = (transport: Transport, file = dest(), extra: object = {}) =>
    downloadVerified({ url: 'https://cdimage.example.test/base.tar.gz', sha256: SHA, dest: file, signal: new AbortController().signal, transport, sleep: async () => undefined, ...extra });

test('a verified download follows https redirects and renames the file only when the hash matches', async () => {
    const urls: string[] = [];
    const file = dest();
    const progress: number[] = [];
    const r = await run(scripted([{ status: 302, location: '/mirror/base.tar.gz', body: body(Buffer.alloc(0)) }, {}], urls), file, { onProgress: (p: { bytes: number }) => progress.push(p.bytes) });
    assert.equal(r.sha256, SHA);
    assert.equal(r.bytes, DATA.length);
    assert.equal(r.finalUrl, 'https://cdimage.example.test/mirror/base.tar.gz');
    assert.equal(await sha256File(file), SHA);
    assert.equal(fs.existsSync(file + '.partial'), false);
    assert.equal(progress.at(-1), DATA.length);
});

test('a redirect to plain http is refused', async () => {
    await assert.rejects(run(scripted([{ status: 301, location: 'http://evil.example.test/base.tar.gz', body: body(Buffer.alloc(0)) }])), (e: DownloadError) => e.code === 'redirect');
});

test('a hash mismatch is not retried and leaves no file', async () => {
    const urls: string[] = [];
    const file = dest();
    await assert.rejects(run(scripted([{ body: body(Buffer.from('other')), contentLength: 5 }], urls), file), (e: DownloadError) => e.code === 'checksum' && !e.transient);
    assert.equal(urls.length, 1);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), []);
});

test('HTTP 404 fails at once; 503, resets and short transfers are retried up to the limit', async () => {
    const a: string[] = [];
    await assert.rejects(run(scripted([{ status: 404, body: body(Buffer.alloc(0)) }], a)), (e: DownloadError) => e.code === 'http');
    assert.equal(a.length, 1);

    const b: string[] = [];
    const retries: string[] = [];
    const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    const r = await run(scripted([{ status: 503, body: body(Buffer.alloc(0)) }, reset, {}], b), dest(), { onRetry: (_: number, e: DownloadError) => retries.push(e.message) });
    assert.equal(r.attempts, 3);
    assert.equal(retries.length, 2);

    const c: string[] = [];
    const file = dest();
    await assert.rejects(run(scripted([{ body: body(DATA, 100) }], c), file), (e: DownloadError) => e.code === 'network' && /ended early/.test(e.message));
    assert.equal(c.length, 3);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), []);
});

test('a body larger than allowed is refused', async () => {
    await assert.rejects(run(scripted([{}]), dest(), { maxBytes: 100 }), (e: DownloadError) => e.code === 'too-large');
});

test('a cancel stops the transfer and removes the partial file', async () => {
    const controller = new AbortController();
    const file = dest();
    const transport: Transport = {
        get: async (_url, signal) => ({
            status: 200, contentLength: DATA.length,
            body: (async function* () {
                yield DATA.subarray(0, 10);
                controller.abort();
                await new Promise((_, reject) => { if (signal.aborted) { reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); } });
            })(),
        }),
    };
    await assert.rejects(downloadVerified({ url: 'https://x.test/a', sha256: SHA, dest: file, signal: controller.signal, transport }), (e: DownloadError) => e.code === 'cancelled');
    assert.deepEqual(fs.readdirSync(path.dirname(file)), []);
});

test('a refused redirect does not repeat the signed part of the address', async () => {
    await assert.rejects(run(scripted([{ status: 302, location: 'http://cdn.example.test/base.tar.gz?X-Amz-Signature=secret', body: body(Buffer.alloc(0)) }])),
        (e: DownloadError) => e.code === 'redirect' && e.message.includes('http://cdn.example.test/base.tar.gz') && !e.message.includes('secret'));
});

test('a body announced as too large is closed without being read', async () => {
    let closed = false, read = false;
    const stream = { [Symbol.asyncIterator]: () => ({ next: async () => { read = true; return { done: true, value: undefined }; }, return: async () => { closed = true; return { done: true, value: undefined }; } }) } as AsyncIterable<Buffer>;
    await assert.rejects(run(scripted([{ contentLength: 10_000, body: stream }]), dest(), { maxBytes: 100 }), (e: DownloadError) => e.code === 'too-large');
    assert.deepEqual([closed, read], [true, false]);
});
