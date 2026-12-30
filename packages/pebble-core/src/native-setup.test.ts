// Runtime Setup of a native runtime against a simulated computer in a temporary home folder: nothing is downloaded or installed.
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { NativeSetup, NativeSetupHost } from './native-setup.js';
import { CheckId, CheckReport, CheckRow, CheckStatus, makeReport, makeRow } from './runtime-check.js';
import { TransportResponse } from './runtime-download.js';
import { SetupSnapshot, SetupState } from './runtime-setup.js';
import { viewOf } from './setup-view.js';
import { VersionHost } from './versions.js';

const ARCHIVE = Buffer.from('the uv archive');
const SHA = createHash('sha256').update(ARCHIVE).digest('hex');
const UV_URL = 'https://github.com/astral-sh/uv/releases/download/0.0.1/uv-x86_64-unknown-linux-gnu.tar.gz';
const HEX = 'a'.repeat(64);

interface World {
    uv: boolean; tool?: string; manager: 'uv' | 'pipx';
    sdks: Record<string, 'whole' | 'part'>; active?: string;
    /** Rows that do not pass, beside what follows from the tools. */
    problems: Partial<Record<CheckId, CheckStatus>>;
    online: boolean; archive: Buffer; registrySha: string; fallback: boolean; valid: boolean;
}

