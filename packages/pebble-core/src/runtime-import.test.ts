import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { CheckId, CheckRow, makeReport, makeRow } from './runtime-check.js';
import { CheckRequest } from './runtime-check.js';
import { loadRuntimeChoice } from './runtime-config.js';
import { loadValidation, readHostRecord } from './runtime-discovery.js';
import { scanTar } from './runtime-archive.js';
import { RuntimeSetup, SetupEvent, SetupHost, SetupSnapshot } from './runtime-setup.js';
import { journalPath, lockPath } from './runtime-setup-journal.js';
import { MINI_ROOTFS_XZ, PASSWD_ROOT_ONLY, miniRootfs } from './runtime-test-support.js';
import { tempFolder } from './temp-test-support.js';

// Runtime Setup's local archive import and existing-distribution modes against a simulated WSL. Real files in a
// temporary runtime root (including real archives); nothing reaches WSL.

const win = { skip: process.platform !== 'win32' };
const GiB = 1024 ** 3;
const NAME = 'Pebble-Dev';
const UBUNTU_PASSWD = 'root:x:0:0:root:/root:/bin/bash\nsam:x:1000:1000:Sam:/home/sam:/bin/bash\n';
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

interface FakeDistro { name: string; guid: string; basePath: string; version: number; state: 'Running' | 'Stopped'; defaultUid?: number; passwd: string; marker?: string }
type Hang = { at: 'import' | 'passwd' | 'marker'; mode: 'forever' | 'abort' | 'release' };

class FakeWsl {
    distros: FakeDistro[] = [{ name: 'Ubuntu', guid: '{11111111-2222-3333-4444-555555555555}', basePath: 'C:\\Users\\Name\\AppData\\Local\\Packages\\Ubuntu\\LocalState', version: 2, state: 'Stopped', defaultUid: 1000, passwd: UBUNTU_PASSWD }];
    calls: string[][] = [];
    hang?: Hang;
    importExit?: number;
    markerExit?: number;
    /** What wsl --import was given, read when it was called. */
    imported: { name: string; dir: string; tar: string; bytes: Buffer }[] = [];
    protected releaseHang?: () => void;

    release(): void { this.releaseHang?.(); }
    mutating(): string[][] { return this.calls.filter(c => ['--import', '--terminate', '--unregister', '--shutdown', '--set-default', '--set-version'].includes(c[0])); }
    /** Commands that ran inside a distribution. */
    execs(): string[][] { return this.calls.filter(c => c[0] === '--distribution'); }
    find(name: string) { return this.distros.find(d => d.name.toLowerCase() === name.toLowerCase()); }
    add(d: Partial<FakeDistro> & { name: string }): FakeDistro {
        const full: FakeDistro = { guid: `{${randomUUID()}}`, basePath: `C:\\Users\\Name\\wsl\\${d.name}`, version: 2, state: 'Stopped', passwd: UBUNTU_PASSWD, defaultUid: 1000, ...d };
        this.distros.push(full);
        return full;
    }

