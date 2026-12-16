import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { ARCHIVE_LIMITS, ArchiveError, archiveFacts, chooseUser, detectFormat, hashFile, inspectArchive, loginUsers, parsePasswd, prepareTar, scanTar } from './runtime-archive.js';
import { MINI_ROOTFS_XZ, OS_RELEASE, PASSWD_PEBBLE, PASSWD_ROOT_ONLY, buildTar, elf, miniRootfs } from './runtime-test-support.js';

// Local archive handling without WSL: what a file is, what the user is shown, how it is unpacked, and what a root file system must contain.

const win = { skip: process.platform !== 'win32' };
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

function tmp(): { dir: string; file(name: string, data: Buffer | string): string; done(): void } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-archive-test-'));
    return { dir, file: (name, data) => { const f = path.join(dir, name); fs.writeFileSync(f, data); return f; }, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

async function code(p: Promise<unknown>): Promise<string> {
    try { await p; } catch (e) { assert.ok(e instanceof ArchiveError, `an ArchiveError, got ${(e as Error).message}`); return e.code; }
    return assert.fail('no error');
}

const TAR = miniRootfs();

test('format: found from the first bytes, not from the name; others are named in the refusal', () => {
    assert.equal(detectFormat(TAR.subarray(0, 512)), 'tar');
    assert.equal(detectFormat(zlib.gzipSync(TAR).subarray(0, 512)), 'tar.gz');
    assert.equal(detectFormat(MINI_ROOTFS_XZ.subarray(0, 512)), 'tar.xz');
    for (const [head, what] of [
        [Buffer.from([0x50, 0x4b, 0x03, 0x04, ...new Array(600).fill(1)]), 'ZIP'],
        [Buffer.from('BZh91AY&SY' + 'x'.repeat(600)), 'bzip2'],
        [Buffer.from([0x28, 0xb5, 0x2f, 0xfd, ...new Array(600).fill(1)]), 'zstd'],
        [Buffer.from('vhdxfile' + 'x'.repeat(600)), 'VHDX'],
    ] as [Buffer, string][]) {
        assert.throws(() => detectFormat(head), (e: ArchiveError) => e.code === 'unsupported-format' && e.message.includes(what), what);
    }
    assert.throws(() => detectFormat(Buffer.from('just some text')), (e: ArchiveError) => e.code === 'unsupported-format');
    // A tar-looking block with a wrong checksum is not a tar.
    const bad = Buffer.from(TAR.subarray(0, 512));
    bad[0] ^= 1;
    assert.throws(() => detectFormat(bad), (e: ArchiveError) => e.code === 'unsupported-format');
});

test('inspect: size, SHA-256 and format are shown; the origin is always "local, unverified"', win, async () => {
    const t = tmp();
    try {
        const f = t.file('pebble.tar', TAR);
        const r = await inspectArchive(f);
        assert.ok(r.ok, JSON.stringify(r.problem));
        assert.equal(r.sha256, sha(TAR));
        assert.equal(r.bytes, TAR.length);
        assert.equal(r.format, 'tar');
        assert.equal(r.origin, 'local-unverified');
        assert.equal(r.name, 'pebble.tar');
        const x = await inspectArchive(t.file('pebble.tar.xz', MINI_ROOTFS_XZ));
        assert.ok(x.ok);
        assert.equal(x.format, 'tar.xz');
        assert.equal(x.uncompressedBytes, TAR.length, 'the size of the unpacked tar comes from the xz index');
        assert.equal(x.sha256, sha(MINI_ROOTFS_XZ));
        // A name that lies: the content decides and the user is told.
        const lie = await inspectArchive(t.file('actually-a-tar.tar.gz', TAR));
        assert.ok(lie.ok);
        assert.equal(lie.format, 'tar');
        assert.ok(lie.notes.some(n => /content is what counts/.test(n)));
    } finally { t.done(); }
});

test('inspect: unreadable, empty, wrong and damaged files are refused with a reason, and never hashed as good', win, async () => {
    const t = tmp();
    try {
        const cases: [string, Promise<{ ok: boolean; problem?: { code: string; message: string } }>][] = [
            ['missing', inspectArchive(path.join(t.dir, 'nope.tar'))],
            ['relative', inspectArchive('pebble.tar')],
            ['folder', inspectArchive(t.dir)],
            ['empty', inspectArchive(t.file('empty.tar', ''))],
            ['text', inspectArchive(t.file('notes.tar', 'this is a text file renamed to .tar'.repeat(40)))],
            ['zip', inspectArchive(t.file('a.tar.gz', Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(600)])))],
            ['cut tar', inspectArchive(t.file('cut.tar', TAR.subarray(0, TAR.length - 100)))],
            ['cut xz', inspectArchive(t.file('cut.tar.xz', MINI_ROOTFS_XZ.subarray(0, MINI_ROOTFS_XZ.length - 10)))],
        ];
        const expected: Record<string, string> = { missing: 'unreadable', relative: 'unreadable', folder: 'not-a-file', empty: 'empty', text: 'unsupported-format', zip: 'unsupported-format', 'cut tar': 'truncated', 'cut xz': 'truncated' };
        for (const [name, p] of cases) {
            const r = await p;
            assert.equal(r.ok, false, name);
            assert.equal(r.problem?.code, expected[name], `${name}: ${r.problem?.message}`);
            assert.ok(r.problem!.message.length > 10, name);
        }
        const big = await inspectArchive(t.file('x.tar', TAR), { limits: { ...ARCHIVE_LIMITS, maxFileBytes: 100 } });
        assert.equal(big.problem?.code, 'too-large');
        const xl = await inspectArchive(t.file('x.tar.xz', MINI_ROOTFS_XZ), { limits: { ...ARCHIVE_LIMITS, maxTarBytes: 100 } });
        assert.equal(xl.problem?.code, 'too-large', 'a small .xz that unpacks to far too much is caught from its index');
    } finally { t.done(); }
});

