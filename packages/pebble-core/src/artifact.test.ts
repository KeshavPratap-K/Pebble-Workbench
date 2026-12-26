import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { artifactStatus, exportPbw, findPbw, hashInputs, readPbw, recordBuild, recordFailedBuild } from './artifact.js';
import { MAX_PBW_BYTES, PbwFileError, copyPbwFile, readPbwFile, removePbwCopy } from './pbw-file.js';
import { readProject } from './pebble.js';
import { WatchDeployment } from './watch.js';
import type { WslProcess, WslResult, WslRunOptions } from './wsl.js';

/** A small ZIP, deflated like the SDK's. */
function zip(files: Record<string, string>): Buffer {
    const local: Buffer[] = [], central: Buffer[] = [];
    let offset = 0;
    for (const [name, text] of Object.entries(files)) {
        const data = Buffer.from(text), packed = zlib.deflateRawSync(data), head = Buffer.alloc(30), entry = Buffer.alloc(46);
        head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(8, 8); head.writeUInt16LE(name.length, 26);
        entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(8, 10); entry.writeUInt32LE(zlib.crc32(data), 16);
        entry.writeUInt32LE(packed.length, 20); entry.writeUInt32LE(data.length, 24); entry.writeUInt16LE(name.length, 28); entry.writeUInt32LE(offset, 42);
        local.push(head, Buffer.from(name), packed); central.push(entry, Buffer.from(name));
        offset += 30 + name.length + packed.length;
    }
    const directory = Buffer.concat(central), end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10);
    end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
    return Buffer.concat([...local, directory, end]);
}

const UUID = '11111111-2222-3333-4444-555555555555', OTHER = '99999999-2222-3333-4444-555555555555';
const bundle = (uuid: string, text = 'binary') => zip({ 'appinfo.json': JSON.stringify({ uuid, displayName: 'Test', versionLabel: '1.0.0' }), 'emery/manifest.json': '{}', 'emery/pebble-app.bin': text, 'basalt/manifest.json': '{}' });

function scratch() {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pebble artifact test '));
    process.env.PEBBLE_WORKBENCH_DATA_DIR = path.join(work, 'data');
    const dir = path.join(work, 'my app');
    fs.mkdirSync(path.join(dir, 'src', 'c'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'build'));
    const write = (name: string, data: string | Buffer) => fs.writeFileSync(path.join(dir, name), data);
    const manifest = (platforms: string[]) => write('package.json', JSON.stringify({ name: 'my-app', pebble: { uuid: UUID, targetPlatforms: platforms } }));
    manifest(['emery', 'basalt']);
    write('src/c/main.c', 'int main;');
    return { work, dir, write, manifest, project: () => readProject(dir).project! };
}

test('readPbw reads the bundle and refuses a damaged one', () => {
    const good = bundle(UUID);
    assert.deepEqual(readPbw(good), { uuid: UUID, name: 'Test', version: '1.0.0', platforms: ['basalt', 'emery'] });
    const damaged = Buffer.from(good);
    damaged[damaged.indexOf('pebble-app.bin') + 16] ^= 0xff;
    assert.throws(() => readPbw(damaged));
    assert.throws(() => readPbw(Buffer.from('no archive')), /not a ZIP/);
    assert.throws(() => readPbw(zip({ 'a.txt': 'x' })), /appinfo/);
});

test('findPbw takes the project\'s own bundle, whatever its name', () => {
    const { work, dir, write } = scratch();
    assert.equal(findPbw(dir, UUID), undefined);
    write('build/some name.pbw', bundle(UUID));
    write('build/other.pbw', bundle(OTHER));
    write('build/broken.pbw', 'x');
    write('build/some name_debug.pbw', bundle(UUID, 'debug'));
    const later = new Date(Date.now() + 5000);
    for (const f of ['other.pbw', 'broken.pbw', 'some name_debug.pbw']) { fs.utimesSync(path.join(dir, 'build', f), later, later); }
    assert.equal(path.basename(findPbw(dir, UUID)!), 'some name.pbw');
    write('build/.pebble_debug', '');
    assert.equal(path.basename(findPbw(dir, UUID)!), 'some name_debug.pbw');
    fs.rmSync(work, { recursive: true });
});