    table(): string {
        return ['  NAME            STATE           VERSION', ...this.distros.map((d, i) => `${i === 0 ? '*' : ' '} ${d.name}    ${d.state}    ${d.version}`)].join('\r\n') + '\r\n';
    }
    registry(): string {
        const head = ['', 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss', `    DefaultDistribution    REG_SZ    ${this.distros[0]?.guid ?? ''}`, ''];
        return head.concat(...this.distros.map(d => [`HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss\\${d.guid}`,
            `    BasePath    REG_SZ    ${d.basePath}`, `    DistributionName    REG_SZ    ${d.name}`, `    Version    REG_DWORD    0x${d.version}`,
            ...(d.defaultUid === undefined ? [] : [`    DefaultUid    REG_DWORD    0x${d.defaultUid.toString(16)}`]), ''])).join('\r\n');
    }

    protected async gate(at: Hang['at'], signal?: AbortSignal): Promise<boolean> {
        if (this.hang?.at !== at) { return false; }
        if (this.hang.mode === 'forever') { await new Promise(() => undefined); }
        if (this.hang.mode === 'release') { await new Promise<void>(resolve => { this.releaseHang = resolve; }); return false; }
        await new Promise<void>(resolve => { if (signal?.aborted) { resolve(); } signal?.addEventListener('abort', () => resolve(), { once: true }); });
        return true;
    }

    async run(args: string[], o: { signal?: AbortSignal } = {}) {
        this.calls.push(args);
        const ok = (stdout = '') => ({ exitCode: 0, stdout, stderr: '', timedOut: false });
        const fail = (stderr: string, exitCode = 1) => ({ exitCode, stdout: '', stderr, timedOut: false });
        const cancelled = { exitCode: null, stdout: '', stderr: '', timedOut: false, cancelled: true };
        switch (args[0]) {
            case '--version': return ok('WSL version: 2.6.1.0\r\nKernel version: 6.6.87.2-1');
            case '--list': return ok(this.table());
            case '--import': {
                const [, name, dir, tar] = args;
                await this.gate('import');
                if (this.importExit) { return fail('Error code: Wsl/Service/RegisterDistro/E_FAIL', this.importExit); }
                if (this.find(name)) { return fail('A distribution with the supplied name already exists.'); }
                const bytes = fs.readFileSync(tar);
                this.imported.push({ name, dir, tar, bytes });
                // What the archive carried: its accounts and its own (foreign) marker, as WSL would leave them.
                const scan = await scanTar(tar);
                const passwd = scan.users.map(u => `${u.name}:x:${u.uid}:${u.gid}::${u.home}:${u.shell}`).join('\n') + '\n';
                const marker = scan.archiveMarker ? JSON.stringify({ owner: 'pebble-workbench', distro: scan.archiveMarker.distro, installId: scan.archiveMarker.installId }) : undefined;
                this.distros.push({ name, guid: `{${randomUUID()}}`, basePath: dir, version: 2, state: 'Stopped', defaultUid: 0, passwd, marker });
                fs.writeFileSync(path.join(dir, 'ext4.vhdx'), 'disk');
                return ok('The operation completed successfully.');
            }
            case '--terminate': {
                const d = this.find(args[1]);
                if (!d) { return fail('There is no distribution with the supplied name.'); }
                d.state = 'Stopped';
                return ok();
            }
            case '--unregister': {
                const d = this.find(args[1]);
                if (!d) { return fail('There is no distribution with the supplied name.'); }
                this.distros = this.distros.filter(x => x !== d);
                fs.rmSync(path.join(d.basePath, 'ext4.vhdx'), { force: true });
                return ok('The operation completed successfully.');
            }
            case '--distribution': {
                const d = this.find(args[1]);
                if (!d) { return fail('There is no distribution with the supplied name.'); }
                const cmd = args.slice(args.indexOf('--exec') + 1);
                if (cmd[0] === '/usr/bin/cat' && cmd[1] === '/etc/passwd') {
                    if (await this.gate('passwd', o.signal)) { return cancelled; }
                    d.state = 'Running';
                    return ok(d.passwd);
                }
                if (cmd[0] === '/usr/bin/cat' && cmd[1]?.endsWith('owner.json')) { return d.marker ? ok(d.marker) : fail('/usr/bin/cat: /etc/pebble-workbench/owner.json: No such file or directory'); }
                if (cmd[0] === '/bin/sh' && cmd[1] === '-c') {
                    assert.ok(args.includes('root') && !cmd[2].includes('"'), 'the marker is written as root, with a script that has no double quote');
                    if (await this.gate('marker', o.signal)) { return cancelled; }
                    if (this.markerExit) { return fail('sh: 1: cannot create /etc/pebble-workbench/owner.json: Read-only file system', this.markerExit); }
                    const [, , , , name, installId, createdUtc] = cmd;
                    d.marker = JSON.stringify({ owner: 'pebble-workbench', distro: name, installId, createdUtc, origin: 'local-archive' });
                    return ok();
                }
                return fail('unknown command');
            }
        }
        return fail('unknown wsl option');
    }
}

type CheckMode = 'ready' | 'hang' | ((request: CheckRequest) => CheckRow[]);

function rows(over: Partial<Record<CheckId, 'missing' | 'broken'>> = {}): CheckRow[] {
    const ids: CheckId[] = ['wsl', 'distro', 'user', 'drives', 'system', 'node', 'libraries', 'build-tools', 'pebble-tool', 'sdk', 'toolchain', 'clangd', 'git', 'sample-build'];
    return ids.map(id => makeRow(id, over[id] ?? 'passed', over[id] ? `${id} is ${over[id]}` : `${id} ok`, undefined, undefined, id === 'pebble-tool' ? { version: '5.3.0' } : id === 'sdk' ? { version: '4.44' } : {}));
}

function reportOf(list: CheckRow[], functional: boolean) {
    const map = new Map<CheckId, CheckRow>(list.map(r => [r.id, r]));
    const r = makeReport(map, Date.now());
    return { ...r, functional, choice: undefined };
}

interface Rig {
    rs: RuntimeSetup; fake: FakeWsl; host: SetupHost; root: string; dir: string; events: SetupEvent[]; requests: CheckRequest[];
    configFile: string; validationFile: string; again(over?: Partial<SetupHost>): RuntimeSetup;
}

function rig(over: Partial<SetupHost> & { fake?: FakeWsl; check?: CheckMode } = {}): Rig {
    const dir = tempFolder('pw-import-test-');
    const root = path.join(dir, 'runtime');
    const resources = path.join(dir, 'resources');
    fs.mkdirSync(path.join(resources, 'runtime', 'scripts'), { recursive: true });
    fs.copyFileSync(path.resolve(__dirname, '..', '..', '..', 'runtime', 'runtime-manifest.json'), path.join(resources, 'runtime', 'runtime-manifest.json'));
    const { fake: givenFake, check, ...hostOver } = over;
    const fake = givenFake ?? new FakeWsl();
    const events: SetupEvent[] = [];
    const requests: CheckRequest[] = [];
    const configFile = path.join(dir, 'ide', 'runtime.json');
    const validationFile = path.join(dir, 'ide', 'runtime-validation.json');
    const host: SetupHost = {
        pid: 1, pidAlive: pid => pid === 1,
        nativeArchitecture: async () => 'AMD64', virtualization: async () => ({ hypervisor: true, platform: true }), wslInstalled: () => true,
        wsl: (args, o) => fake.run(args, o), registry: async () => fake.registry(),
        freeBytes: async () => 100 * GiB,
        transport: { get: async () => { throw new Error('the network is not used'); } }, sleep: async () => undefined,
        validate: async (request, signal, onRow) => {
            requests.push(request);
            if (check === 'hang') {
                await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
                return reportOf(rows(), false);
            }
            const list = typeof check === 'function' ? check(request) : rows();
            list.forEach(onRow);
            return reportOf(list, true);
        },
        ...hostOver,
    };
    const make = (h: SetupHost) => new RuntimeSetup({ host: h, root, resources, configFile, validationFile, minFreeBytes: 10 * GiB, onEvent: e => events.push(e) });
    return { rs: make(host), fake, host, root, dir, events, requests, configFile, validationFile, again: (o = {}) => make({ ...host, pid: 2, pidAlive: () => false, ...o }) };
}

async function until(rs: RuntimeSetup, check: (s: SetupSnapshot) => boolean, what: string): Promise<void> {
    for (let i = 0; i < 600; i++) {
        if (check(rs.snapshot())) { return; }
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail(`timed out waiting for ${what}: ${JSON.stringify(rs.snapshot().state)}`);
}

const stageState = (s: SetupSnapshot, id: string) => s.stages.find(x => x.id === id)!.state;

const TAR = miniRootfs();
const MARKER_FROM_ARCHIVE = JSON.stringify({ owner: 'pebble-workbench', distro: 'Somebody-Elses', installId: '99999999-8888-4777-8666-555555555555' });

/** An archive file in the rig's folder; returns what a user is shown (path and SHA-256). */
function archive(r: Rig, name: string, data: Buffer): { file: string; sha: string; data: Buffer } {
    const file = path.join(r.dir, name);
    fs.writeFileSync(file, data);
    return { file, sha: sha(data), data };
}

const request = (a: { file: string; sha: string }, over: Record<string, unknown> = {}) => ({ archivePath: a.file, expectedSha256: a.sha, trust: true, ...over });

function assertImportedNothing(r: Rig, name = NAME): void {
    assert.equal(r.fake.find(name), undefined, 'no new distribution');
    assert.ok(r.fake.find('Ubuntu'), 'the other distribution is untouched');
    assert.deepEqual(r.fake.mutating().filter(c => c[0] !== '--import' && c[0] !== '--terminate' && c[0] !== '--unregister'), [], 'no other change');
    assert.ok(r.fake.mutating().every(c => c[1] === name), 'only the new name was ever the subject of a command');
    assert.equal(fs.existsSync(journalPath(r.root)), false, 'no active journal');
    assert.equal(fs.existsSync(lockPath(r.root)), false, 'the lock was released');
    const wsl = path.join(r.root, 'wsl');
    assert.deepEqual(fs.existsSync(wsl) ? fs.readdirSync(wsl) : [], [], 'no install folder');
    const setup = path.join(r.root, 'setup');
    assert.deepEqual((fs.existsSync(setup) ? fs.readdirSync(setup) : []).filter(e => e.startsWith('tx-')), [], 'no temporary folder');
    assert.equal(fs.existsSync(r.configFile), false, 'no runtime was selected');
    assert.equal(fs.existsSync(path.join(r.root, 'state', `${name}.json`)), false, 'no host record');
}

// ---- Import: the good paths ----

for (const [label, make, expectBytes] of [
    ['.tar', () => TAR, TAR.length],
    ['.tar.gz', () => zlib.gzipSync(TAR), TAR.length],
    ['.tar.xz', () => MINI_ROOTFS_XZ, TAR.length],
] as [string, () => Buffer, number][]) {
    test(`import ${label}: shown, trusted, imported under a new identity, validated and committed; the original is untouched`, win, async () => {
        const r = rig();
        const a = archive(r, `pebble${label}`, make());
        const before = { sha: sha(fs.readFileSync(a.file)), mtime: fs.statSync(a.file).mtimeMs };
        const start = await r.rs.startImport(request(a));
        assert.ok(start.ok && start.transactionId, JSON.stringify(start.failure));
        const end = await r.rs.whenDone();
        assert.equal(end.state, 'ready', JSON.stringify(end.failure));
        assert.equal(end.mode, 'import');
        assert.deepEqual(end.stages.map(s => s.id), ['preflight', 'archive', 'inspect', 'import', 'marker', 'validate', 'commit']);
        assert.deepEqual(end.stages.map(s => s.state), Array(7).fill('succeeded'));
        // What the user was shown and what was learned from the archive.
        assert.equal(end.archive?.sha256, a.sha);
        assert.equal(end.archive?.origin, 'local-unverified');
        assert.equal(end.archive?.bytes, a.data.length);
        assert.equal(end.archive?.tarBytes, expectBytes);
        assert.equal(end.archive?.architecture, 'x86_64');
        assert.equal(end.archive?.user, 'pebble');
        assert.match(end.archive?.os ?? '', /Ubuntu 24\.04/);
        // WSL was given the prepared tar from this setup's own folder, never the original.
        assert.equal(r.fake.imported.length, 1);
        assert.notEqual(r.fake.imported[0].tar, a.file);
        assert.ok(r.fake.imported[0].tar.startsWith(path.join(r.root, 'setup')));
        assert.ok(r.fake.imported[0].bytes.equals(TAR));
        // Committed as the managed runtime (same name and user as a Pebble-Dev), with a host record that discovery accepts with the marker.
        assert.deepEqual(loadRuntimeChoice(r.configFile).choice, { mode: 'managed' });
        assert.ok(loadValidation(`pebble@${NAME}`, r.validationFile)?.ready);
        const record = readHostRecord(NAME, { readText: f => fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : undefined, env: { PEBBLE_WORKBENCH_RUNTIME_ROOT: r.root } }).record!;
        const marker = JSON.parse(r.fake.find(NAME)!.marker!);
        assert.equal(record.installId, marker.installId, 'the record and the marker agree on one identity');
        assert.equal(marker.origin, 'local-archive');
        assert.equal(record.baseUrl, a.file);
        assert.equal(JSON.parse(fs.readFileSync(path.join(r.root, 'state', `${NAME}.json`), 'utf8')).baseSha256, a.sha);
        assert.ok(fs.existsSync(path.join(r.root, 'state', `${NAME}.json`)));
        // The original is byte for byte what it was; the temporary tar is gone.
        assert.equal(sha(fs.readFileSync(a.file)), before.sha);
        assert.equal(fs.statSync(a.file).mtimeMs, before.mtime);
        assert.deepEqual(fs.readdirSync(path.join(r.root, 'setup')).filter(e => e.startsWith('tx-')), []);
        // Ready only through validation: the shared validator ran for the managed runtime.
        assert.deepEqual(r.requests, [{ mode: 'managed' }]);
        assert.ok(r.events.every((e, i) => i === 0 || e.seq > r.events[i - 1].seq));
        assert.ok(r.events.some(e => e.kind === 'stage' && e.stage.id === 'archive' && e.stage.bytes === a.data.length));
    });
}

test('import: another name and user is committed as a custom runtime, and validated as that', win, async () => {
    const r = rig();
    const a = archive(r, 'sam.tar', miniRootfs({ passwd: UBUNTU_PASSWD }));
    assert.ok((await r.rs.startImport(request(a, { distroName: 'Pebble-RT03-Test' }))).ok);
    const end = await r.rs.whenDone();
    assert.equal(end.state, 'ready', JSON.stringify(end.failure));
    assert.deepEqual(loadRuntimeChoice(r.configFile).choice, { mode: 'custom', distribution: 'Pebble-RT03-Test', user: 'sam', home: '/home/sam' });
    assert.deepEqual(r.requests, [{ mode: 'custom', distribution: 'Pebble-RT03-Test', user: 'sam' }]);
    assert.ok(loadValidation('sam@Pebble-RT03-Test', r.validationFile)?.ready);
});

test('import: a marker inside the archive is provenance only; the new identity replaces it and is recorded', win, async () => {
    const r = rig();
    const a = archive(r, 'marked.tar', miniRootfs({ marker: MARKER_FROM_ARCHIVE }));
    assert.ok((await r.rs.startImport(request(a))).ok);
    const end = await r.rs.whenDone();
    assert.equal(end.state, 'ready', JSON.stringify(end.failure));
    assert.equal(end.archive?.markerInArchive, true);
    assert.ok(end.archive?.warnings.some(w => /another installation/.test(w)));
    const now = JSON.parse(r.fake.find(NAME)!.marker!);
    assert.notEqual(now.installId, '99999999-8888-4777-8666-555555555555');
    const record = JSON.parse(fs.readFileSync(path.join(r.root, 'state', `${NAME}.json`), 'utf8'));
    assert.equal(record.installId, now.installId);
    assert.equal(record.archive.markerInArchive.installId, '99999999-8888-4777-8666-555555555555');
    assert.equal(record.origin, 'local-archive');
});

test('import: several accounts need a choice; the chosen one is used', win, async () => {
    const r = rig();
    const two = 'root:x:0:0:root:/root:/bin/bash\nann:x:1000:1000::/home/ann:/bin/bash\nbob:x:1001:1001::/home/bob:/bin/bash\n';
    const a = archive(r, 'two.tar', miniRootfs({ passwd: two }));
    const first = await r.rs.startImport(request(a));
    const failure = (await r.rs.whenDone()).failure;
    assert.ok(first.ok);
    assert.equal(failure?.code, 'user-choice');
    assert.deepEqual(failure?.choices, { kind: 'user', users: [{ name: 'ann', home: '/home/ann' }, { name: 'bob', home: '/home/bob' }] });
    assert.deepEqual(failure?.fallbacks, [], 'a choice to make is not a failure to route around');
    assertImportedNothing(r);
    assert.ok((await r.rs.startImport(request(a, { user: 'bob' }))).ok);
    const end = await r.rs.whenDone();
    assert.equal(end.state, 'ready', JSON.stringify(end.failure));
    assert.deepEqual(loadRuntimeChoice(r.configFile).choice, { mode: 'custom', distribution: NAME, user: 'bob', home: '/home/bob' });
});

// ---- Import: refusals before anything runs ----

test('import: without the explicit trust, nothing is read, journaled or run', win, async () => {
    const r = rig();
    const a = archive(r, 'a.tar', TAR);
    for (const trust of [false, undefined, 'true', 1]) {
        const res = await r.rs.startImport({ ...request(a), trust } as never);
        assert.equal(res.ok, false);
        assert.equal(res.failure?.code, 'trust-required');
        assert.deepEqual(res.failure?.fallbacks, []);
    }
    assert.deepEqual(r.fake.calls, [], 'WSL was not even asked');
    assert.equal(fs.existsSync(r.root), false, 'no runtime folder was created');
    assert.equal(r.rs.snapshot().state, 'idle');
});

test('import: malformed requests are refused', win, async () => {
    const r = rig();
    const a = archive(r, 'a.tar', TAR);
    const bad: [string, Record<string, unknown>][] = [
        ['relative path', { archivePath: 'a.tar' }], ['path with a newline', { archivePath: `${a.file}\nC:\\x` }], ['no sha', { expectedSha256: undefined }],
        ['short sha', { expectedSha256: 'abcd' }], ['name with a space', { distroName: 'Pebble Dev' }], ['name with a quote', { distroName: 'a"b' }],
        ['root user', { user: 'root' }], ['user with a slash', { user: 'a/b' }],
    ];
    for (const [what, over] of bad) {
        const res = await r.rs.startImport({ ...request(a), ...over } as never);
        assert.equal(res.failure?.code, 'invalid-request', what);
    }
    assert.deepEqual(r.fake.calls, []);
});

test('import: a name that is registered is never replaced', win, async () => {
    const fake = new FakeWsl();
    const existing = fake.add({ name: NAME, defaultUid: 1000, marker: JSON.stringify({ owner: 'pebble-workbench', distro: NAME, installId: randomUUID() }) });
    const r = rig({ fake });
    const a = archive(r, 'a.tar', TAR);
    assert.ok((await r.rs.startImport(request(a))).ok);
    const end = await r.rs.whenDone();
    assert.equal(end.state, 'failed');
    assert.equal(end.failure?.code, 'name-collision');
    assert.deepEqual(end.failure?.fallbacks, ['fresh', 'existing-distro']);
    assert.equal(end.failure?.cleanupNeeded, false);
    assert.deepEqual(r.fake.mutating(), [], 'nothing was imported, stopped or removed');
    assert.equal(r.fake.find(NAME), existing);
    assert.equal(fs.existsSync(r.configFile), false);
    assert.equal(fs.existsSync(journalPath(r.root)), false);
});

// ---- Import: the archive is wrong ----

const XZ_FLIPPED = (() => { const b = Buffer.from(MINI_ROOTFS_XZ); b[Math.floor(b.length / 2)] ^= 0x55; return b; })();

for (const [what, data, code, hint] of [
    ['a gzip archive that is cut off', (() => { const g = zlib.gzipSync(TAR); return g.subarray(0, g.length - 40); })(), 'archive-corrupt', /cut off|ends early/i],
    ['an xz archive with a changed byte', XZ_FLIPPED, 'archive-corrupt', /./],
    ['an xz archive that is cut off', MINI_ROOTFS_XZ.subarray(0, MINI_ROOTFS_XZ.length - 20), 'archive-corrupt', /./],
    ['a tar that is cut off', TAR.subarray(0, TAR.length - 700), 'archive-corrupt', /cut off|multiple of 512|ends/i],
    ['a ZIP file', Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(900)]), 'archive-unsupported', /ZIP/],
    ['a text file', Buffer.from('not an archive. '.repeat(100)), 'archive-unsupported', /not a \.tar/],
    ['a tar that is not a root file system', miniRootfs({ passwd: null }), 'not-rootfs', /\/etc\/passwd/],
    ['an ARM64 root file system', miniRootfs({ machine: 0xb7 }), 'wrong-architecture', /aarch64/],
    ['a tar with a path that escapes', miniRootfs({ extra: [{ name: '../x', content: 'x' }] }), 'archive-unsafe', /not inside/],
    ['a root file system with no login user', miniRootfs({ passwd: PASSWD_ROOT_ONLY }), 'no-user', /does not create accounts/],
] as [string, Buffer, string, RegExp][]) {
    test(`import: ${what} is refused with a clear reason and leaves nothing behind`, win, async () => {
        const r = rig();
        const a = archive(r, 'bad.bin', data);
        assert.ok((await r.rs.startImport(request(a))).ok);
        const end = await r.rs.whenDone();
        assert.equal(end.state, 'failed', JSON.stringify(end.stages.map(s => s.state)));
        assert.equal(end.failure?.code, code, end.failure?.message);
        assert.match(end.failure!.message, hint);
        assert.deepEqual(end.failure?.fallbacks, ['fresh', 'existing-distro']);
        assert.equal(end.failure?.cleanupNeeded, false);
        assert.deepEqual(r.fake.mutating(), [], 'WSL was never asked to import');
        assertImportedNothing(r);
        assert.equal(sha(fs.readFileSync(a.file)), a.sha, 'the archive is unchanged');
    });
}

