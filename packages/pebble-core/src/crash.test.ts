import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CrashLine, CrashReport, CrashWatcher, InstalledBuild, MAX_CRASHES, callBefore, explainCrash, parseAddr2line, parseCrash, readElf } from './crash.js';
import { hashInputs, recordBuild } from './artifact.js';
import { tempFolder } from './temp-test-support.js';

// Lines captured on flint (SDK 4.44) from runtime/fixtures/crash.
const UUID = 'c4a5e001-7b1d-4c55-9a53-2f0e6d1b8a90';
const WRITE = `[06:53:31] ault_handling.c:93> App fault! {${UUID}} PC: 0x1bc LR: 0x1dd`;
const POINTER = `[06:53:44] ault_handling.c:93> App fault! {${UUID}} PC: 0xfffffff0 LR: 0xdb`;
const FIRMWARE = `[06:53:58] ault_handling.c:93> App fault! {${UUID}} PC: 0x922be LR: 0x18d`;
const WORKER = `[06:54:10] ault_handling.c:93> Worker fault! {${UUID}} PC: 0xc4 LR: 0x7412d`;

test('the firmware\'s fault lines are read, and nothing else is', () => {
    assert.deepEqual(parseCrash(WRITE), { process: 'app', uuid: UUID, pc: 0x1bc, lr: 0x1dd });
    assert.deepEqual(parseCrash(WORKER), { process: 'worker', uuid: UUID, pc: 0xc4, lr: 0x7412d });
    // "???" is what the firmware prints for a register it does not know.
    assert.deepEqual(parseCrash(WRITE.replace('0x1bc', '???')), { process: 'app', uuid: UUID, pc: undefined, lr: 0x1dd });
    for (const line of [
        WRITE.slice(11), `${WRITE} `, `${WRITE}; id`, WRITE.replace('0x1bc', '0x1bc$(id)'), WRITE.replace('0x1bc', '-e'), WRITE.replace('0x1bc', '0x123456789'), WRITE.replace('0x1bc', '1bc'),
        WRITE.replace(UUID, '../../x'), `[06:53:31] main.c:3> he said: App fault! {${UUID}} PC: 0x1 LR: 0x2`, '[06:53:31] pw_crash.c:20> crash: bad write', '',
    ]) { assert.equal(parseCrash(line), undefined, line); }
});

/** A small ELF file with the sections that matter: the build ID note at 0x84 and code at 0xa8. */
function elf(code: Buffer, note?: Buffer): Buffer {
    const names = ['', '.note.gnu.build-id', '.text', '.shstrtab'], strings = Buffer.from(names.join('\0') + '\0');
    const parts = [Buffer.alloc(0), note ?? Buffer.alloc(0), code, strings], at = [0, 0x84, 0xa8, 0];
    const head = Buffer.alloc(52), table = Buffer.alloc(4 * 40);
    head.writeUInt32BE(0x7f454c46, 0); head[4] = 1; head[5] = 1;
    let offset = 52, name = 0;
    parts.forEach((p, i) => {
        table.writeUInt32LE(name, i * 40); table.writeUInt32LE(at[i], i * 40 + 12); table.writeUInt32LE(offset, i * 40 + 16); table.writeUInt32LE(p.length, i * 40 + 20);
        offset += p.length; name += names[i].length + 1;
    });
    head.writeUInt32LE(offset, 32); head.writeUInt16LE(40, 46); head.writeUInt16LE(4, 48); head.writeUInt16LE(3, 50);
    return Buffer.concat([head, ...parts, table]);
}

const NOTE = Buffer.concat([Buffer.from('040000001400000003000000474e5500', 'hex'), createHash('sha1').update('one').digest()]);
/** Code with a call before each return address of the captured lines. */
function code(): Buffer {
    const text = Buffer.alloc(0x3e2);
    const put = (address: number, ...halfwords: number[]) => halfwords.forEach((h, i) => text.writeUInt16LE(h, address - 0xa8 + i * 2));
    put(0x1d8, 0xf7ff, 0xffee); // bl, returns to 0x1dc
    put(0xd8, 0x4798); // blx r3, returns to 0xda
    put(0x188, 0xf000, 0xf8f0);
    return text;
}

