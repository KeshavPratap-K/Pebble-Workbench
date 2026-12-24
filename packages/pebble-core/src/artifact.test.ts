import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { artifactStatus, exportPbw, findPbw, hashInputs, readPbw, recordBuild, recordFailedBuild } from './artifact.js';
import { readProject } from './pebble.js';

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