test('import: a file that changed after it was shown is refused (the digest must match the one approved)', win, async () => {
    const r = rig();
    const a = archive(r, 'a.tar', TAR);
    const other = miniRootfs({ osRelease: 'ID=debian\nVERSION_ID="12"\n' });
    fs.writeFileSync(a.file, other);
    assert.ok((await r.rs.startImport(request(a))).ok);
    const end = await r.rs.whenDone();
    assert.equal(end.failure?.code, 'archive-changed');
    assert.ok(end.failure?.message.includes(sha(other)) && end.failure.message.includes(a.sha));
    assertImportedNothing(r);
    assert.ok(fs.readFileSync(a.file).equals(other), 'and the file is as the user left it');
});

test('import: a missing, empty or moved file fails with the reason', win, async () => {
    const r = rig();
    const missing = { file: path.join(r.dir, 'gone.tar'), sha: sha('x') };
    assert.ok((await r.rs.startImport(request(missing))).ok);
    assert.equal((await r.rs.whenDone()).failure?.code, 'archive-unreadable');
    const empty = archive(r, 'empty.tar', Buffer.alloc(0));
    assert.ok((await r.rs.startImport(request(empty))).ok);
    assert.equal((await r.rs.whenDone()).failure?.code, 'archive-unreadable');
    assertImportedNothing(r);
});