function scratch() {
    const work = tempFolder('pebble crash test ');
    process.env.PEBBLE_WORKBENCH_DATA_DIR = path.join(work, 'data');
    const dir = path.join(work, 'my app');
    fs.mkdirSync(path.join(dir, 'src', 'c'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'build', 'flint'), { recursive: true });
    const main = path.join(dir, 'src', 'c', 'main.c'), elfFile = path.join(dir, 'build', 'flint', 'pebble-app.elf');
    fs.writeFileSync(main, 'int main;');
    fs.writeFileSync(elfFile, elf(code(), NOTE));
    const pbw = path.join(dir, 'build', 'my app.pbw');
    fs.writeFileSync(pbw, 'bundle');
    recordBuild(dir, pbw, hashInputs(dir));
    const binary = Buffer.alloc(0x200);
    NOTE.copy(binary, 0x84);
    const build: InstalledBuild = { projectDir: dir, uuid: UUID, name: 'PW Crash', sha256: createHash('sha256').update('bundle').digest('hex'), binaries: new Map([['flint/pebble-app', binary]]) };
    const calls: number[][] = [];
    const places: Record<number, string> = { 0x1bc: 'write_value\n../src/c/main.c:16', 0x1d8: 'up_click\n../src/c/main.c:21 (discriminator 2)', 0xd8: 'select_click\n../src/c/main.c:27', 0x188: 'down_click\n../src/c/main.c:34' };
    const symbolize = async (_elf: string, addresses: number[]) => {
        calls.push(addresses);
        return addresses.map(a => `0x${a.toString(16).padStart(8, '0')}\n${places[a] ?? '??\n??:0'}\n`).join('');
    };
    const explain = (line: string, change: Partial<InstalledBuild> = {}, platform: 'flint' | 'emery' | undefined = 'flint') => explainCrash(parseCrash(line)!, { ...build, ...change }, platform, symbolize);
    return { dir, main, elfFile, build, calls, places, symbolize, explain };
}

test('a crash in the app names its line and the caller\'s', async () => {
    const { main, explain, calls } = scratch();
    const { text, report } = await explain(WRITE);
    assert.deepEqual(report, { message: 'PW Crash crashed in write_value (main.c:16)', file: main, line: 16 });
    assert.equal(text, ['[crash] PW Crash crashed in write_value (main.c:16)',
        `[crash]   PC 0x1bc  write_value  ${main}(16)`, `[crash]   LR 0x1dd  called from up_click  ${main}(21)`, ''].join('\n'));
    assert.deepEqual(calls, [[0x1bc, 0x1d8]]);
});

test('a crash outside the app names the app\'s call that led there, and never the address as a line', async () => {
    const { main, explain, calls } = scratch();
    assert.deepEqual((await explain(FIRMWARE)).report, { message: 'PW Crash crashed outside its own code, called from down_click (main.c:34)', file: main, line: 34 });
    assert.deepEqual((await explain(POINTER)).report, { message: 'PW Crash crashed outside its own code, called from select_click (main.c:27)', file: main, line: 27 });
    assert.deepEqual(calls, [[0x188], [0xd8]]);
    const none = await explain(FIRMWARE.replace('0x18d', '0x7412d'));
    assert.match(none.text, /^\[crash\] PW Crash crashed \(PC 0x922be, LR 0x7412d\)\. No source line: both addresses are outside the app/);
    assert.equal(none.report.file, undefined);
    assert.match((await explain(WRITE.replace('0x1bc', '???').replace('0x1dd', '???'))).text, /the firmware gave no address/);
    assert.equal(calls.length, 2);
});

test('LR counts only after a call instruction, and not inside the crashed function', async () => {
    const { explain, places } = scratch();
    const parsed = readElf(elf(code(), NOTE));
    assert.equal(callBefore(parsed, 0x1dd), 0x1d8);
    assert.equal(callBefore(parsed, 0xdb), 0xd8);
    for (const lr of [undefined, 0, 1, 0x1dc, 0x1df, 0xa9, 0xab, 0x48b, 0x7412d, 0xfffffff1]) { assert.equal(callBefore(parsed, lr), undefined, String(lr)); }
    assert.match((await explain(WRITE.replace('0x1dd', '0x1df'))).text, /LR 0x1df {2}not a return address in the app/);
    places[0x1d8] = 'write_value\n../src/c/main.c:15';
    assert.match((await explain(WRITE)).text, /LR 0x1dd {2}after a call in the same function, so the caller is not known/);
});

