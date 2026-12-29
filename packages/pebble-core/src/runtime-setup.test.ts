import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CheckId, CheckRow, makeReport, makeRow } from './runtime-check.js';
import { loadRuntimeChoice } from './runtime-config.js';
import { loadValidation, readHostRecord } from './runtime-discovery.js';
import { Transport } from './runtime-download.js';
import { RuntimeSetup, SetupEvent, SetupHost, SetupSnapshot, setupRunning } from './runtime-setup.js';
import { SENTINEL, journalPath, lastJournalPath, lockPath, readJournal, saveJournal } from './runtime-setup-journal.js';
import { tempFolder } from './temp-test-support.js';

// Runtime Setup's fresh mode against a simulated WSL (registry, import, unregister, provision.sh output, marker)
// and a simulated download. Real files in a temporary runtime root; nothing reaches WSL or the network.

const win = { skip: process.platform !== 'win32' };
const GiB = 1024 ** 3;
const CONTENT = Buffer.from('pretend this is ubuntu-base-24.04.5-base-amd64.tar.gz'.repeat(200));
const SHA = createHash('sha256').update(CONTENT).digest('hex');
const NAME = 'Pebble-Dev';

type Hang = { at: string; mode: 'forever' | 'abort' | 'release' };
interface FakeDistro { name: string; guid: string; basePath: string; version: number; marker?: string }

const PROVISION_LINES = [
    '==> Ownership marker /etc/pebble-workbench/owner.json', '    created',
    '==> APT: installing ca-certificates curl python3', '@@apt install size 232000000', '@@apt install dlstatus:5:40.0:Retrieving file 5 of 120', '    apt: Need to get 231 MB of archives.',
    '==> User \'pebble\'', '    created (uid 1000); no password, no sudo',
    '==> /etc/wsl.conf', '    written (applies after \'wsl --terminate Pebble-Dev\')',
    '==> uv 0.13.10', '    installed /usr/local/bin/uv (sha256 verified)',
    '==> pebble-tool (latest)', '@@out Resolved 55 packages in 1.20s', '@@out  50%[====    ] 1.0 MB/s 3', '    installed',
    '==> Pebble SDK 4.44', '    installed',
    '==> Cleaning download caches (apt archives, uv cache, npm cache)',
    '==> Provisioning complete (log: /var/log/pebble-workbench/provision-x.log)',
];

class FakeWsl {
    distros: FakeDistro[] = [{ name: 'Ubuntu', guid: '{11111111-2222-3333-4444-555555555555}', basePath: 'C:\\Users\\Name\\AppData\\Local\\Packages\\Ubuntu\\LocalState', version: 2 }];
    calls: string[][] = [];
    hang?: Hang;
    importExit?: number;
    provisionFailAt?: string;
    defaultUser = 'pebble';
    protected releaseHang?: () => void;

    release(): void { this.releaseHang?.(); }
    mutating(): string[][] { return this.calls.filter(c => ['--import', '--terminate', '--unregister'].includes(c[0])); }
    find(name: string) { return this.distros.find(d => d.name.toLowerCase() === name.toLowerCase()); }