test('import: not enough disk space is said before the archive is unpacked', win, async () => {
    const r = rig({ freeBytes: async () => 1024 });
    const a = archive(r, 'a.tar', TAR);
    assert.ok((await r.rs.startImport(request(a))).ok);
    const end = await r.rs.whenDone();
    assert.equal(end.failure?.code, 'low-disk');
    assertImportedNothing(r);
});

// ---- Import: failures after the distribution exists ----

test('import: a failed validation leaves the new distribution for a verified cleanup, and the archive is untouched', win, async () => {
    const r = rig({ check: () => rows({ sdk: 'missing' }) });
    const a = archive(r, 'a.tar', MINI_ROOTFS_XZ);
    assert.ok((await r.rs.startImport(request(a))).ok);
    const end = await r.rs.whenDone();
    assert.equal(end.state, 'failed');
    assert.equal(end.failure?.code, 'validation-failed');
    assert.equal(end.failure?.cleanupNeeded, true);
    assert.deepEqual(end.failure?.fallbacks, ['fresh', 'existing-distro']);
    assert.ok(r.fake.find(NAME), 'still there until the user cleans up');
    assert.equal(fs.existsSync(r.configFile), false, 'never selected');
    const next = r.again();
    assert.deepEqual(next.inspect().interrupted?.offers, ['clean-up'], 'an import is never restarted from where it stopped');
    assert.ok((await next.recover('clean-up')).ok, JSON.stringify(next.snapshot().cleanup));
    assertImportedNothing(r);
    assert.equal(sha(fs.readFileSync(a.file)), a.sha);
});

