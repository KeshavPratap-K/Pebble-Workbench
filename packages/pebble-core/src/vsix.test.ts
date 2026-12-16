import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { VSIX_LIMITS, downloadVsix, inspectVsix, inspectVsixData, publicUrl, vsixProblems } from './vsix.js';

// The package builder and the local registry that the checks of the real app use too.
let fixtures: any;
before(async () => { fixtures = await import(pathToFileURL(path.resolve(__dirname, '../../../tests/marketplace-fixtures.mjs')).href); });

const temp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pebble-vsix-')), 'x.vsix');
const host = { apiVersion: '1.144.0', platform: 'win32-x64', satisfies: (_: string, range: string) => range !== '^99.0.0' };

test('a package says what it is', () => {
    const info = inspectVsixData(fixtures.vsix('hello', '1.2.0', { preRelease: true, manifest: { extensionDependencies: ['a.b'], displayName: '%name%' }, files: { 'extension/package.nls.json': '{"name":"Greeter"}' } }));
    assert.deepEqual([info.id, info.version, info.displayName, info.engine, info.preRelease, info.dependencies, info.hasCode], ['pebble-test.hello', '1.2.0', 'Greeter', '^1.80.0', true, ['a.b'], true]);
    assert.equal(info.sha256.length, 64);
    assert.deepEqual(vsixProblems(info, host), []);
});

test('incompatible packages are refused with the reason', () => {
    const problems = (options: object) => vsixProblems(inspectVsixData(fixtures.vsix('x', '1.0.0', options)), host).join(' ');
    assert.match(problems({ manifest: { engines: { vscode: '^99.0.0' } } }), /needs VS Code API \^99/);
    assert.match(problems({ target: 'linux-x64' }), /built for linux-x64/);
    assert.equal(problems({ target: 'win32-x64' }), '');
    assert.match(problems({ manifest: { engines: undefined } }), /engines\.vscode/);
});

test('broken, wrong and hostile archives are refused', () => {
    const throws = (data: Buffer, message: RegExp, limits = VSIX_LIMITS) => assert.throws(() => inspectVsixData(data, limits), message);
    throws(Buffer.from('MZ this is a program'), /not a VSIX/);
    throws(fixtures.vsix().subarray(0, 200), /not a VSIX|damaged/);
    throws(fixtures.zip({ 'readme.txt': 'x' }), /package\.json is missing/);
    throws(fixtures.zip({ 'extension/package.json': '{ nope' }), /not valid/);
    throws(fixtures.zip({ 'extension/package.json': '{"name":"../x","publisher":"a","version":"1.0.0"}' }), /publisher, name and version/);
    throws(fixtures.vsix('x', '1.0.0', { files: { '../outside.txt': 'x' } }), /leaves its folder/);
    throws(fixtures.vsix('x', '1.0.0', { files: { 'C:/outside.txt': 'x' } }), /leaves its folder/);
    throws(fixtures.vsix('x', '1.0.0', { files: { 'extension/big.bin': Buffer.alloc(100000) } }), /more than the allowed size/, { ...VSIX_LIMITS, unpacked: 50000 });
    throws(fixtures.vsix(), /too many files/, { ...VSIX_LIMITS, entries: 2 });
    const file = temp();
    fs.writeFileSync(file, fixtures.vsix());
    assert.throws(() => inspectVsix(file, { ...VSIX_LIMITS, bytes: 100 }), /larger than/);
});

type Send = (status: number, body: string | Buffer, type: string, headers?: Record<string, string>) => void;