    table(): string {
        return ['  NAME            STATE           VERSION', ...this.distros.map((d, i) => `${i === 0 ? '*' : ' '} ${d.name}    Stopped    ${d.version}`)].join('\r\n') + '\r\n';
    }
    registry(): string {
        const head = ['', 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss', `    DefaultDistribution    REG_SZ    ${this.distros[0]?.guid ?? ''}`, ''];
        return head.concat(...this.distros.map(d => [`HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss\\${d.guid}`,
            `    BasePath    REG_SZ    ${d.basePath}`, `    DistributionName    REG_SZ    ${d.name}`, `    Version    REG_DWORD    0x${d.version}`, ''])).join('\r\n');
    }

    /** Waits at `at` as configured; true when it ended by a cancel. */
    async gate(at: string, signal?: AbortSignal): Promise<boolean> {
        if (this.hang?.at !== at) { return false; }
        if (this.hang.mode === 'forever') { await new Promise(() => undefined); }
        if (this.hang.mode === 'release') { await new Promise<void>(resolve => { this.releaseHang = resolve; }); return false; }
        await new Promise<void>(resolve => { if (signal?.aborted) { resolve(); } signal?.addEventListener('abort', () => resolve(), { once: true }); });
        return true;
    }

    async run(args: string[], o: { signal?: AbortSignal; onOutput?(text: string): void } = {}) {
        this.calls.push(args);
        const ok = (stdout = '') => ({ exitCode: 0, stdout, stderr: '', timedOut: false });
        const fail = (stderr: string, exitCode = 1) => ({ exitCode, stdout: '', stderr, timedOut: false });
        const cancelled = { exitCode: null, stdout: '', stderr: '', timedOut: false, cancelled: true };
        switch (args[0]) {
            case '--version': return ok('WSL version: 2.6.1.0\r\nKernel version: 6.6.87.2-1');
            case '--list': return ok(this.table());
            case '--import': {
                const [, name, dir] = args;
                await this.gate('import');
                if (this.importExit) { return fail('Error code: Wsl/Service/RegisterDistro/E_FAIL', this.importExit); }
                if (this.find(name)) { return fail('A distribution with the supplied name already exists.'); }
                this.distros.push({ name, guid: `{${randomUUID()}}`, basePath: dir, version: 2 });
                fs.writeFileSync(path.join(dir, 'ext4.vhdx'), 'disk');
                return ok('The operation completed successfully.');
            }
            case '--terminate': return this.find(args[1]) ? ok() : fail('There is no distribution with the supplied name.');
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
                if (cmd[0] === '/usr/bin/cat') { return d.marker ? ok(d.marker) : fail('/usr/bin/cat: /etc/pebble-workbench/owner.json: No such file or directory'); }
                if (cmd[0] === '/usr/bin/id') { return await this.gate('restart', o.signal) ? cancelled : ok(`${this.defaultUser}\n`); }
                if (cmd[0] === '/usr/bin/env' && cmd.includes('./provision.sh')) {
                    const installId = cmd.find(a => a.startsWith('PW_INSTALL_ID='))!.split('=')[1];
                    for (const line of PROVISION_LINES) {
                        const step = /^==> (.*)$/.exec(line)?.[1];
                        if (step && this.provisionFailAt && step.startsWith(this.provisionFailAt)) { return fail('provision: command failed: apt-get install'); }
                        o.onOutput?.(line + '\n');
                        // After the step's line (its stage is running) and before its effect (the marker for the first step).
                        if (step && this.hang && step.startsWith(this.hang.at) && await this.gate(this.hang.at, o.signal)) { return cancelled; }
                        if (step?.startsWith('Ownership marker')) { d.marker = JSON.stringify({ owner: 'pebble-workbench', distro: d.name, installId }); }
                    }
                    return ok();
                }
                return fail('unknown command');
            }
        }
        return fail('unknown wsl option');
    }
}

function transport(plan: ('ok' | 'reset' | 'hang' | 'bad' | number)[], calls: string[] = []): Transport {
    return {
        get: async (url, signal) => {
            calls.push(url);
            const step = plan.length > 1 ? plan.shift()! : plan[0];
            if (step === 'reset') { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); }
            if (typeof step === 'number') { return { status: step, body: (async function* () { /* empty */ })() }; }
            const body = step === 'bad' ? Buffer.from('tampered') : CONTENT;
            return {
                status: 200, contentLength: body.length,
                body: (async function* () {
                    if (step === 'hang') {
                        yield body.subarray(0, 10);
                        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true }));
                    }
                    yield body;
                })(),
            };
        },
    };
}

function report(ready: boolean, cancelled = false) {
    const rows = new Map<CheckId, CheckRow>();
    rows.set('pebble-tool', makeRow('pebble-tool', 'passed', 'pebble-tool 5.3.3', undefined, undefined, { version: '5.3.3' }));
    rows.set('sdk', makeRow('sdk', 'passed', 'SDK 4.45', undefined, undefined, { version: '4.45' }));
    rows.set('sample-build', makeRow('sample-build', cancelled ? 'cancelled' : ready ? 'passed' : 'broken', ready ? 'a valid PBW' : 'build failed'));
    return { ...makeReport(rows, Date.now()), functional: !cancelled };
}

interface Rig {
    rs: RuntimeSetup; fake: FakeWsl; host: SetupHost; root: string; dir: string; events: SetupEvent[];
    configFile: string; validationFile: string; downloads: string[]; again(over?: Partial<SetupHost>): RuntimeSetup;
}

function rig(over: Partial<SetupHost> & { fake?: FakeWsl; plan?: ('ok' | 'reset' | 'hang' | 'bad' | number)[]; check?: 'ready' | 'fail' | 'hang' } = {}): Rig {
    const dir = tempFolder('pw-setup-test-');
    const root = path.join(dir, 'runtime');
    const resources = path.join(dir, 'resources');
    fs.mkdirSync(path.join(resources, 'runtime', 'scripts'), { recursive: true });
    const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', '..', '..', 'runtime', 'runtime-manifest.json'), 'utf8'));
    manifest.base.url = 'https://cdimage.example.test/ubuntu-base-24.04.5-base-amd64.tar.gz';
    manifest.base.sha256 = SHA;
    fs.writeFileSync(path.join(resources, 'runtime', 'runtime-manifest.json'), JSON.stringify(manifest));
    fs.writeFileSync(path.join(resources, 'runtime', 'scripts', 'provision.sh'), '#!/bin/bash\n');
    const { fake: givenFake, plan, check, ...hostOver } = over;
    const fake = givenFake ?? new FakeWsl();
    const downloads: string[] = [];
    const events: SetupEvent[] = [];
    const configFile = path.join(dir, 'ide', 'runtime.json');
    const validationFile = path.join(dir, 'ide', 'runtime-validation.json');
    const host: SetupHost = {
        pid: 1, pidAlive: pid => pid === 1,
        nativeArchitecture: async () => 'AMD64', virtualization: async () => ({ hypervisor: true, platform: true }), wslInstalled: () => true,
        wsl: (args, o) => fake.run(args, o), registry: async () => fake.registry(),
        freeBytes: async () => 100 * GiB, transport: transport(plan ?? ['ok'], downloads), sleep: async () => undefined,
        validate: async (_request, signal, onRow) => {
            if (check === 'hang') {
                await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
                return report(false, true);
            }
            const r = report(check !== 'fail');
            r.rows.forEach(onRow);
            return r;
        },
        ...hostOver,
    };
    const make = (h: SetupHost) => new RuntimeSetup({ host: h, root, resources, configFile, validationFile, minFreeBytes: 10 * GiB, onEvent: e => events.push(e) });
    return { rs: make(host), fake, host, root, dir, events, configFile, validationFile, downloads, again: (o = {}) => make({ ...host, pid: 2, pidAlive: () => false, ...o }) };
}