test('import: if the identity cannot be written, it fails and cleans up what it created', win, async () => {
    const fake = new FakeWsl();
    fake.markerExit = 1;
    const r = rig({ fake });
    const a = archive(r, 'a.tar', miniRootfs({ marker: MARKER_FROM_ARCHIVE }));
    assert.ok((await r.rs.startImport(request(a))).ok);
    const end = await r.rs.whenDone();
    assert.equal(end.failure?.code, 'marker-failed');
    assert.equal(end.failure?.cleanupNeeded, true);
    // The archive's own marker is foreign, yet this setup created the distribution (path, sentinel, registry id): it may remove it.
    assert.ok((await r.again().recover('clean-up')).ok);
    assertImportedNothing(r);
});

// ---- Import: cancellation ----

test('import: cancelling while the archive is being unpacked removes the temporary files and creates nothing', win, async () => {
    const r = rig();
    const a = archive(r, 'big.tar.gz', zlib.gzipSync(Buffer.concat([TAR.subarray(0, TAR.length - 1024), Buffer.alloc(48 * 1024 * 1024), Buffer.alloc(1024)])));
    const { transactionId } = await r.rs.startImport(request(a));
    await until(r.rs, s => stageState(s, 'archive') === 'running', 'the archive stage');
    assert.ok(r.rs.cancel(transactionId!).ok);
    const end = await r.rs.whenDone();
    assert.equal(end.state, 'cancelled', JSON.stringify(end.failure ?? end.cleanup));
    assert.equal(stageState(end, 'archive'), 'cancelled');
    assertImportedNothing(r);
    assert.equal(sha(fs.readFileSync(a.file)), a.sha, 'the original is untouched');
});