test('artifactStatus follows sources, configuration, failed builds, the SDK and foreign builds', () => {
    const { work, dir, write, manifest, project } = scratch();
    const state = (sdk?: string) => artifactStatus(project(), sdk);
    assert.equal(state().state, 'none');
    const pbw = path.join(dir, 'build', 'my app.pbw');
    fs.writeFileSync(pbw, bundle(UUID));
    assert.equal(state().state, 'unknown', 'a file alone proves nothing');
    recordBuild(dir, pbw, hashInputs(dir), '4.44');
    assert.equal(state('4.44').state, 'current');
    assert.equal(state('4.45').state, 'changed');

    // What no build reads does not matter: exports, notes, Git, screenshots.
    fs.mkdirSync(path.join(dir, '.git')); fs.mkdirSync(path.join(dir, 'screenshots')); fs.mkdirSync(path.join(dir, 'dist'));
    for (const f of ['exported.pbw', 'dist/exported.pbw', 'README.md', '.git/index', 'screenshots/a.png', 'compile_commands.json', '.lock-waf_linux_build']) { write(f, 'x'); }
    assert.equal(state().state, 'current');

    write('src/c/main.c', 'int other;');
    write('src/c/new.c', '');
    assert.deepEqual([state().state, state().reason], ['changed', 'Changed since the last build: src/c/main.c, src/c/new.c.']);
    fs.rmSync(path.join(dir, 'src/c/new.c'));
    write('src/c/main.c', 'int main;');
    assert.equal(state().state, 'current', 'the same content again');
    manifest(['emery']);
    assert.deepEqual([state().state, state().reason], ['changed', 'Changed since the last build: package.json.']);
    manifest(['emery', 'basalt']);
    fs.mkdirSync(path.join(dir, 'node_modules'));
    write('node_modules/.package-lock.json', '{}');
    assert.equal(state().state, 'changed', 'other packages installed');
    fs.rmSync(path.join(dir, 'node_modules'), { recursive: true });

    recordFailedBuild(dir);
    assert.equal(state().state, 'failed');
    recordBuild(dir, pbw, hashInputs(dir), '4.44');
    assert.equal(state().state, 'current');
    fs.writeFileSync(pbw, bundle(UUID, 'from a terminal'));
    assert.equal(state().state, 'unknown');
    fs.writeFileSync(pbw, 'x');
    assert.equal(state().state, 'none');

    // Another project has its own record.
    const copy = path.join(work, 'copy');
    fs.cpSync(dir, copy, { recursive: true });
    fs.writeFileSync(path.join(copy, 'build', 'my app.pbw'), bundle(UUID));
    assert.equal(artifactStatus(readProject(copy).project!).state, 'unknown');
    fs.rmSync(work, { recursive: true });
});

test('an edit made while the build ran counts as a change', () => {
    const { work, dir, write, project } = scratch();
    const inputs = hashInputs(dir);
    write('src/c/main.c', 'int edited;');
    write('build/a.pbw', bundle(UUID));
    recordBuild(dir, path.join(dir, 'build', 'a.pbw'), inputs);
    assert.equal(artifactStatus(project()).state, 'changed');
    fs.rmSync(work, { recursive: true });
});