test('downloads follow few redirects, have limits, can be cancelled and leave nothing behind', async () => {
    const server = await fixtures.registry([{ name: 'hello', version: '1.0.0' }]);
    const redirect = (to: string) => (_: unknown, base: string, send: Send) => send(302, '', 'text/plain', { location: to.replace('BASE', base) });
    server.extra.set('/release', redirect('BASE/files/pebble-test.hello-1.0.0.vsix?signature=secret'));
    server.extra.set('/loop', redirect('BASE/loop'));
    server.extra.set('/scheme', redirect('file:///c:/windows/win.ini'));
    server.extra.set('/big', (_: unknown, __: string, send: Send) => send(200, Buffer.alloc(5000), 'application/octet-stream'));
    server.extra.set('/never', () => undefined);
    try {
        const file = temp();
        const { finalUrl } = await downloadVsix(`${server.url}/release?token=secret`, file);
        assert.equal(finalUrl, `${server.url}/files/pebble-test.hello-1.0.0.vsix`);
        assert.equal(inspectVsix(file).id, 'pebble-test.hello');
        const fails = async (address: string, message: RegExp, options = {}) => {
            const target = temp();
            await assert.rejects(downloadVsix(address, target, options), (e: Error) => { assert.match(e.message, message); assert.doesNotMatch(e.message, /secret/); return true; });
            assert.equal(fs.existsSync(target), false);
        };
        await fails(`${server.url}/loop`, /Too many redirects/);
        await fails(`${server.url}/scheme`, /Only https/);
        await fails(`${server.url}/missing?token=secret`, /HTTP 404/);
        await fails(`${server.url}/big`, /larger than/, { maxBytes: 1000 });
        await fails(`${server.url}/never`, /stalled/, { stallMs: 200 });
        const cancel = new AbortController();
        setTimeout(() => cancel.abort(), 100);
        await fails(`${server.url}/never`, /cancelled/, { signal: cancel.signal });
        await fails('ftp://example.com/x.vsix', /Only https/);
        await fails('http://user:secret@127.0.0.1/x', /credentials/);
        await fails('http://127.0.0.1:1/x', /cannot be reached/);
        assert.equal(publicUrl('https://a.example.com/x?sig=secret#t'), 'https://a.example.com/x');
    } finally {
        await server.close();
    }
});

/** A body that sends `count` chunks, one every `gap` ms, and fails when the download is aborted. */
const trickle = (count: number, gap: number) => ((_url: unknown, init: { signal: AbortSignal }) => {
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            init.signal.addEventListener('abort', () => { try { controller.error(new Error('aborted')); } catch { /* closed */ } });
            void (async () => {
                for (let i = 0; i < count && !init.signal.aborted; i++) {
                    await new Promise(resolve => setTimeout(resolve, gap));
                    try { controller.enqueue(new Uint8Array(10)); } catch { return; }
                }
                try { controller.close(); } catch { /* aborted */ }
            })();
        },
    });
    return Promise.resolve(new Response(body, { status: 200 }));
}) as unknown as typeof globalThis.fetch;

test('a slow download that keeps sending is not a stall, but has an overall limit', async () => {
    const slow = temp();
    // 12 chunks 50 ms apart take about 600 ms, three times the stall limit.
    await downloadVsix('https://example.com/x.vsix', slow, { fetch: trickle(12, 50), stallMs: 200 });
    assert.equal(fs.statSync(slow).size, 120);
    const capped = temp();
    await assert.rejects(downloadVsix('https://example.com/x.vsix', capped, { fetch: trickle(100, 50), stallMs: 200, totalMs: 300 }), /took too long/);
    assert.equal(fs.existsSync(capped), false);
});

test('a server on the network cannot redirect a download to this computer', async () => {
    const asked: string[] = [];
    const fetch = (async (url: URL) => {
        asked.push(url.href);
        return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:8080/admin' } });
    }) as unknown as typeof globalThis.fetch;
    const target = temp();
    await assert.rejects(downloadVsix('https://example.com/x.vsix', target, { fetch }), /redirected to this computer/);
    assert.deepEqual(asked, ['https://example.com/x.vsix']);
    assert.equal(fs.existsSync(target), false);
});

test('a file that ends inside its ZIP end record is refused with a clear message', () => {
    const data = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(30), Buffer.from('PK\x05\x06', 'latin1'), Buffer.alloc(4)]);
    assert.throws(() => inspectVsixData(data), /not a VSIX package/);
});