async function until(rs: RuntimeSetup, check: (s: SetupSnapshot) => boolean, what: string): Promise<void> {
    for (let i = 0; i < 500; i++) {
        if (check(rs.snapshot())) { return; }
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail(`timed out waiting for ${what}: ${JSON.stringify(rs.snapshot().state)}`);
}

const stageState = (s: SetupSnapshot, id: string) => s.stages.find(x => x.id === id)!.state;

function assertNothingLeft(r: Rig): void {
    assert.equal(r.fake.find(NAME), undefined, 'the new distribution is gone');
    assert.ok(r.fake.find('Ubuntu'), 'the other distribution is untouched');
    assert.equal(fs.existsSync(journalPath(r.root)), false, 'no active journal');
    assert.equal(fs.existsSync(lockPath(r.root)), false, 'the lock was released');
    const wsl = path.join(r.root, 'wsl');
    assert.deepEqual(fs.existsSync(wsl) ? fs.readdirSync(wsl) : [], [], 'no install folder');
    const setup = path.join(r.root, 'setup');
    assert.deepEqual((fs.existsSync(setup) ? fs.readdirSync(setup) : []).filter(e => e.startsWith('tx-')), [], 'no temporary folder');
    assert.equal(fs.existsSync(r.configFile), false, 'no runtime was selected');
    assert.equal(fs.existsSync(path.join(r.root, 'state', `${NAME}.json`)), false, 'no host record');
}

test('fresh setup: every stage runs in order, then the new runtime is committed and selected', win, async () => {
    const r = rig();
    const start = await r.rs.startFresh();
    assert.ok(start.ok && start.transactionId);
    const end = await r.rs.whenDone();
    assert.equal(end.state, 'ready', JSON.stringify(end.failure));
    assert.deepEqual(end.stages.map(s => s.state), Array(10).fill('succeeded'));
    // Stages started in order, and the download reported measured bytes.
    const started = [...new Set(r.events.flatMap(e => e.kind === 'stage' && e.stage.state === 'running' ? [e.stage.id] : []))];
    assert.deepEqual(started, ['preflight', 'download', 'import', 'marker', 'system-packages', 'user-setup', 'pebble-tools', 'restart', 'validate', 'commit']);
    assert.ok(r.events.some(e => e.kind === 'stage' && e.stage.id === 'download' && e.stage.bytes === CONTENT.length && e.stage.total === CONTENT.length));
    assert.ok(r.events.every((e, i) => i === 0 || e.seq > r.events[i - 1].seq), 'events are ordered');
    assert.ok(r.events.every(e => e.transactionId === start.transactionId));
    // Committed: choice, validation, host record that discovery accepts with the marker.
    assert.deepEqual(loadRuntimeChoice(r.configFile).choice, { mode: 'managed' });
    const validation = loadValidation(`pebble@${NAME}`, r.validationFile);
    assert.ok(validation?.ready);
    const record = readHostRecord(NAME, { readText: f => fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : undefined, env: { PEBBLE_WORKBENCH_RUNTIME_ROOT: r.root } }).record!;
    const marker = JSON.parse(r.fake.find(NAME)!.marker!);
    assert.equal(record.installId, marker.installId);
    assert.equal(record.installPath, r.fake.find(NAME)!.basePath);
    assert.match(record.baseUrl!, /^https:/);
    // Transaction files are gone; the journal is kept as last-setup.json only.
    assert.equal(fs.existsSync(journalPath(r.root)), false);
    assert.equal(JSON.parse(fs.readFileSync(lastJournalPath(r.root), 'utf8')).committed, true);
    assert.deepEqual(fs.readdirSync(path.join(r.root, 'setup')).filter(e => e.startsWith('tx-')), []);
    assert.equal(fs.existsSync(lockPath(r.root)), false);
    assert.deepEqual(r.fake.mutating().map(c => c[0]), ['--import', '--terminate']);
    assert.ok(r.fake.find('Ubuntu'));
    // provision.sh's progress lines became stage progress, not log lines; a progress bar's line is not logged at all.
    const apt = r.events.find(e => e.kind === 'stage' && e.stage.id === 'system-packages' && e.stage.fraction !== undefined);
    assert.ok(apt && apt.kind === 'stage' && Math.abs(apt.stage.fraction! - 0.47) < 1e-9 && apt.stage.message === 'Downloading packages: 93 MB of 232 MB', JSON.stringify(apt));
    assert.ok(r.events.some(e => e.kind === 'stage' && e.stage.id === 'pebble-tools' && e.stage.lastLine === 'Resolved 55 packages in 1.20s'));
    assert.ok(!end.log.some(l => l.startsWith('@@') || /50%\[/.test(l)));
    assert.ok(end.log.includes('Resolved 55 packages in 1.20s'));
    assert.match(end.stages.find(s => s.id === 'system-packages')!.note!, /10–20 minutes/);
    // The latest pebble-tool and SDK were asked for, with the manifest's minimums; the result shows what the validator found.
    const provision = r.fake.calls.find(c => c.includes('./provision.sh'))!;
    for (const input of ['PW_PEBBLE_TOOL_VERSION=latest', 'PW_PEBBLE_TOOL_MIN=5.3.0', 'PW_SDK_VERSION=latest', 'PW_SDK_MIN=4.44', 'PW_SDK_REGISTRY=https://dash.repebble.com']) {
        assert.ok(provision.includes(input), input);
    }
    assert.ok(!provision.some(a => /^PW_(RESOLUTION_CUTOFF|SDK_CORE_SHA256|SDK_TOOLCHAIN_SHA256)=/.test(a)));
    assert.deepEqual(end.installed, { pebbleTool: '5.3.3', sdk: '4.45' });
    assert.ok(end.log.includes('Versions in the runtime: pebble-tool 5.3.3, SDK 4.45.'));
});

test('provision.sh: the latest tools, never older than the minimum, and only verified SDK downloads', () => {
    const script = fs.readFileSync(path.resolve(__dirname, '..', '..', '..', 'runtime', 'scripts', 'provision.sh'), 'utf8');
    const pattern = (name: string) => new RegExp(/need (\S+) +'(.*)'/.source.replace('(\\S+)', name)).exec(script)?.[1];
    const accepts = (name: string, value: string) => new RegExp(pattern(name)!).test(value);
    assert.ok(accepts('PW_PEBBLE_TOOL_VERSION', 'latest') && accepts('PW_PEBBLE_TOOL_VERSION', '5.3.3') && !accepts('PW_PEBBLE_TOOL_VERSION', '5.3; rm'));
    assert.ok(accepts('PW_SDK_VERSION', 'latest') && accepts('PW_SDK_VERSION', '4.44') && !accepts('PW_SDK_VERSION', 'newest'));
    assert.ok(accepts('PW_SDK_MIN', '4.44') && !accepts('PW_SDK_MIN', 'latest'));
    assert.doesNotMatch(script, /UV_EXCLUDE_NEWER|npm_config_before|PW_RESOLUTION_CUTOFF/);
    assert.match(script, /"\/api\/sdk\/latest" if ver == "latest"/);
    assert.match(script, /refusing an unverified install/);
    assert.match(script, /grep -qi 'falling back'/);
    assert.match(script, /ver_ge "\$SDK_VERSION" "\$PW_SDK_MIN" \|\| die/);
    assert.match(script, /ver_ge "\$want" "\$PW_PEBBLE_TOOL_MIN" \|\| die/);
    const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', '..', '..', 'runtime', 'runtime-manifest.json'), 'utf8'));
    assert.equal(manifest.pebbleTool.version, 'latest');
    assert.equal(manifest.sdk.version, 'latest');
    assert.equal(manifest.resolutionCutoff, undefined);
});

test('a checksum mismatch fails without retrying or importing, and leaves nothing', win, async () => {
    const r = rig({ plan: ['bad'] });
    await r.rs.startFresh();
    const end = await r.rs.whenDone();
    assert.equal(end.state, 'failed');
    assert.equal(end.failure?.code, 'checksum');
    assert.equal(end.failure?.cleanupNeeded, false);
    assert.deepEqual(end.failure?.fallbacks, ['local-archive', 'existing-distro']);
    assert.equal(r.downloads.length, 1, 'no retry after a mismatch');
    assert.deepEqual(r.fake.mutating(), []);
    assertNothingLeft(r);
});

test('transient network errors are retried a bounded number of times, and reported', win, async () => {
    const r = rig({ plan: ['reset', 503, 'ok'] });
    await r.rs.startFresh();
    const end = await r.rs.whenDone();
    assert.equal(end.state, 'ready');
    assert.equal(r.downloads.length, 3);
    assert.equal(end.log.filter(l => /Download attempt \d failed/.test(l)).length, 2);

    const down = rig({ plan: ['reset'] });
    await down.rs.startFresh();
    const failed = await down.rs.whenDone();
    assert.equal(failed.failure?.code, 'network');
    assert.equal(down.downloads.length, 3);
    assert.ok(failed.failure?.retryable);
    assertNothingLeft(down);
});

test('low disk space stops before the download and again before the import', win, async () => {
    const r = rig({ freeBytes: async () => 2 * GiB });
    await r.rs.startFresh();
    const end = await r.rs.whenDone();
    assert.equal(end.failure?.code, 'low-disk');
    assert.equal(end.failure?.stage, 'preflight');
    assert.equal(r.downloads.length, 0);
    assertNothingLeft(r);

    let calls = 0;
    const later = rig({ freeBytes: async () => ++calls <= 1 ? 100 * GiB : 1 * GiB });
    await later.rs.startFresh();
    const end2 = await later.rs.whenDone();
    assert.equal(end2.failure?.code, 'low-disk');
    assert.equal(end2.failure?.stage, 'import');
    assert.equal(later.downloads.length, 1);
    assert.deepEqual(later.fake.mutating(), []);
    assertNothingLeft(later);
});

test('an existing distribution with the name is never replaced or touched', win, async () => {
    const fake = new FakeWsl();
    fake.distros.push({ name: 'pebble-dev', guid: '{22222222-2222-3333-4444-555555555555}', basePath: 'D:\\Theirs', version: 2 });
    const r = rig({ fake });
    await r.rs.startFresh();
    const end = await r.rs.whenDone();
    assert.equal(end.failure?.code, 'name-collision');
    assert.equal(end.failure?.cleanupNeeded, false);
    assert.deepEqual(fake.mutating(), []);
    assert.equal(r.downloads.length, 0);
    assert.ok(fake.find('pebble-dev'));
});

test('a failed import reports why, needs no cleanup and leaves no folder', win, async () => {
    const fake = new FakeWsl();
    fake.importExit = 4294967295;
    const r = rig({ fake });
    await r.rs.startFresh();
    const end = await r.rs.whenDone();
    assert.equal(end.failure?.code, 'import-failed');
    assert.equal(end.failure?.cleanupNeeded, false);
    assert.ok(end.failure?.detail?.some(l => /RegisterDistro/.test(l)));
    assert.deepEqual(fake.mutating().map(c => c[0]), ['--import']);
    assertNothingLeft(r);
});

test('WSL missing or an ARM64 PC stop at the preflight with Microsoft\'s steps', win, async () => {
    const r = rig({ wslInstalled: () => false });
    await r.rs.startFresh();
    const end = await r.rs.whenDone();
    assert.equal(end.failure?.code, 'wsl-missing');
    assert.equal(end.failure?.retryable, false);
    assert.match(end.failure!.links![0].url, /^https:\/\/learn\.microsoft\.com\//);
    assertNothingLeft(r);

    const arm = rig({ nativeArchitecture: async () => 'ARM64' });
    await arm.rs.startFresh();
    assert.equal((await arm.rs.whenDone()).failure?.code, 'unsupported-host');
    assert.deepEqual(arm.fake.calls, []);
});

for (const [stage, hang] of [
    ['download', undefined],
    ['import', { at: 'import', mode: 'release' }],
    ['marker', { at: 'Ownership marker', mode: 'abort' }],
    ['system-packages', { at: 'APT', mode: 'abort' }],
    ['user-setup', { at: '/etc/wsl.conf', mode: 'abort' }],
    ['pebble-tools', { at: 'Pebble SDK', mode: 'abort' }],
    ['restart', { at: 'restart', mode: 'abort' }],
    ['validate', undefined],
] as [string, Hang | undefined][]) {
    test(`cancelling during ${stage} removes exactly what this setup created`, win, async () => {
        const fake = new FakeWsl();
        fake.hang = hang;
        const r = rig({ fake, plan: stage === 'download' ? ['hang'] : ['ok'], check: stage === 'validate' ? 'hang' : 'ready' });
        const { transactionId } = await r.rs.startFresh();
        await until(r.rs, s => stageState(s, stage) === 'running', `${stage} to run`);
        assert.equal(r.rs.cancel('00000000-0000-4000-8000-000000000000').ok, false, 'a stale transaction id is refused');
        assert.ok(r.rs.cancel(transactionId!).ok);
        if (stage === 'import') {
            // The import is not killed midway: setup waits for it, then rolls it back.
            await new Promise(resolve => setTimeout(resolve, 20));
            assert.equal(r.rs.snapshot().state, 'cancelling');
            fake.release();
        }
        const end = await r.rs.whenDone();
        assert.equal(end.state, 'cancelled', JSON.stringify(end.cleanup));
        assert.ok(end.cleanup?.ok);
        assert.equal(stageState(end, stage), 'cancelled');
        const unregistered = fake.mutating().filter(c => c[0] === '--unregister');
        assert.deepEqual(unregistered, stage === 'download' ? [] : [['--unregister', NAME]]);
        assertNothingLeft(r);
    });
}

async function crashAt(hang: Hang): Promise<Rig & { tx: string }> {
    const fake = new FakeWsl();
    fake.hang = hang;
    const r = rig({ fake });
    const { transactionId } = await r.rs.startFresh();
    await until(r.rs, () => fake.calls.some(c => c[0] === '--import') && (hang.at === 'import' || fake.calls.some(c => c.includes('./provision.sh'))), 'the crash point');
    if (hang.at === 'APT') { await until(r.rs, () => !!fake.find(NAME)?.marker, 'the marker'); }
    // The process "dies" here: the first instance never continues. A new one stands for the next launch.
    return { ...r, tx: transactionId! };
}

test('after a crash before the marker was written, the next launch reports it and cleans up the proven new distribution', win, async () => {
    const r = await crashAt({ at: 'Ownership marker', mode: 'forever' });
    assert.equal(r.fake.find(NAME)?.marker, undefined);
    const next = r.again();
    const seen = next.inspect();
    assert.equal(seen.state, 'interrupted');
    assert.deepEqual(seen.interrupted?.offers, ['clean-up', 'clean-up-and-restart']);
    assert.equal(seen.interrupted?.lastStage, 'marker');
    assert.equal((await next.startFresh()).failure?.code, 'interrupted-setup', 'nothing starts over an interrupted setup');
    const result = await next.recover('clean-up', r.tx);
    assert.ok(result.ok, JSON.stringify(next.snapshot().cleanup));
    assertNothingLeft(r);
});

test('after a crash once the marker was written, cleanup checks the marker and removes it', win, async () => {
    const r = await crashAt({ at: 'APT', mode: 'forever' });
    const next = r.again();
    assert.equal(next.inspect().interrupted?.lastStage, 'system-packages');
    assert.ok((await next.recover('clean-up')).ok);
    assertNothingLeft(r);
});

test('a crash right after the import, before its registry id was journaled, is still proven by the folder sentinel', win, async () => {
    const r = await crashAt({ at: 'Ownership marker', mode: 'forever' });
    const read = readJournal(r.root);
    assert.equal(read.kind, 'ok');
    if (read.kind === 'ok') { delete read.journal.runtime.guid; saveJournal(read.journal); }
    assert.ok((await r.again().recover('clean-up')).ok);
    assertNothingLeft(r);
});

test('clean up and start again runs a new setup after the cleanup', win, async () => {
    const r = await crashAt({ at: 'APT', mode: 'forever' });
    r.fake.hang = undefined;
    const next = r.again();
    const result = await next.recover('clean-up-and-restart');
    assert.ok(result.ok && result.transactionId && result.transactionId !== r.tx);
    const end = await next.whenDone();
    assert.equal(end.state, 'ready');
    assert.equal(r.fake.distros.filter(d => d.name === NAME).length, 1);
});

for (const [what, tamper] of [
    ['the sentinel names another setup', (r: Rig) => fs.writeFileSync(path.join(r.fake.find(NAME)!.basePath, SENTINEL), JSON.stringify({ transactionId: randomUUID() }))],
    ['the name now belongs to a distribution at another folder', (r: Rig) => {
        r.fake.distros = r.fake.distros.filter(d => d.name !== NAME);
        r.fake.distros.push({ name: NAME, guid: '{33333333-2222-3333-4444-555555555555}', basePath: 'D:\\Someone\\Else', version: 2 });
    }],
    ['the marker belongs to another installation', (r: Rig) => { r.fake.find(NAME)!.marker = JSON.stringify({ owner: 'pebble-workbench', installId: randomUUID() }); }],
    ['the registry id changed', (r: Rig) => { r.fake.find(NAME)!.guid = '{44444444-2222-3333-4444-555555555555}'; }],
] as [string, (r: Rig) => void][]) {
    test(`cleanup refuses to unregister when ${what}, and reports what remains`, win, async () => {
        const r = await crashAt({ at: 'APT', mode: 'forever' });
        tamper(r);
        const before = r.fake.calls.length;
        const next = r.again();
        const result = await next.recover('clean-up');
        assert.equal(result.ok, false);
        const snap = next.snapshot();
        assert.equal(snap.state, 'cleanup-incomplete');
        assert.ok(snap.cleanup!.remaining.some(l => l.includes(NAME)), JSON.stringify(snap.cleanup));
        assert.deepEqual(r.fake.calls.slice(before).filter(c => c[0] === '--unregister' || c[0] === '--terminate'), []);
        assert.ok(r.fake.find(NAME), 'the distribution was kept');
        assert.equal(readJournal(r.root).kind, 'ok', 'the journal stays for a later look');
        assert.equal(next.inspect().state, 'interrupted');
    });
}

test('a corrupted journal is reported; nothing is removed automatically and the journal is set aside', win, async () => {
    const r = await crashAt({ at: 'APT', mode: 'forever' });
    fs.writeFileSync(journalPath(r.root), '{"schemaVersion": 1, "transactionId": "x"');
    const next = r.again();
    const seen = next.inspect();
    assert.equal(seen.state, 'interrupted');
    assert.match(seen.interrupted!.corrupt!, /not valid JSON/);
    assert.deepEqual(seen.interrupted!.offers, ['clean-up']);
    const before = r.fake.calls.length;
    const result = await next.recover('clean-up');
    assert.equal(result.ok, false);
    assert.deepEqual(r.fake.calls.slice(before).filter(c => c[0] !== '--list'), []);
    const cleanup = next.snapshot().cleanup!;
    assert.ok(cleanup.remaining.some(l => l.includes(`WSL distribution ${NAME}`)));
    assert.ok(cleanup.remaining.some(l => /tx-/.test(l)));
    assert.equal(fs.existsSync(journalPath(r.root)), false);
    assert.ok(fs.readdirSync(path.join(r.root, 'setup')).some(f => f.startsWith('journal.corrupt-')));
    assert.ok(r.fake.find(NAME));
});

test('a journal that points outside its own folders counts as corrupt', win, async () => {
    const r = await crashAt({ at: 'APT', mode: 'forever' });
    const read = readJournal(r.root);
    if (read.kind !== 'ok') { assert.fail('journal'); }
    read.journal.runtime.installPath = 'C:\\Users\\Name\\Documents';
    saveJournal(read.journal);
    assert.match(readJournal(r.root).kind === 'corrupt' ? 'corrupt' : 'ok', /corrupt/);
});

test('a second setup cannot start while one runs, in this process or another', win, async () => {
    const fake = new FakeWsl();
    fake.hang = { at: 'APT', mode: 'abort' };
    const r = rig({ fake });
    const first = await r.rs.startFresh();
    assert.ok(first.ok);
    assert.equal((await r.rs.startFresh()).failure?.code, 'busy');
    // Another instance (another window) and another live process.
    const other = new RuntimeSetup({ host: r.host, root: r.root, configFile: r.configFile, validationFile: r.validationFile });
    assert.equal(other.inspect().busyElsewhere, true);
    const otherProcess = r.again({ pid: 7, pidAlive: () => true });
    assert.equal((await otherProcess.startFresh()).failure?.code, 'busy');
    assert.equal((await otherProcess.recover('clean-up')).failure?.code, 'busy', 'cleanup of a running setup is refused');
    r.rs.cancel(first.transactionId!);
    assert.equal((await r.rs.whenDone()).state, 'cancelled');
    assert.equal(fs.existsSync(lockPath(r.root)), false);
});

test('validation failure keeps the runtime unselected and offers cleanup', win, async () => {
    const r = rig({ check: 'fail' });
    await r.rs.startFresh();
    const end = await r.rs.whenDone();
    assert.equal(end.failure?.code, 'validation-failed');
    assert.equal(end.failure?.cleanupNeeded, true);
    assert.ok(end.failure?.detail?.some(l => /build failed/.test(l)));
    assert.equal(fs.existsSync(r.configFile), false, 'the previous runtime stays selected');
    assert.equal(r.rs.inspect().state, 'failed', 'this process keeps its failure');
    assert.ok((await r.rs.recover('clean-up')).ok);
    assertNothingLeft(r);
});

test('a crash during the commit is finished on the next launch, not rolled back', win, async () => {
    const r = rig();
    // runtime.json cannot be written: a folder is in its place.
    fs.mkdirSync(r.configFile, { recursive: true });
    await r.rs.startFresh();
    const end = await r.rs.whenDone();
    assert.equal(end.failure?.code, 'commit-failed');
    fs.rmSync(r.configFile, { recursive: true });
    const next = r.again();
    assert.deepEqual(next.inspect().interrupted?.offers, ['finish']);
    assert.equal((await next.recover('clean-up')).ok, false, 'a validated runtime is not removed');
    assert.ok(r.fake.find(NAME));
    assert.ok((await next.recover('finish')).ok);
    assert.equal(next.snapshot().state, 'ready');
    assert.deepEqual(loadRuntimeChoice(r.configFile).choice, { mode: 'managed' });
    assert.equal(fs.existsSync(journalPath(r.root)), false);
});

test('a lock left by a process that is gone is taken over', win, async () => {
    const r = rig();
    fs.mkdirSync(path.join(r.root, 'setup'), { recursive: true });
    fs.writeFileSync(lockPath(r.root), JSON.stringify({ pid: 999999, transactionId: randomUUID(), at: new Date().toISOString() }));
    assert.ok((await r.rs.startFresh()).ok);
    assert.equal((await r.rs.whenDone()).state, 'ready');
});

// ---- The wizard's read-only preflight (RT04) ----

test('preflightInfo: a ready PC shows the measured estimates and changes nothing', win, async () => {
    const r = rig();
    const p = await r.rs.preflightInfo();
    assert.ok(p.ready);
    assert.equal(p.wsl, 'ok');
    assert.deepEqual(p.checks.map(c => [c.id, c.state]), [['cpu', 'ok'], ['wsl', 'ok'], ['virtualization', 'ok'], ['name', 'ok'], ['disk', 'ok']]);
    assert.equal(p.distroName, NAME);
    assert.equal(p.storage, r.root);
    assert.equal(p.freeBytes, 100 * GiB);
    assert.equal(p.needBytes, 10 * GiB);
    assert.ok(p.downloadBytes! > 500_000_000 && p.diskBytes! > 1_000_000_000, 'estimates come from the manifest measurements');
    assert.deepEqual(r.fake.mutating(), []);
    assert.equal(fs.existsSync(r.root), false, 'nothing was created');
    assert.equal(r.events.length, 0);
});

test('preflightInfo: WSL missing, WSL not answering, an ARM PC, a taken name and low disk are told apart', win, async () => {
    const missing = await rig({ wslInstalled: () => false }).rs.preflightInfo();
    assert.equal(missing.wsl, 'missing');
    assert.ok(!missing.ready);
    assert.ok(missing.links.some(l => /learn\.microsoft\.com/.test(l.url)));
    const fake = new FakeWsl();
    const unusable = await rig({ fake, wsl: async args => args[0] === '--version' ? { exitCode: 1, stdout: '', stderr: 'nope', timedOut: false } : fake.run(args) }).rs.preflightInfo();
    assert.equal(unusable.wsl, 'unusable');
    assert.ok(unusable.links.length >= 2);
    const arm = await rig({ nativeArchitecture: async () => 'ARM64' }).rs.preflightInfo();
    assert.equal(arm.checks.find(c => c.id === 'cpu')!.state, 'fail');
    const taken = new FakeWsl();
    taken.distros.push({ name: NAME, guid: '{22222222-2222-3333-4444-555555555555}', basePath: 'C:\\taken', version: 2 });
    const t = await rig({ fake: taken }).rs.preflightInfo();
    assert.ok(t.nameInUse && !t.ready);
    assert.equal(t.checks.find(c => c.id === 'name')!.state, 'fail');
    const low = await rig({ freeBytes: async () => 3 * GiB }).rs.preflightInfo();
    assert.equal(low.checks.find(c => c.id === 'disk')!.state, 'fail');
    assert.match(low.checks.find(c => c.id === 'disk')!.detail, /3\.0 GB free; setup needs at least 10\.0 GB/);
    const unknown = await rig({ freeBytes: async () => { throw new Error('x'); } }).rs.preflightInfo();
    assert.equal(unknown.checks.find(c => c.id === 'disk')!.state, 'warn');
    assert.ok(unknown.ready, 'an unmeasurable disk is a warning; the setup checks again before it downloads');
});

test('virtualization that is off stops a new environment before the download, but not somebody with a WSL 2 distribution', win, async () => {
    const off = async () => ({ hypervisor: false, firmware: false });
    const row = async (r: Rig) => (await r.rs.preflightInfo()).checks.find(c => c.id === 'virtualization')!;
    const fake = new FakeWsl();
    fake.distros = [];
    const r = rig({ fake, virtualization: off });
    const p = await r.rs.preflightInfo();
    assert.ok(!p.ready);
    assert.equal(p.wsl, 'ok', 'an existing distribution can still be chosen');
    assert.match(p.checks.find(c => c.id === 'virtualization')!.detail, /^Virtualization is turned off\. Turn it on in the BIOS\/UEFI/);
    assert.ok(p.links.some(l => l.url.startsWith('https://support.microsoft.com/')));
    await r.rs.startFresh();
    const end = await r.rs.whenDone();
    assert.equal(end.failure?.code, 'wsl-unusable');
    assert.equal(end.failure?.stage, 'preflight');
    assert.match(end.failure!.message, /Virtualization is turned off/);
    assert.deepEqual([r.downloads, r.fake.mutating()], [[], []]);

    const has = rig({ virtualization: off });
    assert.equal((await row(has)).state, 'warn');
    await has.rs.startFresh();
    assert.equal((await has.rs.whenDone()).state, 'ready');
    const unknown = rig({ fake: new FakeWsl(), virtualization: async () => { throw new Error('no answer'); } });
    assert.equal((await row(unknown)).state, 'warn');
    assert.ok((await unknown.rs.preflightInfo()).ready);
});

test('a setup runs from its start until it settles, and then the runtime may be set again', () => {
    assert.equal(setupRunning({ state: 'idle' }), false);
    assert.equal(setupRunning({ transactionId: 'tx', state: 'provisioning' }), true);
    assert.equal(setupRunning({ transactionId: 'tx', state: 'rolling-back' }), true);
    for (const state of ['ready', 'failed', 'cancelled', 'cleanup-incomplete', 'interrupted'] as const) {
        assert.equal(setupRunning({ transactionId: 'tx', state }), false, state);
    }
});