test('import: cancelling during wsl --import waits for it, then unregisters only the new distribution, with a foreign marker present', win, async () => {
    const fake = new FakeWsl();
    fake.hang = { at: 'import', mode: 'release' };
    const r = rig({ fake });
    const a = archive(r, 'marked.tar', miniRootfs({ marker: MARKER_FROM_ARCHIVE }));
    const { transactionId } = await r.rs.startImport(request(a));
    await until(r.rs, s => stageState(s, 'import') === 'running' && fake.calls.some(c => c[0] === '--import'), 'the import');
    assert.ok(r.rs.cancel(transactionId!).ok);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(r.rs.snapshot().state, 'cancelling');
    fake.release();
    const end = await r.rs.whenDone();
    assert.equal(end.state, 'cancelled', JSON.stringify(end.cleanup));
    assert.ok(end.cleanup?.ok);
    assert.deepEqual(fake.mutating().filter(c => c[0] === '--unregister'), [['--unregister', NAME]]);
    assert.ok(fake.mutating().every(c => c[1] === NAME));
    assertImportedNothing(r);
});

test('import: after a crash before the new identity was written, cleanup proves the distribution is this setup\'s before removing it', win, async () => {
    const fake = new FakeWsl();
    fake.hang = { at: 'marker', mode: 'forever' };
    const r = rig({ fake });
    const a = archive(r, 'marked.tar', miniRootfs({ marker: MARKER_FROM_ARCHIVE }));
    const { transactionId } = await r.rs.startImport(request(a));
    // The process "dies" here, with the archive's foreign marker still in the distribution: the first instance never continues.
    await until(r.rs, () => fake.calls.some(c => c[0] === '--distribution' && c.includes('/bin/sh')), 'the marker step');
    assert.equal(JSON.parse(fake.find(NAME)!.marker!).installId, '99999999-8888-4777-8666-555555555555');
    const next = r.again();
    assert.equal(next.inspect().state, 'interrupted');
    assert.deepEqual(next.inspect().interrupted?.offers, ['clean-up']);
    // A different distribution with the same name appearing now (not ours: another folder) is not removed.
    const ours = fake.find(NAME)!;
    const savedPath = ours.basePath;
    ours.basePath = 'C:\\Users\\Name\\elsewhere';
    const refused = await next.recover('clean-up', transactionId);
    assert.equal(refused.ok, false);
    assert.deepEqual(fake.mutating().filter(c => c[0] === '--unregister'), [], 'a registration that is not at this setup\'s folder is not removed');
    ours.basePath = savedPath;
    assert.ok((await r.again().recover('clean-up', transactionId)).ok);
    assertImportedNothing(r);
});

// ---- Existing distribution ----

function existingRig(over: { check?: CheckMode; fake?: FakeWsl } = {}) {
    const fake = over.fake ?? new FakeWsl();
    return rig({ fake, check: over.check });
}

function assertReadOnly(r: Rig): void {
    assert.deepEqual(r.fake.mutating(), [], 'nothing was imported, stopped, removed or changed in WSL');
    const writes = r.fake.execs().filter(c => !(c.includes('/usr/bin/cat') && c.includes('/etc/passwd')));
    assert.deepEqual(writes, [], 'the only command run inside it was reading the account list');
    assert.equal(fs.existsSync(journalPath(r.root)), false);
    assert.equal(fs.existsSync(lockPath(r.root)), false);
}

test('existing: the list shows every distribution with whether it can be used, and why not', win, async () => {
    const fake = new FakeWsl();
    fake.add({ name: 'Old-Ubuntu', version: 1 });
    fake.add({ name: 'docker-desktop' });
    fake.add({ name: 'My Distro' });
    fake.add({ name: NAME, state: 'Running' });
    const r = existingRig({ fake });
    const list = await r.rs.listExisting();
    assert.equal(list.error, undefined);
    const by = (n: string) => list.distributions.find(d => d.name === n)!;
    assert.equal(by('Ubuntu').selectable, true);
    assert.equal(by('Ubuntu').isDefault, true);
    assert.equal(by('Ubuntu').running, false);
    assert.equal(by('Old-Ubuntu').selectable, false);
    assert.match(by('Old-Ubuntu').reason!, /WSL 1/);
    assert.equal(by('docker-desktop').selectable, false);
    assert.match(by('docker-desktop').reason!, /another program/);
    assert.equal(by(NAME).selectable, true);
    assert.equal(by(NAME).running, true);
    assert.match(by(NAME).reason!, /manages/);
    assert.equal(by('Ubuntu').defaultUserIsRoot, false);
    assert.deepEqual(fake.execs(), [], 'listing starts nothing');
    assert.deepEqual(fake.mutating(), []);
});