/** A computer; `during` is called with every command before it takes effect. */
function computer(t: { after(body: () => void): void }, change: Partial<World> = {}, during: (command: string) => { exitCode?: number; cancelled?: boolean } | void = () => { }) {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pw-setup-')));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const home = path.join(base, 'home'), root = path.join(base, 'data', 'runtime'), resources = path.join(base, 'app');
    fs.mkdirSync(home);
    fs.mkdirSync(path.join(resources, 'runtime'), { recursive: true });
    fs.writeFileSync(path.join(resources, 'runtime', 'runtime-manifest.json'), JSON.stringify({
        provisionRevision: 1, base: { url: 'https://example.org/base', sha256: HEX }, apt: { packages: [] }, python: { executable: '/usr/bin/python3' },
        uv: { version: '0.0.1', url: UV_URL, sha256: SHA, sizeBytes: ARCHIVE.length }, pebbleTool: { version: 'latest', minimumVersion: '5.3.0' },
        sdk: { version: 'latest', minimumVersion: '4.44', registry: 'https://sdk.example.org' },
    }));
    const world: World = { uv: false, manager: 'uv', sdks: {}, problems: {}, online: true, archive: ARCHIVE, registrySha: HEX, fallback: false, valid: true, ...change };
    const sdkData = `${home}/.local/share/pebble-sdk`;
    const putSdk = (v: string, whole: boolean) => {
        fs.mkdirSync(path.join(sdkData, 'SDKs', v, '.venv', 'bin'), { recursive: true });
        if (whole) { fs.writeFileSync(path.join(sdkData, 'SDKs', v, '.venv', 'bin', 'python'), ''); }
    };
    for (const [v, state] of Object.entries(world.sdks)) { putSdk(v, state === 'whole'); }
    const commands: string[] = [], urls: string[] = [];
    const reply = (stdout = '', exitCode = 0, cancelled = false) => ({ exitCode, stdout, stderr: '', cancelled, timedOut: false });
    const versions: VersionHost = {
        runtime: { kind: 'native', where: 'on this computer', distribution: 'this computer', user: 'alex', home, managed: false, pebbleTool: `${home}/.local/bin/pebble`, pebbleToolPython: '/py', sdkData },
        fetchReleases: async () => ({}),
        run: async (executable, args, options) => {
            if (executable === '/usr/bin/python3') {
                return reply(JSON.stringify({
                    sdks: Object.entries(world.sdks).map(([version, s]) => ({ version, needsTool: null, incomplete: s === 'part' })), activeSdk: world.active, matches: {},
                    tool: { version: world.tool, manager: world.tool ? world.manager : 'missing', uv: world.uv ? `${home}/.local/bin/uv` : null, extras: [] },
                }));
            }
            const words = args.filter(a => !/^\w+=/.test(a)).map(a => a.replace(/^.*[\\/]/, ''));
            const command = executable === '/usr/bin/tar' ? 'tar' : words.join(' ');
            commands.push(command);
            const outcome = during(command) ?? {};
            if (options?.signal?.aborted || outcome.cancelled) { return reply('', 143, true); }
            if (outcome.exitCode) { return reply('', outcome.exitCode); }
            const version = words[words.length - 1].replace('pebble-tool==', '');
            if (command === 'tar') { for (const f of ['uv', 'uvx']) { fs.writeFileSync(path.join(args[args.indexOf('-C') + 1], f), f); } }
            if (command.startsWith('uv tool install')) { world.tool = version; }
            if (command.startsWith('pebble sdk install')) {
                options?.onOutput?.(world.fallback ? `Installing SDK ${version}\n` : `Installing SDK ${version} (channel default)\nDownloading...\n 50%\r100%\n`, 'stdout');
                world.sdks[version] = 'whole'; world.active = version; putSdk(version, true);
            }
            if (command.startsWith('pebble sdk uninstall')) { delete world.sdks[version]; if (world.active === version) { world.active = undefined; } fs.rmSync(path.join(sdkData, 'SDKs', version), { recursive: true, force: true }); }
            if (command.startsWith('pebble sdk activate')) { world.active = version; }
            return reply();
        },
    };
    const report = (): CheckReport => {
        const rows = new Map<CheckId, CheckRow>();
        const put = (id: CheckId, status: CheckStatus) => rows.set(id, makeRow(id, status, `${id} is ${status}`));
        for (const id of ['system', 'node', 'libraries', 'system-tools', 'uv', 'clangd'] as const) { put(id, id === 'uv' && !world.uv ? 'missing' : 'passed'); }
        put('pebble-tool', world.tool ? 'passed' : 'missing');
        put('sdk', world.active ? 'passed' : 'missing');
        put('toolchain', !world.active ? 'pending' : world.sdks[world.active] === 'part' ? 'missing' : 'passed');
        for (const [id, status] of Object.entries(world.problems)) { put(id as CheckId, status); }
        return makeReport(rows, Date.now());
    };
    const body = async function* (data: Buffer) { yield data; };
    const host: NativeSetupHost = {
        pid: process.pid, pidAlive: () => true, nativeArchitecture: async () => undefined, virtualization: async () => { throw new Error('Virtualization is not asked'); }, wslInstalled: () => { throw new Error('WSL is not asked'); }, wsl: async () => { throw new Error('WSL is not asked'); },
        registry: async () => { throw new Error('no registry'); }, freeBytes: async () => 100 * 1024 ** 3, sleep: async () => undefined,
        transport: {
            get: async (url): Promise<TransportResponse> => {
                urls.push(url);
                if (!world.online) { throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }); }
                const json = (value: unknown) => ({ status: 200, body: body(Buffer.from(JSON.stringify(value))) });
                if (url === UV_URL) { return { status: 200, contentLength: world.archive.length, body: body(world.archive) }; }
                if (url.startsWith('https://pypi.org/')) { return json({ info: { version: '5.5.1' }, urls: [{ packagetype: 'bdist_wheel', digests: { sha256: HEX } }] }); }
                const version = url.endsWith('/latest') ? '4.45' : url.split('/').pop();
                return json({ version, sdk_core: { sha256: world.registrySha, size: 10 }, toolchains: { 'linux-x86_64': { sha256: world.registrySha, size: 20 } } });
            },
        },
        validate: async (_request, _signal, onRow) => {
            const rows = new Map(report().rows.map(r => [r.id, r] as const));
            const build = makeRow('sample-build', world.valid ? 'passed' : 'broken', world.valid ? 'built' : `failed in ${home}/x`);
            rows.set('sample-build', build);
            onRow(build);
            return { ...makeReport(rows, Date.now()), functional: true };
        },
        arch: 'x64', home, check: async () => report(), versions: () => versions,
        locate: async () => { world.uv = fs.existsSync(path.join(home, '.local', 'bin', 'uv')) || world.uv; },
    };
    const states: SetupState[] = [];
    const setup = new NativeSetup({ host, root, resources, validationFile: path.join(base, 'validation.json'), onEvent: e => { if (e.kind === 'state') { states.push(e.state); } } });
    const run = async (): Promise<SetupSnapshot> => {
        await setup.preflightInfo();
        const started = await setup.startFresh();
        assert.equal(started.ok, true, started.reason ?? started.failure?.message);
        return setup.whenDone();
    };
    return { world, setup, run, commands, urls, home, root, base, states };
}
const stages = (s: SetupSnapshot) => Object.fromEntries(s.stages.map(x => [x.id, x.state]));
const temporary = (root: string) => fs.readdirSync(path.join(root, 'setup'));