test('archiveFacts: format and unpacked size, with the same refusals', win, async () => {
    const t = tmp();
    try {
        assert.deepEqual(await archiveFacts(t.file('a.tar', TAR)), { format: 'tar' });
        assert.deepEqual(await archiveFacts(t.file('b.tar.xz', MINI_ROOTFS_XZ)), { format: 'tar.xz', uncompressedBytes: TAR.length });
        assert.equal(await code(archiveFacts(t.file('c.tar', 'x'.repeat(2000)))), 'unsupported-format');
        assert.equal(await code(archiveFacts(path.join(t.dir, 'missing'))), 'unreadable');
    } finally { t.done(); }
});

test('prepare: .tar, .tar.gz and .tar.xz give the same tar; the original is read only and unchanged', win, async () => {
    const t = tmp();
    try {
        const inputs: [string, Buffer, 'tar' | 'tar.gz' | 'tar.xz'][] = [['a.tar', TAR, 'tar'], ['b.tar.gz', zlib.gzipSync(TAR), 'tar.gz'], ['c.tar.xz', MINI_ROOTFS_XZ, 'tar.xz']];
        for (const [name, data, format] of inputs) {
            const source = t.file(name, data);
            const before = { sha: await hashFile(source), mtime: fs.statSync(source).mtimeMs };
            const dest = path.join(t.dir, `${name}.out`);
            const seen: number[] = [];
            const r = await prepareTar(source, dest, { format, onProgress: n => seen.push(n) });
            assert.equal(r.sha256, sha(data), `${name}: the digest is of the original file`);
            assert.equal(r.sourceBytes, data.length);
            assert.equal(r.tarBytes, TAR.length);
            assert.ok(fs.readFileSync(dest).equals(TAR), `${name}: the unpacked tar`);
            assert.ok(seen.length > 0 && seen.at(-1) === data.length, 'progress reaches the end');
            assert.equal(await hashFile(source), before.sha, `${name}: the original is byte for byte the same`);
            assert.equal(fs.statSync(source).mtimeMs, before.mtime, `${name}: and was not touched`);
        }
    } finally { t.done(); }
});