test('exportPbw copies exactly the chosen file or says why not', t => {
    const { work, dir, write, project } = scratch();
    const pbw = path.join(dir, 'build', 'a.pbw');
    write('build/a.pbw', bundle(UUID));
    recordBuild(dir, pbw, hashInputs(dir));
    const choice = { sha256: artifactStatus(project()).sha256! };
    const message = (r: { diagnostics: { message: string }[] }) => r.diagnostics[0]?.message ?? 'ok';
    const folder = path.join(work, 'Ordner mit Leerzeichen 日本');
    const target = path.join(folder, 'Wätch Face.pbw');
    assert.match(message(exportPbw(project(), target, choice)), /the folder does not exist/);
    fs.mkdirSync(folder);
    assert.equal(message(exportPbw(project(), target, choice)), 'ok');
    assert.deepEqual(fs.readFileSync(target), fs.readFileSync(pbw));

    // Overwriting, also of something that is in the way.
    fs.writeFileSync(target, 'old');
    assert.equal(message(exportPbw(project(), target, choice)), 'ok');
    assert.deepEqual(fs.readFileSync(target), fs.readFileSync(pbw));
    fs.mkdirSync(path.join(folder, 'folder.pbw'));
    assert.match(message(exportPbw(project(), path.join(folder, 'folder.pbw'), choice)), /Could not export/);
    // System32 (or the root folder) refuses ordinary users; an elevated account (as on CI runners) may write there, so remove the copy and skip.
    const denied = process.platform === 'win32' ? path.join(process.env.SystemRoot!, 'System32', 'pebble-test.pbw') : '/pebble-test.pbw';
    const deniedResult = message(exportPbw(project(), denied, choice));
    if (deniedResult === 'ok') {
        fs.rmSync(denied, { force: true });
        t.diagnostic('The system folder is writable for this account (elevated); the refused-folder check was skipped.');
    } else {
        assert.match(deniedResult, /does not allow writing/);
    }
    assert.match(message(exportPbw(project(), path.join(folder, 'a.txt'), choice)), /ends in \.pbw/);
    assert.match(message(exportPbw(project(), pbw, choice)), /the built file itself/);
    assert.deepEqual(fs.readdirSync(folder).sort(), ['Wätch Face.pbw', 'folder.pbw'].sort(), 'no partial files');

    // Outdated only when the user accepted it, and never another file than the one shown.
    write('src/c/main.c', 'int changed;');
    assert.match(message(exportPbw(project(), target, choice)), /Changed since the last build: src\/c\/main\.c/);
    assert.equal(message(exportPbw(project(), target, { ...choice, acceptOutdated: true })), 'ok');
    write('build/a.pbw', bundle(UUID, 'another build'));
    assert.match(message(exportPbw(project(), target, { ...choice, acceptOutdated: true })), /changed in the meantime/);
    fs.rmSync(pbw);
    assert.match(message(exportPbw(project(), target, { ...choice, acceptOutdated: true })), /is gone/);
    fs.rmSync(work, { recursive: true });
});

/** Letters, spaces and signs that a shell, wsl.exe or a URI could take for something else. */
const AWKWARD = process.platform === 'win32' ? ["Wätch & 'Zeit' 日本 %PATH% %41 #1.pbw", '-x;$(id)`.PBW'] : ['Wätch & "Zeit" \'日本\' %41 #1.pbw', '-x;$(id)`\\\n.PBW'];

test('a chosen file is read from any path, and what is no watch app is refused with a reason', async () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pebble chosen test '));
    const file = (name: string, data: string | Buffer) => { fs.writeFileSync(path.join(work, name), data); return path.join(work, name); };
    const info = (extra: object = {}) => JSON.stringify({ uuid: UUID, shortName: 'Short', versionLabel: '2.1', ...extra });
    for (const name of AWKWARD) {
        const { sha256, ...shown } = await readPbwFile(file(name, bundle(UUID)));
        assert.match(sha256, /^[0-9a-f]{64}$/);
        assert.deepEqual(shown, { uuid: UUID, name: 'Test', version: '1.0.0', platforms: ['basalt', 'emery'], fileName: name, size: bundle(UUID).length });
    }
    assert.equal((await readPbwFile(file('nameless.pbw', zip({ 'appinfo.json': JSON.stringify({ uuid: UUID }), 'manifest.json': '{}' })))).name, 'nameless.pbw');
    assert.equal((await readPbwFile(file('long.pbw', zip({ 'appinfo.json': info({ displayName: `a\n\u202e${'b'.repeat(200)}` }), 'manifest.json': '{}' })))).name, `a ${'b'.repeat(62)}…`);

    const damaged = bundle(UUID);
    damaged[damaged.indexOf('pebble-app.bin') + 16] ^= 0xff;
    fs.mkdirSync(path.join(work, 'folder.pbw'));
    const large = file('large.pbw', '');
    fs.truncateSync(large, MAX_PBW_BYTES + 1);
    for (const [chosen, why] of [
        [file('damaged.pbw', damaged), /^damaged\.pbw is damaged/], [file('cut.pbw', bundle(UUID).subarray(0, 200)), /is damaged/], [file('empty.pbw', ''), /is damaged/],
        [file('text.pbw', 'no archive'), /is damaged, or not a \.pbw file/], [file('app.zip', bundle(UUID)), /is not a \.pbw file/], [path.join(work, 'folder.pbw'), /is not a file/],
        [file('other.pbw', zip({ 'a.txt': 'x' })), /is not a Pebble app/], [file('null.pbw', zip({ 'appinfo.json': 'null' })), /is not a Pebble app/],
        [file('nouuid.pbw', zip({ 'appinfo.json': '{}', 'manifest.json': '{}' })), /is not a Pebble app/],
        [file('plugin.pbw', zip({ 'appinfo.json': info({ plugin: { script: 'plugin.js' } }), 'plugin.js': '' })), /only a plugin/],
        [file('nowatch.pbw', zip({ 'appinfo.json': info() })), /no build for a watch/],
        [large, /too large.*16 MB/], [path.join(work, 'gone.pbw'), /not there any more/], ['relative.pbw', /is not a \.pbw file/],
    ] as const) {
        await assert.rejects(readPbwFile(chosen), (e: Error) => e instanceof PbwFileError && why.test(e.message), `${chosen}`);
    }
    fs.rmSync(work, { recursive: true });
});