test('nothing installed: uv, the latest pebble-tool and the latest SDK, then the shared checks', async t => {
    const c = computer(t);
    const plan = (await c.setup.preflightInfo());
    assert.equal(plan.ready, true);
    assert.deepEqual([plan.native!.uv?.sha256, plan.native!.installTool, plan.native!.installSdk, plan.native!.kept], [SHA, true, 'latest', []]);
    assert.ok(!plan.native!.rows.some(r => r.id === 'pebble-tool'), 'what setup installs is not listed as missing');
    assert.deepEqual([c.commands, c.urls], [[], []], 'looking installs and downloads nothing');
    const done = await c.run();
    assert.equal(done.state, 'ready', done.failure?.message);
    assert.deepEqual(stages(done), { preflight: 'succeeded', uv: 'succeeded', 'pebble-tool': 'succeeded', sdk: 'succeeded', validate: 'succeeded' });
    assert.deepEqual(c.commands, ['tar', 'uv tool install --python >=3.10,<3.14 pebble-tool==5.5.1', 'pebble sdk install 4.45']);
    assert.equal(fs.readFileSync(path.join(c.home, '.local', 'bin', 'uv'), 'utf8'), 'uv');
    assert.deepEqual(fs.readdirSync(path.join(c.home, '.local', 'bin')).sort(), ['uv', 'uvx']);
    assert.deepEqual(temporary(c.root), [], 'no lock and no temporary files are left');
    assert.equal(JSON.parse(fs.readFileSync(path.join(c.base, 'validation.json'), 'utf8')).runtimeId, 'alex@this computer');
    assert.equal(viewOf(done).title, 'Environment ready');
});

test('tools that are there are used as they are, however they were installed', async t => {
    for (const manager of ['uv', 'pipx'] as const) {
        const c = computer(t, { uv: manager === 'uv', tool: '5.3.0', manager, sdks: { '4.44': 'whole' }, active: '4.44' });
        const done = await c.run();
        assert.equal(done.state, 'ready');
        assert.deepEqual(stages(done), { preflight: 'succeeded', uv: 'skipped', 'pebble-tool': 'skipped', sdk: 'skipped', validate: 'succeeded' });
        assert.deepEqual([c.commands, c.urls], [[], []]);
    }
    // An SDK that is only not active is not downloaded again.
    const idle = computer(t, { uv: true, tool: '5.4.0', sdks: { '4.44': 'whole' } });
    assert.equal((await idle.run()).state, 'ready');
    assert.deepEqual(idle.commands, ['pebble sdk activate 4.44']);
});

test('a missing system package stops setup before anything is installed', async t => {
    const c = computer(t, { problems: { libraries: 'missing' } });
    const plan = await c.setup.preflightInfo();
    assert.deepEqual([plan.ready, plan.native!.rows.find(r => r.id === 'libraries')?.status], [false, 'missing']);
    const failed = await c.run();
    assert.deepEqual([failed.state, failed.failure?.code, failed.failure?.rescan], ['failed', 'validation-failed', true]);
    assert.deepEqual(failed.failure?.detail, ['Emulator libraries: libraries is missing']);
    assert.deepEqual([c.commands, c.urls], [[], []]);
    c.world.problems = {};
    assert.equal((await c.run()).state, 'ready');
});

test('a tool that is broken or too old for the SDK is never replaced', async t => {
    for (const status of ['broken', 'incompatible'] as const) {
        const c = computer(t, { uv: true, tool: '5.0.0', sdks: { '4.44': 'whole' }, active: '4.44', problems: { 'pebble-tool': status } });
        assert.equal((await c.setup.preflightInfo()).ready, false);
        assert.equal((await c.run()).failure?.code, 'validation-failed');
        assert.deepEqual(c.commands, []);
    }
});