test('prepare: corrupt and truncated archives fail with a clear code', win, async () => {
    const t = tmp();
    try {
        const gz = zlib.gzipSync(TAR);
        const flipped = Buffer.from(gz);
        flipped[Math.floor(gz.length / 2)] ^= 0xff;
        const xzFlip = Buffer.from(MINI_ROOTFS_XZ);
        xzFlip[Math.floor(xzFlip.length / 2)] ^= 0x55;
        const cases: [string, Buffer, 'tar.gz' | 'tar.xz', string[]][] = [
            ['gz cut', gz.subarray(0, gz.length - 40), 'tar.gz', ['truncated']],
            ['gz flipped', flipped, 'tar.gz', ['corrupt', 'truncated']],
            ['gz trailing', Buffer.concat([gz, Buffer.from('junk after the archive')]), 'tar.gz', ['corrupt']],
            ['xz cut', MINI_ROOTFS_XZ.subarray(0, MINI_ROOTFS_XZ.length - 20), 'tar.xz', ['truncated', 'corrupt']],
            ['xz flipped', xzFlip, 'tar.xz', ['corrupt']],
        ];
        for (const [name, data, format, codes] of cases) {
            const source = t.file(`${name}.bin`, data);
            const dest = path.join(t.dir, `${name}.out`);
            const got = await code(prepareTar(source, dest, { format }));
            assert.ok(codes.includes(got), `${name}: ${got}`);
            assert.equal(await hashFile(source), sha(data), `${name}: the original is unchanged`);
        }
    } finally { t.done(); }
});

test('prepare: a limit on the unpacked size stops it; an existing destination is never overwritten; a cancel stops it', win, async () => {
    const t = tmp();
    try {
        const source = t.file('a.tar.gz', zlib.gzipSync(Buffer.alloc(4 * 1024 * 1024, 7)));
        assert.equal(await code(prepareTar(source, path.join(t.dir, 'bomb.out'), { format: 'tar.gz', limits: { ...ARCHIVE_LIMITS, maxTarBytes: 1024 * 1024 } })), 'too-large');
        const existing = t.file('existing.out', 'keep me');
        await assert.rejects(prepareTar(t.file('b.tar', TAR), existing, { format: 'tar' }));
        assert.equal(fs.readFileSync(existing, 'utf8'), 'keep me');
        const controller = new AbortController();
        controller.abort();
        await assert.rejects(prepareTar(t.file('c.tar', TAR), path.join(t.dir, 'cancelled.out'), { format: 'tar', signal: controller.signal }), (e: Error) => e.name === 'AbortError');
        // Cancelled in the middle of unpacking: after the first progress report.
        const big = t.file('big.tar.gz', zlib.gzipSync(Buffer.alloc(64 * 1024 * 1024, 1)));
        const mid = new AbortController();
        await assert.rejects(prepareTar(big, path.join(t.dir, 'mid.out'), { format: 'tar.gz', signal: mid.signal, onProgress: () => mid.abort() }), (e: Error) => e.name === 'AbortError');
    } finally { t.done(); }
});

test('scan: a root file system reports its system, architecture and login users', win, async () => {
    const t = tmp();
    try {
        const scan = await scanTar(t.file('a.tar', TAR));
        assert.equal(scan.architecture, 'x86_64');
        assert.equal(scan.osRelease?.id, 'ubuntu');
        assert.equal(scan.osRelease?.versionId, '24.04');
        assert.deepEqual(loginUsers(scan.users).map(u => u.name), ['pebble']);
        assert.equal(scan.archiveMarker, undefined);
        assert.deepEqual(scan.warnings, []);
        // Long names (GNU "L" entries) are handled, and a missing os-release is a warning, not a refusal.
        const long = 'usr/share/' + 'd'.repeat(120) + '/file';
        const s2 = await scanTar(t.file('b.tar', miniRootfs({ osRelease: null, extra: [{ name: long, content: 'x' }] })));
        assert.ok(s2.warnings.some(w => /os-release/.test(w)));
    } finally { t.done(); }
});

