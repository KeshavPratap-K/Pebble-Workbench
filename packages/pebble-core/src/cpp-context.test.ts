// No WSL: when compile_commands.json is written again, and the entries added for headers.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { addHeaderEntries, compileCommandsStale } from './cpp-context.js';

const CONTEXT = { platform: 'emery', sdk: '4.44', home: '/home/pebble' };
const COMPILER = '/home/pebble/.local/share/pebble-sdk/SDKs/4.44/toolchain/arm-none-eabi/bin/arm-none-eabi-gcc';

test('compile_commands.json: staleness and header entries', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pebble-cpp-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const write = (file: string, text = '') => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };
    const root = dir.replace(/^([A-Za-z]):/, (_, d) => `/mnt/${d.toLowerCase()}`).replace(/\\/g, '/');
    const entry = (file: string, compiler = COMPILER) => ({
        directory: `${root}/build`, file: `${root}/${file}`, output: `${root}/build/x.o`,
        arguments: [compiler, '-std=c99', '-DPBL_PLATFORM_EMERY', `${root}/${file}`, '-c', `-o${root}/build/x.o`],
    });
    const database = (...entries: object[]) => write('compile_commands.json', JSON.stringify(entries));
    const read = () => JSON.parse(fs.readFileSync(path.join(dir, 'compile_commands.json'), 'utf8'));

    for (const f of ['package.json', 'wscript', 'src/c/main.c', 'src/c/art.h', 'build/emery/src/resource_ids.auto.h']) { write(f); }
    assert.equal(compileCommandsStale(dir, CONTEXT), 'there is none yet');
    write('compile_commands.json', 'not json');
    assert.equal(compileCommandsStale(dir, CONTEXT), 'it cannot be read');
    database(entry('src/c/main.c'));
    assert.equal(compileCommandsStale(dir, CONTEXT), undefined);
    assert.equal(compileCommandsStale(dir, { ...CONTEXT, sdk: undefined, home: undefined }), undefined);
    assert.equal(compileCommandsStale(dir, { ...CONTEXT, platform: 'gabbro' }), 'the target is now gabbro');
    assert.equal(compileCommandsStale(dir, { ...CONTEXT, sdk: '4.5' }), 'the active SDK is now 4.5');
    assert.equal(compileCommandsStale(dir, { ...CONTEXT, home: '/home/alex' }), 'the runtime changed');

    write('src/c/second.c');
    assert.equal(compileCommandsStale(dir, CONTEXT), 'there are new source files');
    fs.rmSync(path.join(dir, 'src/c/second.c'));

    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(dir, 'package.json'), future, future);
    assert.equal(compileCommandsStale(dir, CONTEXT), 'package.json changed');
    fs.utimesSync(path.join(dir, 'package.json'), new Date(0), new Date(0));

    fs.rmSync(path.join(dir, 'build'), { recursive: true });
    assert.equal(compileCommandsStale(dir, CONTEXT), 'the generated headers are missing');
    write('build/emery/src/resource_ids.auto.h');

    database({ ...entry('src/c/main.c'), directory: '/mnt/c/elsewhere/build' });
    assert.equal(compileCommandsStale(dir, CONTEXT), 'it was written for another folder');
    // A database of the user's own, for another compiler, is never replaced.
    database({ ...entry('src/c/main.c', '/usr/bin/gcc'), directory: '/mnt/c/elsewhere' });
    assert.equal(compileCommandsStale(dir, CONTEXT), undefined);
    assert.equal(addHeaderEntries(dir), false);

    database(entry('src/c/main.c'));
    assert.equal(addHeaderEntries(dir), true);
    const [source, header] = read();
    assert.deepEqual(source, entry('src/c/main.c'));
    assert.equal(header.file, `${root}/src/c/art.h`);
    assert.deepEqual(header.arguments, [COMPILER, '-std=c99', '-DPBL_PLATFORM_EMERY', '-include', 'pebble.h',
        '-Wno-unused-function', '-Wno-unused-const-variable', '-Wno-unused-variable', '-xc-header', `${root}/src/c/art.h`]);
    assert.equal(addHeaderEntries(dir), false, 'unchanged: clangd is not restarted for nothing');
    write('src/new.h');
    assert.equal(addHeaderEntries(dir), true);
    assert.deepEqual(read().map((e: { file: string }) => e.file.slice(root.length + 1)), ['src/c/main.c', 'src/c/art.h', 'src/new.h']);
});
