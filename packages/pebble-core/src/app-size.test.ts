import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { PlatformSize, binaryMemory, elfSize, headerVirtualSize, parsePlatformLimits, platformLevel, sizeLevel, sizeLine, usedKb, withLimits } from './app-size.js';
import { builtSizes, recordBuild, recordFailedBuild } from './artifact.js';
import { readProject } from './pebble.js';

/** In the format of SDK 4.44's pebble_sdk_platform.py. */
const LIMITS = `# comment
aplite_platform = {
    "NAME": "aplite",
    "MAX_APP_BINARY_SIZE": 0x10000,  # 64K
    "MAX_APP_MEMORY_SIZE": 0x6000,  # 24K
    "MAX_WORKER_MEMORY_SIZE": 0x2800,  # 10K
    "MAX_RESOURCES_SIZE_APPSTORE": 0x20000,  # 128K
    "MAX_RESOURCES_SIZE_APPSTORE_2_X": 0x18000,  # 96K
    "MAX_RESOURCES_SIZE": 0x80000,  # 512K
    "DEFINES": ["PBL_BW", "PBL_DISPLAY_WIDTH=144"],
}

emery_platform = {
    'NAME': 'emery',
    'MAX_APP_MEMORY_SIZE': 131072,
    'MAX_WORKER_MEMORY_SIZE': SOMETHING_ELSE,
    'MAX_RESOURCES_SIZE': 0x100000,
}

pebble_platforms = {
    "emery": emery_platform,
    "aplite": aplite_platform,
}
`;

/** Section headers only: [name, flags, address, size]. The numbers of the first test are those of a real build. */
function elf(sections: [string, number, number, number][]): Buffer {
    const all: [string, number, number, number][] = [['', 0, 0, 0], ...sections, ['.shstrtab', 0, 0, 0]];
    const names = Buffer.from(all.map(s => s[0]).join('\0') + '\0', 'latin1'), head = Buffer.alloc(52), table = Buffer.alloc(40 * all.length);
    head.write('\x7fELF\x01\x01', 'latin1');
    head.writeUInt32LE(52 + names.length, 32); head.writeUInt16LE(40, 46); head.writeUInt16LE(all.length, 48); head.writeUInt16LE(all.length - 1, 50);
    let name = 0;
    all.forEach(([text, flags, address, size], i) => {
        [name, 1, flags, address, 52, size].forEach((v, field) => table.writeUInt32LE(v, i * 40 + field * 4));
        name += text.length + 1;
    });
    return Buffer.concat([head, names, table]);
}
const APP = elf([['.header', 2, 0, 0x84], ['.note.gnu.build-id', 2, 0x84, 0x24], ['.text', 6, 0xa8, 0x333], ['.rel.text', 0x40, 0, 0x1f8], ['.init', 6, 0x3dc, 4], ['.fini', 6, 0x3e0, 4],
    ['.data', 3, 0x3e8, 0xb], ['.got', 3, 0x3f4, 0xc], ['.got.plt', 3, 0x400, 0xc], ['.bss', 3, 0x410, 0x1b70], ['.debug_info', 0, 0, 0xce9]]);

function bin(virtualSize: number, version = [0x10, 1]): Buffer {
    const b = Buffer.alloc(0x90);
    b.write('PBLAPP'); b[8] = version[0]; b[9] = version[1];
    b.writeUInt16LE(virtualSize & 0xffff, 0x80); b[0x83] = virtualSize >> 16;
    return b;
}

test('the limits are read from the SDK\'s platform file; what is not a number is left out', () => {
    assert.deepEqual(parsePlatformLimits(LIMITS), { aplite: { memory: 0x6000, worker: 0x2800, resources: 0x20000 }, emery: { memory: 0x20000 } });
    assert.deepEqual(parsePlatformLimits(LIMITS.replace(/\n/g, '\r\n')), parsePlatformLimits(LIMITS));
    assert.deepEqual(parsePlatformLimits(''), {});
    assert.deepEqual(parsePlatformLimits('Traceback: no such file'), {});
});