test('scan: what is not a usable root file system is refused', win, async () => {
    const t = tmp();
    try {
        const refuse = async (name: string, data: Buffer, expected: string) => assert.equal(await code(scanTar(t.file(name, data))), expected, name);
        await refuse('no-passwd.tar', miniRootfs({ passwd: null }), 'not-rootfs');
        await refuse('no-programs.tar', miniRootfs({ withPrograms: false }), 'not-rootfs');
        await refuse('arm.tar', miniRootfs({ machine: 0xb7 }), 'wrong-architecture');
        await refuse('unix-dirs-only.tar', buildTar([{ name: 'docs/', type: '5' }, { name: 'docs/readme.txt', content: 'hello' }]), 'not-rootfs');
        await refuse('no-end.tar', miniRootfs({ end: false }), 'truncated');
        await refuse('escape.tar', miniRootfs({ extra: [{ name: '../outside.txt', content: 'x' }] }), 'unsafe-path');
        await refuse('absolute.tar', miniRootfs({ extra: [{ name: '/etc/shadow', content: 'x' }] }), 'unsafe-path');
        await refuse('drive.tar', miniRootfs({ extra: [{ name: 'C:/Windows/x', content: 'x' }] }), 'unsafe-path');
        await refuse('backslash.tar', miniRootfs({ extra: [{ name: 'usr\\..\\x', content: 'x' }] }), 'unsafe-path');
        const damaged = Buffer.from(miniRootfs());
        damaged[1024 + 3] ^= 0x7f;
        await refuse('damaged-header.tar', damaged, 'corrupt');
        const cut = miniRootfs();
        await refuse('cut-in-file.tar', cut.subarray(0, 512 * 9 + 10).subarray(0, 512 * 9), 'truncated');
        await refuse('odd-size.tar', cut.subarray(0, cut.length - 3), 'truncated');
        const limited = path.join(t.dir, 'limited.tar');
        fs.writeFileSync(limited, TAR);
        assert.equal(await code(scanTar(limited, { limits: { ...ARCHIVE_LIMITS, maxEntries: 3 } })), 'too-large');
    } finally { t.done(); }
});

test('scan: a marker inside the archive is reported as provenance, with a warning', win, async () => {
    const t = tmp();
    try {
        const marker = JSON.stringify({ owner: 'pebble-workbench', distro: 'Pebble-Dev', installId: '11111111-2222-3333-4444-555555555555' });
        const scan = await scanTar(t.file('a.tar', miniRootfs({ marker })));
        assert.equal(scan.archiveMarker?.installId, '11111111-2222-3333-4444-555555555555');
        assert.equal(scan.archiveMarker?.distro, 'Pebble-Dev');
        assert.ok(scan.warnings.some(w => /provenance|came from/.test(w)));
    } finally { t.done(); }
});

test('users: login accounts only; pebble first; never invented', () => {
    const users = parsePasswd(PASSWD_PEBBLE + 'sam:x:1001:1001:Sam:/home/sam:/bin/zsh\r\nbad line\nweird:x:abc:1:x:/home/w:/bin/sh\n');
    assert.deepEqual(loginUsers(users).map(u => u.name), ['pebble', 'sam']);
    assert.deepEqual(loginUsers(parsePasswd(PASSWD_ROOT_ONLY)), []);
    // System accounts, nologin shells, no home and names wsl.exe cannot take are not login users.
    assert.deepEqual(loginUsers(parsePasswd('svc:x:1005:1005::/var/svc:/usr/sbin/nologin\nnohome:x:1006:1006::/nonexistent:/bin/bash\nroot2:x:0:0::/root:/bin/bash\nhigh:x:70000:1::/home/high:/bin/bash\nBad Name:x:1007:1007::/home/b:/bin/bash\n')), []);
    const pick = chooseUser(users);
    assert.ok(pick.ok && pick.user.name === 'pebble' && pick.user.home === '/home/pebble');
    const two = parsePasswd('ann:x:1000:1000::/home/ann:/bin/bash\nbob:x:1001:1001::/home/bob:/bin/bash\n');
    assert.deepEqual(chooseUser(two), { ok: false, reason: 'several', candidates: loginUsers(two) });
    const bob = chooseUser(two, 'bob');
    assert.ok(bob.ok && bob.user.name === 'bob');
    assert.equal(chooseUser(two, 'root').ok, false);
    assert.equal((chooseUser(two, 'carol') as { reason: string }).reason, 'not-usable');
    assert.equal((chooseUser(parsePasswd(PASSWD_ROOT_ONLY)) as { reason: string }).reason, 'none');
});

test('test support: the embedded .tar.xz is the tar it says it is', () => {
    assert.ok(MINI_ROOTFS_XZ.length < TAR.length);
    assert.ok(elf().length === 128 && OS_RELEASE.includes('24.04'));
});