test('a wrong checksum of uv, or none for the SDK, installs nothing', async t => {
    const c = computer(t, { archive: Buffer.from('something else') });
    const failed = await c.run();
    assert.deepEqual([failed.state, failed.failure?.code, failed.failure?.stage], ['failed', 'checksum', 'uv']);
    assert.match(failed.failure!.message, /SHA-256 mismatch/);
    assert.equal(fs.existsSync(path.join(c.home, '.local', 'bin')), false);
    assert.deepEqual([c.commands, temporary(c.root)], [[], []]);
    c.world.archive = ARCHIVE;
    c.world.registrySha = '';
    const sdk = await c.run();
    assert.deepEqual([sdk.failure?.code, sdk.failure?.stage, c.world.sdks], ['checksum', 'sdk', {}]);
    // pebble-tool's other server does not check its downloads.
    c.world.registrySha = HEX;
    c.world.fallback = true;
    assert.equal((await c.run()).failure?.code, 'checksum');
    assert.deepEqual(c.world.sdks, {});
});

test('without the internet setup says so and can be tried again', async t => {
    const c = computer(t, { online: false });
    const failed = await c.run();
    assert.deepEqual([failed.failure?.code, failed.failure?.retryable], ['network', true]);
    assert.match(failed.failure!.message, /Check the internet connection/);
    c.world.uv = true;
    assert.match((await c.run()).failure!.message, /^PyPI could not be reached/);
    c.world.online = true;
    assert.equal((await c.run()).state, 'ready');
});

test('a cancel keeps what is finished, undoes a half SDK, and the next setup goes on from there', async t => {
    let cancel: (() => void) | undefined;
    const c = computer(t, {}, command => {
        if (!cancel || !command.startsWith('pebble sdk install')) { return; }
        c.world.sdks['4.45'] = 'part';
        c.world.active = '4.45';
        cancel();
        cancel = undefined;
    });
    cancel = () => { assert.equal(c.setup.cancel(c.setup.snapshot().transactionId!).ok, true); };
    const cancelled = await c.run();
    assert.equal(cancelled.state, 'cancelled');
    assert.deepEqual([c.world.tool, c.world.sdks, temporary(c.root)], ['5.5.1', {}, []]);
    assert.match(cancelled.cleanup!.notes[0], /What was already installed stays/);
    c.commands.length = 0;
    const done = await c.run();
    assert.equal(done.state, 'ready');
    assert.deepEqual(stages(done), { preflight: 'succeeded', uv: 'skipped', 'pebble-tool': 'skipped', sdk: 'succeeded', validate: 'succeeded' });
    assert.deepEqual(c.commands, ['pebble sdk install 4.45']);
});

test('an SDK with missing files is removed only when the plan named it', async t => {
    const c = computer(t, { uv: true, tool: '5.4.0', sdks: { '4.44': 'part', '4.43': 'whole' }, active: '4.44' });
    const plan = await c.setup.preflightInfo();
    assert.deepEqual([plan.native!.installSdk, plan.native!.incomplete, plan.native!.kept], ['4.44', ['4.44'], ['uv', 'pebble-tool 5.4.0', 'SDK 4.43']]);
    assert.equal((await c.run()).state, 'ready');
    assert.deepEqual(c.commands.slice(0, 2), ['pebble sdk uninstall --keep-data 4.44', 'pebble sdk install 4.44']);
    assert.equal(c.world.sdks['4.43'], 'whole');
    // It broke after the user had looked: setup stops instead of removing it.
    const late = computer(t, { uv: true, tool: '5.4.0', sdks: { '4.44': 'whole' }, active: '4.44' });
    await late.setup.preflightInfo();
    late.world.sdks['4.44'] = 'part';
    await late.setup.startFresh();
    assert.match((await late.setup.whenDone()).failure!.message, /changed since setup was started/);
    assert.deepEqual(late.commands, []);
});

test('failed checks and the log do not show the home folder, and only one setup runs', async t => {
    const c = computer(t, { uv: true, tool: '5.4.0', sdks: { '4.44': 'whole' }, active: '4.44', valid: false });
    assert.equal((await c.setup.startFresh()).ok, false, 'not before the plan was shown');
    await c.setup.preflightInfo();
    const first = await c.setup.startFresh();
    assert.equal((await c.setup.startFresh()).failure?.code, 'busy');
    const failed = await c.setup.whenDone();
    assert.equal(first.ok, true);
    assert.equal(failed.failure?.code, 'validation-failed');
    assert.ok(!JSON.stringify([failed.log, failed.failure, failed.validation]).includes(JSON.stringify(c.home).slice(1, -1)));
    assert.equal((await c.setup.startImport()).ok, false);
});