test('the memory of a binary is text + data + bss without padding, as arm-none-eabi-size counts it', () => {
    assert.deepEqual(elfSize(APP), { size: 995 + 35 + 7024, end: 8064 });
    assert.deepEqual(elfSize(elf([['.text', 6, 0, 100], ['.data', 3, 100, 8]])), { size: 108, end: 108 });
    for (const bad of [Buffer.alloc(0), Buffer.from('text'), APP.subarray(0, 60), APP.subarray(0, APP.length - 30), elf([])]) { assert.equal(elfSize(bad), undefined); }
});

test('an ELF file counts only when the bundled binary was made from it', () => {
    assert.equal(binaryMemory(bin(8064), APP), 8054);
    assert.equal(binaryMemory(bin(8068), APP), undefined);
    assert.equal(binaryMemory(undefined, APP), undefined);
    assert.equal(binaryMemory(bin(8064)), undefined);
    assert.equal(headerVirtualSize(bin(0x12345)), 0x12345);
    assert.equal(headerVirtualSize(bin(0x12345, [0x10, 0])), 0x2345, 'older headers have 16 bits');
    assert.equal(headerVirtualSize(Buffer.from('PBLAPP')), undefined);
    assert.equal(headerVirtualSize(Buffer.alloc(0x90)), undefined);
});

test('a value without a limit, or a platform without values, is left out', () => {
    assert.deepEqual(withLimits([{ platform: 'aplite', memory: 5, resources: 0 }, { platform: 'emery', resources: 7 }, { platform: 'new', memory: 5 }], parsePlatformLimits(LIMITS)),
        [{ platform: 'aplite', memory: { used: 5, limit: 0x6000 }, resources: { used: 0, limit: 0x20000 } }]);
    assert.deepEqual(withLimits([{ platform: 'aplite', memory: 5 }], {}), []);
});

const KB = 1024, use = (used: number, limit: number) => ({ used: used * KB, limit: limit * KB });

test('nearly full from 85 %, over the limit only above it', () => {
    assert.equal(sizeLevel({ used: 849, limit: 1000 }), 'ok');
    assert.equal(sizeLevel({ used: 850, limit: 1000 }), 'high');
    assert.equal(sizeLevel({ used: 1000, limit: 1000 }), 'high');
    assert.equal(sizeLevel({ used: 1001, limit: 1000 }), 'over');
    assert.equal(platformLevel({ platform: 'emery', memory: use(1, 128), worker: use(9, 10), resources: use(257, 256) }), 'over');
    assert.deepEqual([use(18.4, 128), use(0.93, 128), use(21.3, 24), use(23.99, 24), use(24, 24), { used: 24 * KB + 1, limit: 24 * KB }, use(0, 24), { used: 4, limit: 24 * KB }].map(usedKb),
        ['18', '0.9', '21.3', '23.9', '24', '24.1', '0', '0.1']);
});

test('the closed line is about the selected watch and names trouble on the others', () => {
    const ok = (platform: string): PlatformSize => ({ platform, memory: use(18, 128), resources: use(42, 256) });
    const high = (platform: string): PlatformSize => ({ platform, memory: use(21, 24), resources: use(38, 128) });
    assert.equal(sizeLine([]), undefined);
    assert.deepEqual(sizeLine([ok('basalt'), ok('emery')], 'emery'), { text: 'emery: 18 KB of 128 KB memory', warnings: [] });
    assert.equal(sizeLine([ok('basalt')], 'emery')!.text, 'basalt: 18 KB of 128 KB memory');
    assert.deepEqual(sizeLine([high('aplite'), ok('emery')], 'emery')!.warnings, [{ level: 'high', text: 'aplite nearly full' }]);
    assert.deepEqual(sizeLine([high('aplite'), ok('emery')], 'aplite'), { text: 'aplite: 21 KB of 24 KB memory', warnings: [{ level: 'high', text: 'nearly full' }] });
    assert.deepEqual(sizeLine([high('aplite'), high('basalt'), high('chalk'), { platform: 'emery', memory: use(1, 128), resources: use(300, 256) }, { platform: 'flint', resources: use(257, 256) }], 'emery'), {
        text: 'emery: 300 KB of 256 KB resources',
        warnings: [{ level: 'over', text: 'over the limit' }, { level: 'over', text: 'flint over the limit' }, { level: 'high', text: 'aplite and 2 more nearly full' }],
    });
    assert.equal(sizeLine([{ platform: 'emery', memory: use(1, 128), worker: use(9, 10) }])!.text, 'emery: 9 KB of 10 KB worker memory');
    assert.equal(sizeLine([{ platform: 'emery', resources: use(7.6, 256) }])!.text, 'emery: 7.6 KB of 256 KB resources');
});