test('no line without the ELF of exactly the installed build', async () => {
    const { explain, elfFile, dir, calls, build, symbolize } = scratch();
    const why = async (...args: Parameters<typeof explain>) => { const r = await explain(...args); assert.equal(r.report.file, undefined); return r.report.message; };
    assert.match(await why(WRITE.replace(UUID, UUID.replace('c4', 'c5'))), /The app \{c5a5e001.*not the app that this window installed/);
    assert.match(await why(WRITE, {}, 'emery'), /no app build for emery/);
    assert.match(await why(WORKER), /no worker build for flint/);
    fs.writeFileSync(elfFile, elf(code(), Buffer.concat([NOTE.subarray(0, 16), createHash('sha1').update('two').digest()])));
    assert.match(await why(WRITE), /built again after this app was installed/);
    fs.writeFileSync(elfFile, elf(code()));
    assert.match(await why(WRITE), /no build ID/);
    fs.writeFileSync(elfFile, 'broken');
    assert.match(await why(WRITE), /cannot be read/);
    fs.rmSync(path.join(dir, 'build', 'flint'), { recursive: true });
    assert.match(await why(WRITE), /is gone/);
    assert.match((await explainCrash(parseCrash(WRITE)!, undefined, 'flint', symbolize)).report.message, /its build is not known/);
    // A physical watch: the platform is known only when there is one.
    assert.match((await explainCrash(parseCrash(WRITE)!, { ...build, binaries: new Map([...build.binaries, ['emery/pebble-app', Buffer.alloc(0)]]) }, undefined, symbolize)).report.message, /built for flint, emery, and the log does not say/);
    assert.equal(calls.length, 0);
});

test('a build that runs during the lookup makes its answer unusable', async () => {
    const { build, elfFile, symbolize } = scratch();
    const { report } = await explainCrash(parseCrash(WRITE)!, build, 'flint', async (file, addresses) => { fs.rmSync(elfFile); return symbolize(file, addresses); });
    assert.match(report.message, /is gone/);
});

test('missing line information, a failed lookup and files outside the project give no link', async () => {
    const { explain, places, build } = scratch();
    places[0x1bc] = 'write_value\n??:0';
    assert.deepEqual((await explain(WRITE)).report, { message: 'PW Crash crashed in write_value (no line information)' });
    places[0x1bc] = 'memcpy\n/home/pebble/sdk/memcpy.c:5';
    assert.deepEqual((await explain(WRITE)).report, { message: 'PW Crash crashed in memcpy (memcpy.c:5)' });
    places[0x1bc] = 'x\n../../../outside.c:5';
    assert.equal((await explain(WRITE)).report.file, undefined);
    assert.match((await explainCrash(parseCrash(WRITE)!, build, 'flint', async () => { throw new Error('no tool'); })).report.message, /addr2line failed: no tool/);
    assert.throws(() => parseAddr2line('0x00000001\nf\na.c:1\n', [2]));
    assert.throws(() => parseAddr2line('', [2]));
});

test('a source file edited after the build is pointed out', async () => {
    const { explain, main, elfFile } = scratch();
    fs.writeFileSync(main, '\nint main;');
    const { text, report } = await explain(WRITE);
    assert.equal(report.message, 'PW Crash crashed in write_value (main.c:16). main.c changed after this build, so the line may have moved.');
    assert.equal(report.line, 16);
    assert.match(text, /\[crash\] {3}main\.c changed after this build/);
    // Installed from another build than the recorded one: the time decides.
    // Explicit times: files written one after the other can get the same one.
    const built = fs.statSync(elfFile).mtimeMs;
    const editedAt = (ms: number) => fs.utimesSync(main, new Date(ms), new Date(ms));
    editedAt(built + 60_000);
    assert.match((await explain(WRITE, { sha256: 'x' })).report.message, /changed after/);
    editedAt(built - 60_000);
    assert.doesNotMatch((await explain(WRITE, { sha256: 'x' })).report.message, /changed after/);
});

test('the log goes on while a crash is explained, and a repeated crash is reported once', async () => {
    let out = '';
    const reports: CrashReport[] = [], asked: CrashLine[] = [];
    let release!: () => void;
    let gate = new Promise<void>(r => { release = r; });
    const watcher = new CrashWatcher(t => { out += t; }, r => reports.push(r), async c => { asked.push(c); await gate; return { text: `[crash] ${c.pc}\n`, report: { message: String(c.pc) } }; });
    const say = (text: string) => { out += text; watcher.push(text); };
    const settle = () => new Promise(r => setTimeout(r, 5));
    say(WRITE.slice(0, 30)); say(`${WRITE.slice(30)}\r\nnext\n`); say(`${WRITE}\nhalf a li`);
    await settle();
    assert.equal(out, `${WRITE}\r\nnext\n${WRITE}\nhalf a li`);
    release();
    await settle();
    assert.ok(out.endsWith('half a li'), 'not into an open line');
    say('ne\nmore\n');
    assert.ok(out.endsWith(`half a line\nmore\n[crash] ${0x1bc}\n`));
    assert.equal(asked.length, 1);
    // Later again: explained in the log, not reported.
    say(`${WRITE}\n`);
    await settle();
    assert.equal(asked.length, 2);
    assert.equal(reports.length, 1);
    say(`${FIRMWARE}\n`);
    await settle();
    assert.equal(reports.length, 2);
    // An app that prints fault lines of its own cannot flood the user or start processes without end.
    gate = Promise.resolve();
    for (let i = 0; i < 50; i++) { say(`${WRITE.replace('0x1bc', `0x${(i + 1).toString(16)}`)}\n`); }
    await settle();
    assert.equal(reports.length, MAX_CRASHES);
    // An open line does not hold the explanation back once the stream has ended.
    say(`${WRITE}\nopen`);
    await settle();
    assert.ok(out.endsWith('open'));
    watcher.end();
    assert.ok(out.endsWith(`open[crash] ${0x1bc}\n`));
});
