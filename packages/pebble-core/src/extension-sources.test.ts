import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import {
    ExtensionSource, ExtensionSourcesConfig, RegistryClient, SourceRouter, checkSources, classifyError, defaultSources, loadProvenance,
    loadSources, newSourceId, normalizeSourceUrl, resolutionOrder, saveProvenance, saveSources, sourceErrors, sourceUrlWarning, testSource
} from './extension-sources.js';

const source = (id: string, patch: Partial<ExtensionSource> = {}): ExtensionSource => ({ id, name: id.toUpperCase(), protocol: 'open-vsx', url: `https://${id}.example.com`, enabled: true, ...patch });
const config = (...sources: ExtensionSource[]): ExtensionSourcesConfig => ({ version: 1, defaultSourceId: sources[0]?.id ?? '', sources });
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pebble-sources-'));

test('URLs and entries are checked', () => {
    assert.equal(normalizeSourceUrl(' https://Registry.example.com/vsx/ '), 'https://registry.example.com/vsx');
    for (const bad of ['', 'registry.example.com', 'ftp://x', 'file:///c:/x', 'https://u:p@x.com', 'https://x.com/?token=1']) { assert.throws(() => normalizeSourceUrl(bad), bad); }
    assert.equal(sourceUrlWarning('https://a.example.com'), undefined);
    assert.equal(sourceUrlWarning('http://127.0.0.1:8080'), undefined);
    assert.match(sourceUrlWarning('http://intranet')!, /plain HTTP/);
    const a = source('a');
    assert.deepEqual(sourceErrors(source('b'), [a]), []);
    assert.equal(sourceErrors(source('a', { name: 'Other', url: 'https://other.example.com' }), [a]).length, 1);
    assert.match(sourceErrors(source('b', { url: 'https://a.example.com/' }), [a]).join(), /already uses this URL/);
    assert.match(sourceErrors(source('b', { protocol: 'gallery' as never }), []).join(), /not supported/);
    assert.match(sourceErrors(source('b', { name: ' ' }), []).join(), /Enter a name/);
    assert.equal(newSourceId('My Registry!', [source('my-registry')]), 'my-registry-2');
});

test('the default source comes first and is an enabled one', () => {
    const c = checkSources({ ...config(source('a', { enabled: false }), source('b'), source('c')), defaultSourceId: 'a' });
    assert.equal(c.defaultSourceId, 'b');
    assert.deepEqual(resolutionOrder({ ...c, defaultSourceId: 'c' }).map(s => s.id), ['c', 'b']);
    assert.deepEqual(resolutionOrder(checkSources(config())), []);
});

test('sources are kept; a broken file never brings a removed source back', () => {
    const dir = temp(), file = path.join(dir, 'extension-sources.json');
    assert.deepEqual(loadSources(file), { config: defaultSources() });
    const mine = config(source('mine'), source('open-vsx', { url: 'https://open-vsx.org', enabled: false }));
    saveSources(file, mine);
    assert.deepEqual(loadSources(file).config, mine);
    assert.throws(() => saveSources(file, config(source('x'), source('x'))));
    assert.deepEqual(loadSources(file).config, mine);
    fs.writeFileSync(file, '{ oops');
    const broken = loadSources(file);
    assert.deepEqual(broken.config.sources, []);
    assert.match(broken.error!, /not valid/);
    const records = path.join(dir, 'p.json');
    saveProvenance(records, { 'a.b': { method: 'vsix', version: '1.0.0', installedAt: 'now' } });
    assert.equal(loadProvenance(records)['a.b'].method, 'vsix');
    assert.deepEqual(loadProvenance(path.join(dir, 'none')), {});
});

/** A registry holding `name → versions`; `fail` makes every request throw. */
function registry(content: Record<string, string[]>, calls: string[] = [], id = '', fail?: () => Error | undefined): RegistryClient {
    const entry = (key: string, version: string) => ({ namespace: key.split('.')[0], name: key.split('.')[1], version, publishedBy: { loginName: 'open-vsx' } });
    const check = (what: string) => { calls.push(`${id}:${what}`); const e = fail?.(); if (e) { throw e; } };
    return {
        async search() { check('search'); return { offset: 0, totalSize: Object.keys(content).length, extensions: Object.entries(content).map(([k, v]) => entry(k, v[0])) }; },
        async query(o) {
            check('query');
            const versions = (content[o.extensionId.toLowerCase()] ?? []).filter(v => !o.extensionVersion || v === o.extensionVersion);
            return { offset: 0, totalSize: versions.length, extensions: versions.map(v => entry(o.extensionId.toLowerCase(), v)) };
        },
    };
}

function setup(contents: Record<string, Record<string, string[]>>, down = new Set<string>(), pins = new Map<string, string>()) {
    const calls: string[] = [];
    let current = config(...Object.keys(contents).map(id => source(id)));
    const router = new SourceRouter({
        config: () => current, pin: id => pins.get(id), retryAfterMs: 0,
        client: s => registry(contents[s.id], calls, s.id, () => down.has(s.id) ? Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }) : undefined),
    });
    return { router, calls, down, pins, set: (c: ExtensionSourcesConfig) => { current = c; router.reset(); }, get: () => current };
}