/** A stored (not deflated) ZIP. */
function zip(files: Record<string, Buffer>): Buffer {
    const local: Buffer[] = [], central: Buffer[] = [];
    let offset = 0;
    for (const [name, data] of Object.entries(files)) {
        const head = Buffer.alloc(30), entry = Buffer.alloc(46);
        head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(name.length, 26);
        entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt32LE(zlib.crc32(data), 16); entry.writeUInt32LE(data.length, 20); entry.writeUInt32LE(data.length, 24);
        entry.writeUInt16LE(name.length, 28); entry.writeUInt32LE(offset, 42);
        local.push(head, Buffer.from(name), data); central.push(entry, Buffer.from(name));
        offset += 30 + name.length + data.length;
    }
    const directory = Buffer.concat(central), end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10);
    end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
    return Buffer.concat([...local, directory, end]);
}

test('builtSizes reads the last build of this IDE and nothing else', () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pebble app size test ')), dir = path.join(work, 'app');
    process.env.PEBBLE_WORKBENCH_DATA_DIR = path.join(work, 'data');
    const write = (name: string, data: string | Buffer) => { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), data); };
    const uuid = '11111111-2222-3333-4444-555555555555', pbw = path.join(dir, 'build', 'app.pbw');
    const project = (projectType?: string) => { write('package.json', JSON.stringify({ name: 'app', pebble: { uuid, projectType } })); return readProject(dir).project!; };
    const build = () => recordBuild(dir, pbw, hashOf(), '4.44');
    const hashOf = () => ({ 'package.json': 'as built' });
    try {
        const app = project();
        write('build/app.pbw', zip({
            'appinfo.json': Buffer.from(JSON.stringify({ uuid })), 'pebble-js-app.js': Buffer.from('js'),
            'emery/manifest.json': Buffer.from('{}'), 'emery/pebble-app.bin': bin(8064), 'emery/pebble-worker.bin': bin(108), 'emery/app_resources.pbpack': Buffer.alloc(300),
            'aplite/manifest.json': Buffer.from('{}'), 'aplite/pebble-app.bin': bin(8064), 'aplite/app_resources.pbpack': Buffer.alloc(200),
        }));
        write('build/emery/pebble-app.elf', APP);
        write('build/emery/pebble-worker.elf', elf([['.text', 6, 0, 100], ['.data', 3, 100, 8]]));
        const emery = { platform: 'emery', memory: 8054, worker: 108, resources: 300 }, aplite = { platform: 'aplite', memory: undefined, worker: undefined, resources: 200 };
        assert.deepEqual(builtSizes(app, '4.44', true), [], 'not built here');
        build();
        // The record says that package.json has changed since the build began.
        assert.deepEqual(builtSizes(app, '4.44', true), [aplite, emery], 'aplite has no ELF file, so no memory');
        assert.deepEqual(builtSizes(app, '4.44', false), [], 'outdated when the project is opened');
        assert.deepEqual(builtSizes(project('moddable'), '4.44', true), [aplite, { ...emery, memory: undefined, worker: undefined }], 'Alloy: resources only');
        assert.deepEqual(builtSizes(project('package'), '4.44', true), []);
        assert.deepEqual(builtSizes(project('plugin'), '4.44', true), []);
        recordFailedBuild(dir);
        assert.deepEqual(builtSizes(project(), '4.44', true), [], 'the build after it failed');
        build();
        fs.rmSync(path.join(dir, 'build'), { recursive: true });
        assert.deepEqual(builtSizes(app, '4.44', true), [], 'after Clean');
    } finally { fs.rmSync(work, { recursive: true, force: true }); }
});