test('existing: a distribution that passes is used as it is, and nothing in it is changed', win, async () => {
    const fake = new FakeWsl();
    fake.add({ name: 'Work-Ubuntu', state: 'Running' });
    const r = existingRig({ fake });
    const start = await r.rs.startExisting({ distroName: 'Work-Ubuntu', allowStart: false });
    assert.ok(start.ok, JSON.stringify(start));
    const end = await r.rs.whenDone();
    assert.equal(end.state, 'ready', JSON.stringify(end.failure));
    assert.equal(end.mode, 'existing');
    assert.deepEqual(end.stages.map(s => s.id), ['preflight', 'inspect', 'validate', 'commit']);
    assert.deepEqual(end.existing?.user, 'sam');
    assert.deepEqual(end.existing?.missing, []);
    assert.deepEqual(loadRuntimeChoice(r.configFile).choice, { mode: 'custom', distribution: 'Work-Ubuntu', user: 'sam', home: '/home/sam' });
    assert.ok(loadValidation('sam@Work-Ubuntu', r.validationFile)?.ready);
    assert.deepEqual(r.requests, [{ mode: 'custom', distribution: 'Work-Ubuntu', user: 'sam' }]);
    assert.equal(fs.existsSync(path.join(r.root, 'state', 'Work-Ubuntu.json')), false, 'no ownership record is written for a distribution that is not ours');
    assertReadOnly(r);
});

test('existing: a stopped distribution is only started after the user said so', win, async () => {
    const r = existingRig();
    const asked = await r.rs.startExisting({ distroName: 'Ubuntu', allowStart: false });
    assert.equal(asked.ok, false);
    assert.equal(asked.needs?.kind, 'start-consent');
    assert.equal(asked.needs?.distroName, 'Ubuntu');
    assert.match(asked.needs!.message, /not running/);
    assert.deepEqual(r.fake.execs(), [], 'nothing was run in it before the answer');
    assert.equal(r.rs.snapshot().state, 'idle');
    assert.equal(fs.existsSync(r.root), false, 'not even a lock or a journal');
    const go = await r.rs.startExisting({ distroName: 'Ubuntu', allowStart: true });
    assert.ok(go.ok);
    assert.equal((await r.rs.whenDone()).state, 'ready');
    assertReadOnly(r);
});

test('existing: a default user of root is not used; a non-root account is', win, async () => {
    const fake = new FakeWsl();
    fake.add({ name: 'Rooty', defaultUid: 0, state: 'Running', passwd: 'root:x:0:0:root:/root:/bin/bash\nana:x:1000:1000::/home/ana:/bin/bash\n' });
    const r = existingRig({ fake });
    assert.ok((await r.rs.startExisting({ distroName: 'Rooty', allowStart: true })).ok);
    const end = await r.rs.whenDone();
    assert.equal(end.state, 'ready', JSON.stringify(end.failure));
    assert.equal(end.existing?.defaultUserIsRoot, true);
    assert.equal(end.existing?.user, 'ana');
    assert.deepEqual(r.requests, [{ mode: 'custom', distribution: 'Rooty', user: 'ana' }]);
    assert.ok(end.log.some(l => /default user of Rooty is root/.test(l)));
    assertReadOnly(r);
});

test('existing: no non-root user fails clearly, and no account is created', win, async () => {
    const fake = new FakeWsl();
    fake.add({ name: 'Rooty', defaultUid: 0, state: 'Running', passwd: PASSWD_ROOT_ONLY });
    const r = existingRig({ fake });
    assert.ok((await r.rs.startExisting({ distroName: 'Rooty', allowStart: true })).ok);
    const end = await r.rs.whenDone();
    assert.equal(end.state, 'failed');
    assert.equal(end.failure?.code, 'no-user');
    assert.match(end.failure!.message, /does not create accounts/);
    assert.match(end.failure!.message, /adduser/);
    assert.equal(end.failure?.cleanupNeeded, false);
    assert.deepEqual(end.failure?.fallbacks, ['fresh', 'local-archive']);
    assert.deepEqual(r.requests, [], 'the validator never ran');
    assert.equal(fs.existsSync(r.configFile), false);
    assertReadOnly(r);
});

test('existing: several accounts need a choice', win, async () => {
    const fake = new FakeWsl();
    fake.add({ name: 'Two', state: 'Running', defaultUid: 0, passwd: 'root:x:0:0:root:/root:/bin/bash\nann:x:1000:1000::/home/ann:/bin/bash\nbob:x:1001:1001::/home/bob:/bin/bash\n' });
    const r = existingRig({ fake });
    assert.ok((await r.rs.startExisting({ distroName: 'Two', allowStart: true })).ok);
    const end = await r.rs.whenDone();
    assert.equal(end.failure?.code, 'user-choice');
    assert.equal(end.failure?.choices?.users.length, 2);
    assert.ok((await r.rs.startExisting({ distroName: 'Two', allowStart: true, user: 'bob' })).ok);
    assert.equal((await r.rs.whenDone()).state, 'ready');
    assert.deepEqual(loadRuntimeChoice(r.configFile).choice, { mode: 'custom', distribution: 'Two', user: 'bob', home: '/home/bob' });
    assertReadOnly(r);
});

