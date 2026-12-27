import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { EMULATOR_STORAGE, STORAGE_FULL_ACTION, StorageAction, parseStorage, storageFull } from './emulator-storage.js';

// The script itself, on made-up images. It needs a Python 3; without one only the parsing is tested.
const python = ['python3', 'python'].find(p => spawnSync(p, ['-I', '-c', 'print(1)'], { encoding: 'utf8' }).stdout?.trim() === '1');
const skip = python ? false : 'no Python 3';

const PAGE = 4096, PER_BLOCK = 16, BLOCK = PAGE * PER_BLOCK, SIZE = 32 * 1024 * 1024;
/** The file system's first block and its size in the images of emery, flint and gabbro (SDK 4.44). */
const FIRST = 171, BLOCKS = 329;
const FREE = 0xfffe, DELETED = 0xfcfd, START = 0xfcfa, NEXT = 0xfcf6;

let data: string, flash: string;
beforeEach(() => {
    data = fs.mkdtempSync(path.join(os.tmpdir(), 'pebble storage '));
    fs.mkdirSync(path.join(data, 'pebble-sdk', 'SDKs', 'current', 'sdk-core'), { recursive: true });
    fs.writeFileSync(path.join(data, 'pebble-sdk', 'SDKs', 'current', 'sdk-core', 'manifest.json'), '{"version":"4.44"}');
    fs.mkdirSync(path.join(data, 'pebble-sdk', '4.44', 'emery'), { recursive: true });
    flash = path.join(data, 'pebble-sdk', '4.44', 'emery', 'qemu_spi_flash.bin');
});
afterEach(() => fs.rmSync(data, { recursive: true, force: true }));