test('search merges sources, keeps the first of a duplicate and survives a source that is down', async () => {
    const s = setup({ a: { 'p.one': ['1.0.0'], 'p.both': ['1.0.0'] }, b: { 'p.both': ['9.0.0'], 'p.two': ['2.0.0'] } });
    const all = await s.router.search({ query: 'p' });
    assert.deepEqual(all.extensions.map((e: any) => [e.name, e.pebbleSource, e.version]), [['one', 'a', '1.0.0'], ['two', 'b', '2.0.0'], ['both', 'a', '1.0.0']]);
    assert.deepEqual(all.extensions[2].pebbleAlso, ['b']);
    assert.deepEqual((await s.router.search({ pebbleSource: 'b' })).extensions.map((e: any) => e.pebbleSource), ['b', 'b']);
    s.down.add('a');
    const partial = await s.router.search({});
    assert.equal(partial.extensions.length, 2);
    assert.deepEqual(partial.pebbleFailures.map((f: any) => [f.sourceId, f.kind]), [['a', 'network']]);
    s.down.add('b');
    await assert.rejects(s.router.search({}), /A: Network unavailable.*B: Network unavailable/s);
    s.set(config(source('a', { enabled: false })));
    await assert.rejects(s.router.search({}), /No extension source is enabled/);
});

test('one extension comes from one source: pinned, listed or first; never the one with the newer version', async () => {
    const s = setup({ a: { 'p.both': ['1.0.0'] }, b: { 'p.both': ['9.0.0'], 'p.two': ['2.0.0'] } });
    assert.deepEqual((await s.router.query({ extensionId: 'p.both' })).extensions.map((e: any) => e.version), ['1.0.0']);
    // A version only the other source has is not fetched from there.
    assert.equal((await s.router.query({ extensionId: 'p.both', extensionVersion: '9.0.0' })).extensions.length, 0);
    assert.equal((await s.router.query({ extensionId: 'p.two' })).extensions[0].pebbleSource, 'b');
    s.pins.set('p.both', 'b');
    assert.equal((await s.router.query({ extensionId: 'P.Both' })).extensions[0].pebbleSource, 'b');
    s.set({ ...s.get(), sources: s.get().sources.map(x => x.id === 'b' ? { ...x, enabled: false } : x) });
    assert.equal((await s.router.query({ extensionId: 'p.both' })).extensions.length, 0, 'a disabled source of an installed extension is not replaced');
    s.pins.clear();
    s.set(config(source('b'), source('a')));
    assert.equal((await s.router.query({ extensionId: 'p.both' })).extensions[0].version, '9.0.0', 'order decides');
});

test('a first source that is down is not silently replaced; other publishing names are not Open VSX', async () => {
    const s = setup({ a: { 'p.both': ['1.0.0'] }, b: { 'p.both': ['9.0.0'] } }, new Set(['a']));
    await assert.rejects(s.router.query({ extensionId: 'p.both' }), /A: Network unavailable/);
    s.down.clear();
    const [found] = (await s.router.query({ extensionId: 'p.both' })).extensions;
    assert.equal(found.publishedBy.loginName, '');
});

test('a source that does not answer times out and is not asked again at once', async () => {
    let asked = 0, now = 0;
    const router = new SourceRouter({ config: () => config(source('a')), timeoutMs: 20, retryAfterMs: 1000, now: () => now, client: () => ({ search: () => { asked++; return new Promise<never>(() => undefined); }, query: async () => ({ offset: 0, totalSize: 0, extensions: [] }) }) });
    await assert.rejects(router.search({}), /Timeout/);
    await assert.rejects(router.search({}), /Timeout/);
    assert.equal(asked, 1);
    now = 2000;
    await assert.rejects(router.search({}), /Timeout/);
    assert.equal(asked, 2);
});

test('errors and the connection test name what went wrong', async () => {
    const kind = (e: unknown) => classifyError(e).kind;
    assert.equal(kind(Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } })), 'network');
    assert.equal(kind(Object.assign(new Error('fetch failed'), { cause: { code: 'SELF_SIGNED_CERT_IN_CHAIN' } })), 'tls');
    assert.equal(kind(new Error('Server returned code 401.')), 'auth');
    assert.equal(kind(new SyntaxError('Unexpected token < in JSON')), 'response');
    const good = async () => ({ status: 200, body: '{"offset":0,"totalSize":0,"extensions":[]}' });
    assert.equal((await testSource('https://a.example.com', good)).kind, 'ok');
    const answer = (status: number, body = '') => testSource('https://a.example.com', async () => ({ status, body }));
    assert.equal((await answer(401)).kind, 'auth');
    assert.equal((await answer(404)).kind, 'unsupported');
    assert.equal((await answer(200, '<html>')).kind, 'unsupported');
    assert.equal((await answer(200, '{"results":[]}')).kind, 'unsupported');
    assert.equal((await answer(500)).kind, 'response');
    assert.equal((await testSource('nope', good)).kind, 'url');
    assert.equal((await testSource('https://a.example.com', async () => { throw Object.assign(new Error('x'), { name: 'TimeoutError' }); })).kind, 'timeout');
});

test('a provenance file whose list is not an object counts as no provenance', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-prov-'));
    for (const extensions of ['null', '[]', '"x"']) {
        fs.writeFileSync(path.join(dir, 'p.json'), `{"version":1,"extensions":${extensions}}`);
        assert.deepEqual(loadProvenance(path.join(dir, 'p.json')), {});
    }
});