test('existing: WSL 1, other programs\' distributions, unusable names and unknown names are refused with the reason', win, async () => {
    const fake = new FakeWsl();
    fake.add({ name: 'Old', version: 1 });
    fake.add({ name: 'docker-desktop', state: 'Running' });
    fake.add({ name: 'My Distro' });
    const r = existingRig({ fake });
    const reason = async (name: string) => { const res = await r.rs.startExisting({ distroName: name, allowStart: true }); assert.equal(res.ok, false); return res.failure!; };
    assert.match((await reason('Old')).message, /WSL 1/);
    assert.equal((await reason('Old')).code, 'distro-unavailable');
    assert.match((await reason('docker-desktop')).message, /another program/);
    assert.match((await reason('Missing')).message, /not registered/);
    assert.equal((await reason('My Distro')).code, 'invalid-request');
    assert.equal((await reason('a"b')).code, 'invalid-request');
    assert.equal((await r.rs.startExisting({ distroName: 'Ubuntu', allowStart: true, user: 'root' })).failure?.code, 'invalid-request');
    assert.deepEqual(fake.execs(), []);
    assert.deepEqual(fake.mutating(), []);
});

test('existing: missing tools come back as a structured result with the manual steps, and Rescan after fixing them works', win, async () => {
    let fixed = false;
    const fake = new FakeWsl();
    fake.add({ name: 'Bare', state: 'Running' });
    const r = existingRig({ fake, check: () => fixed ? rows() : rows({ 'pebble-tool': 'missing', sdk: 'missing', node: 'missing', 'build-tools': 'missing' }) });
    assert.ok((await r.rs.startExisting({ distroName: 'Bare', allowStart: true })).ok);
    const end = await r.rs.whenDone();
    assert.equal(end.state, 'failed');
    assert.equal(end.failure?.code, 'validation-failed');
    assert.equal(end.failure?.rescan, true);
    assert.equal(end.failure?.cleanupNeeded, false);
    assert.deepEqual(end.failure?.fallbacks, ['fresh', 'local-archive']);
    assert.match(end.failure!.message, /Nothing in it was changed/);
    assert.deepEqual(end.existing?.missing.map(m => m.id).sort(), ['build-tools', 'node', 'pebble-tool', 'sdk']);
    assert.ok(end.existing?.missing.every(m => m.status === 'missing'));
    assert.ok(end.existing?.missing.filter(m => ['pebble-tool', 'sdk'].includes(m.id)).every(m => m.required));
    const steps = end.existing!.manual!.steps;
    const commands = steps.flatMap(s => s.commands).join('\n');
    assert.match(commands, /apt-get install .*nodejs/);
    assert.match(commands, /build-essential/);
    // The manifest asks for the latest pebble-tool and SDK, so the manual steps do too.
    assert.match(commands, /uv tool install --python \/usr\/bin\/python3\.12 pebble-tool\n/);
    assert.doesNotMatch(commands, /pebble-tool==/);
    assert.match(commands, /pebble sdk install latest/);
    assert.match(end.existing!.manual!.intro, /does not install or change anything/);
    assert.equal(fs.existsSync(r.configFile), false, 'not selected');
    assert.equal(fs.existsSync(r.validationFile), false);
    assertReadOnly(r);
    // The user installs the tools themselves, then chooses Rescan: the same request, checked again.
    fixed = true;
    assert.ok((await r.rs.startExisting({ distroName: 'Bare', allowStart: true })).ok);
    const again = await r.rs.whenDone();
    assert.equal(again.state, 'ready', JSON.stringify(again.failure));
    assert.deepEqual(again.existing?.missing, []);
    assert.deepEqual(loadRuntimeChoice(r.configFile).choice, { mode: 'custom', distribution: 'Bare', user: 'sam', home: '/home/sam' });
    assertReadOnly(r);
});

test('existing: a cancel stops the check, changes nothing and selects nothing', win, async () => {
    const fake = new FakeWsl();
    fake.add({ name: 'Slow', state: 'Running' });
    for (const where of ['passwd', 'validate'] as const) {
        fake.hang = where === 'passwd' ? { at: 'passwd', mode: 'abort' } : undefined;
        const r = existingRig({ fake, check: where === 'validate' ? 'hang' : 'ready' });
        const { transactionId } = await r.rs.startExisting({ distroName: 'Slow', allowStart: true });
        await until(r.rs, s => stageState(s, where === 'passwd' ? 'inspect' : 'validate') === 'running', `${where}`);
        assert.equal(r.rs.cancel('00000000-0000-4000-8000-000000000000').ok, false);
        assert.ok(r.rs.cancel(transactionId!).ok);
        const end = await r.rs.whenDone();
        assert.equal(end.state, 'cancelled', JSON.stringify(end.failure));
        assert.deepEqual(end.cleanup?.removed, []);
        assert.equal(fs.existsSync(r.configFile), false);
        assertReadOnly(r);
    }
});

test('existing: one setup at a time, and an existing check never goes through the journal or rollback', win, async () => {
    const fake = new FakeWsl();
    fake.hang = { at: 'passwd', mode: 'abort' };
    const r = existingRig({ fake });
    const first = await r.rs.startExisting({ distroName: 'Ubuntu', allowStart: true });
    assert.ok(first.ok);
    assert.equal((await r.rs.startExisting({ distroName: 'Ubuntu', allowStart: true })).failure?.code, 'busy');
    assert.equal((await r.rs.startImport({ archivePath: 'C:\\x.tar', expectedSha256: 'a'.repeat(64), trust: true })).failure?.code, 'busy');
    assert.equal(fs.existsSync(journalPath(r.root)), false, 'no journal: there is nothing to roll back');
    r.rs.cancel(first.transactionId!);
    await r.rs.whenDone();
    assertReadOnly(r);
});

// ---- Fallbacks ----

test('every failure offers the other two ways to get a runtime, never its own', win, async () => {
    const fake = new FakeWsl();
    const r = existingRig({ fake });
    const gone = await r.rs.startExisting({ distroName: 'Nope', allowStart: true });
    assert.deepEqual(gone.failure?.fallbacks, ['fresh', 'local-archive']);
    const a = archive(r, 'a.zip', Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(900)]));
    assert.ok((await r.rs.startImport(request(a))).ok);
    assert.deepEqual((await r.rs.whenDone()).failure?.fallbacks, ['fresh', 'existing-distro']);
});