/** An image whose block `b` has pages with the flags `flags(b, page)`; used and deleted pages have content. */
function image(flags: (block: number, page: number) => number, eraseCount = 1): Buffer {
    const b = Buffer.alloc(SIZE, 0xff);
    b.fill('resources', 0, 100_000);
    for (let block = 0; block < BLOCKS; block++) {
        for (let page = 0; page < PER_BLOCK; page++) {
            const at = (FIRST + block) * BLOCK + page * PAGE, f = flags(block, page);
            if (f !== FREE) { b.fill(`data of ${block}/${page} `, at + 28, at + PAGE); }
            b.writeUInt16BE(0x0150, at);
            b.writeUInt16BE(f, at + 2);
            b.writeUInt32LE(0xffffffff, at + 4);
            b.writeUInt32LE(eraseCount, at + 8);
        }
    }
    return b;
}
/** Block 0 is in use, block 1 mixed, block 2 free, the others deleted. */
const full = () => image((b, p) => b === 0 ? p ? NEXT : START : b === 1 ? p === 3 ? START : DELETED : b === 2 ? FREE : DELETED);
const run = (action: StorageAction) => {
    const env = { ...process.env, HOME: data, USERPROFILE: data, XDG_DATA_HOME: data };
    const r = spawnSync(python!, ['-I', '-c', EMULATOR_STORAGE, action, 'emery'], { encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stderr);
    const [report] = parseStorage(r.stdout);
    assert.ok(report, r.stdout);
    return report;
};
const files = () => fs.readdirSync(path.dirname(flash)).sort();
const unchanged = (before: Buffer) => { assert.ok(fs.readFileSync(flash).equals(before)); assert.deepEqual(files(), ['qemu_spi_flash.bin']); };

test('the script passes as an argument of wsl.exe', () => assert.doesNotMatch(EMULATOR_STORAGE, /["\0]/));

test('blocks with only deleted pages are erased; every other byte stays', { skip }, () => {
    const before = full();
    fs.writeFileSync(flash, before);
    assert.deepEqual(run('clean'), { platform: 'emery', state: 'cleaned', free: 16, total: 5264, freed: 326 * 16 });
    const after = fs.readFileSync(flash), firstDead = (FIRST + 3) * BLOCK, end = (FIRST + BLOCKS) * BLOCK;
    assert.ok(after.subarray(0, firstDead).equals(before.subarray(0, firstDead)), 'resources, used, mixed and free blocks');
    assert.ok(after.subarray(end).equals(before.subarray(end)));
    const page = Buffer.alloc(PAGE, 0xff);
    // As the firmware writes it after an erase: the count goes up by one.
    Buffer.from('0150fffeffffffff02000000', 'hex').copy(page);
    for (let at = firstDead; at < end; at += PAGE) { assert.ok(after.subarray(at, at + PAGE).equals(page), `page at ${at}`); }
    assert.ok(fs.readFileSync(`${flash}.workbench-backup`).equals(before));

    assert.equal(run('done').state, 'done');
    assert.deepEqual(files(), ['qemu_spi_flash.bin']);
    assert.deepEqual(run('clean'), { platform: 'emery', state: 'ok', free: 327 * 16, total: 5264 });
});

test('a start that failed gets the old storage back', { skip }, () => {
    const before = full();
    fs.writeFileSync(flash, before);
    run('clean');
    assert.equal(run('undo').state, 'undone');
    unchanged(before);
    assert.equal(run('undo').state, 'none');
});

test('an interrupted cleaning loses nothing', { skip }, () => {
    const before = full();
    fs.writeFileSync(flash, before);
    // While it wrote the new file.
    fs.writeFileSync(`${flash}.workbench-new`, 'half');
    assert.equal(run('clean').state, 'cleaned');
    assert.equal(files().length, 2);
    // After the swap, before the emulator answered: the backup stays, and nothing is cleaned again.
    assert.equal(run('clean').state, 'pending');
    assert.equal(run('undo').state, 'undone');
    // Between the backup and the swap: both names are the same file.
    fs.linkSync(flash, `${flash}.workbench-backup`);
    assert.equal(run('clean').state, 'cleaned');
    assert.ok(fs.readFileSync(`${flash}.workbench-backup`).equals(before));
    // The emulator ran for a while since, for example from a terminal: the cleaned file works.
    const later = new Date(Date.now() + 3_600_000);
    fs.utimesSync(flash, later, later);
    assert.equal(run('clean').state, 'ok');
    assert.deepEqual(files(), ['qemu_spi_flash.bin']);
});

test('nothing changes with enough free pages, or without a block to erase', { skip }, () => {
    for (const before of [image(b => b < 164 ? DELETED : FREE), image((_, p) => p ? DELETED : START), image(b => b ? 0xfcf8 : FREE)]) {
        fs.writeFileSync(flash, before);
        assert.equal(run('clean').state, 'ok');
        unchanged(before);
    }
    fs.writeFileSync(flash, image(b => b < 165 ? DELETED : FREE));
    assert.equal(run('clean').state, 'cleaned');
});

test('nothing changes when the file does not look as expected', { skip }, () => {
    const broken = (change: (b: Buffer) => void) => { const b = full(); change(b); return b; };
    const at = (FIRST + 100) * BLOCK;
    const cases: [string, Buffer][] = [
        ['flags', broken(b => { b[at + 3] = 0xf0; })],
        ['last written', broken(b => { b[at + 2] = 0x12; })],
        ['reserved bytes', broken(b => { b[at + 5] = 0; })],
        ['a block without the magic', broken(b => { b.fill(0xff, at, at + BLOCK); })],
        ['no file system', Buffer.alloc(SIZE, 0xff)],
        ['no blank page', image(() => DELETED)],
        ['free pages with content', broken(b => { for (let p = 0; p < PER_BLOCK; p++) { b[(FIRST + 2) * BLOCK + p * PAGE + 2000] = 0; } })],
    ];
    for (const [name, before] of cases) {
        fs.writeFileSync(flash, before);
        assert.equal(run('clean').state, 'error', name);
        unchanged(before);
    }
});

test('the storage of the other platforms has another size and is left alone', { skip }, () => {
    const before = Buffer.alloc(SIZE / 2, 0xff);
    fs.writeFileSync(flash, before);
    assert.equal(run('clean').state, 'none');
    assert.equal(run('check').state, 'none');
    unchanged(before);
});

test('no storage yet: a backup from before a reset goes', { skip }, () => {
    fs.writeFileSync(`${flash}.workbench-backup`, 'old');
    assert.equal(run('clean').state, 'none');
    assert.deepEqual(files(), []);
});

test('a file that a process has open is left alone', { skip: skip || !fs.existsSync('/proc/self/fd') }, () => {
    const before = full();
    fs.writeFileSync(flash, before);
    const fd = fs.openSync(flash, 'r');
    try { assert.equal(run('clean').state, 'busy'); } finally { fs.closeSync(fd); }
    unchanged(before);
    assert.equal(run('clean').state, 'cleaned');
});

test('full storage is recognised, and the advice names both ways', () => {
    const report = (line: string) => parseStorage(`${line}\r\n`)[0];
    assert.equal(storageFull(report('emery ok 16 5264')), true);
    assert.equal(storageFull(report('emery ok 900 5264')), false);
    assert.equal(storageFull(report('basalt none')), false);
    assert.equal(storageFull(undefined), false);
    assert.deepEqual(parseStorage('noise\nTraceback (most recent call last):\n'), []);
    assert.match(STORAGE_FULL_ACTION, /Restart Emulator.*Reset Emulator.*all emulators/);
});