test('only the file that was shown is installed, from a copy that is removed', async () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pebble chosen test '));
    const chosen = path.join(work, AWKWARD[0]);
    fs.writeFileSync(chosen, bundle(UUID));
    const { sha256 } = await readPbwFile(chosen);
    const copy = await copyPbwFile(chosen, sha256);
    assert.deepEqual(fs.readFileSync(copy), bundle(UUID));
    removePbwCopy(copy);
    assert.equal(fs.existsSync(path.dirname(copy)), false);

    let started = 0, given: string | undefined, content: Buffer | undefined, out = '', crash = '';
    let output = 'Installing app...\nApp install succeeded.\n', exitCode = 0, preparing: Promise<unknown> = Promise.resolve();
    class Played extends WatchDeployment {
        protected override async linuxPath(file: string) { given = file; content = fs.readFileSync(file); await preparing; return file; }
        protected override start(args: string[], options: WslRunOptions): WslProcess {
            started++;
            assert.equal(args.at(-1), given);
            const result = new Promise<WslResult>(resolve => setImmediate(() => {
                options.onOutput?.(output, 'stdout');
                resolve({ commandLine: [], exitCode, stdout: '', stderr: '', timedOut: false, cancelled: false, truncated: false, durationMs: 0 });
            }));
            return { result, kill: () => undefined };
        }
    }
    const watch = new Played({ onOutput: (_c, t) => { out += t; }, onWatchState: () => undefined, onCrash: r => { crash = r.message; } });
    const install = async (logs = false) => {
        const r = await watch.installFile(chosen, sha256, { kind: 'cloudpebble' }, logs);
        await new Promise(resolve => setImmediate(resolve));
        assert.ok(!given || !fs.existsSync(given), 'the copy is removed');
        return r;
    };
    assert.equal((await install()).outcome, 'installed');
    assert.deepEqual([started, content], [1, bundle(UUID)]);

    // A crash of it must not be looked up in some project.
    output += `[10:00:00] x.c:1> App fault! {${UUID}} PC: 0x100 LR: 0x200\n`;
    assert.equal((await install(true)).outcome, 'installed');
    for (let i = 0; i < 100 && !crash; i++) { await new Promise(resolve => setTimeout(resolve, 10)); }
    assert.match(crash, /^Test crashed .*installed from a PBW file, so its source code is not known/, out);

    output = 'This pbw has no flint build (it has basalt). Add "flint" to targetPlatforms in package.json and rebuild.\n'; exitCode = 1;
    const unsupported = await install();
    assert.deepEqual([unsupported.outcome, unsupported.diagnostics[0].action], ['unsupportedPlatform', 'Choose a file that supports this watch.']);

    // Cancelled while it is prepared.
    preparing = new Promise(resolve => setTimeout(resolve, 200)); started = 0; given = undefined;
    const pending = install();
    while (!given) { await new Promise(resolve => setImmediate(resolve)); }
    watch.cancel();
    assert.deepEqual([(await pending).outcome, started], ['cancelled', 0]);

    given = undefined;
    fs.writeFileSync(chosen, bundle(UUID, 'another'));
    const changed = await install();
    assert.deepEqual([changed.outcome, given, started], ['missingArtifact', undefined, 0]);
    assert.match(changed.diagnostics[0].message, /^Nothing was installed\. .* has changed since you chose it\.$/);
    fs.rmSync(work, { recursive: true });
    assert.match((await install()).diagnostics[0].message, /^Nothing was installed\. .* is not there any more\.$/);
    assert.deepEqual([started, watch.state.phase], [0, 'idle']);
});
