import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { CheckHost, CheckId, CheckReport } from './runtime-check.js';
import { FunctionalSteps, StepOutcome, redactEvidence, runFunctionalChecks, validateRuntime } from './runtime-functional.js';

const passed = (detail: string): StepOutcome => ({ ok: true, detail, evidence: [`C:\\Users\\Name\\AppData\\Local\\Temp\\pebble validation x`, 'log line'] });

/** A stand-in for the runtime: each step answers as set, and what was called is kept. */
function steps(over: Partial<Record<keyof FunctionalSteps, unknown>> = {}) {
    const calls: string[] = [];
    const track = <T>(name: string, value: T) => async () => { calls.push(name); const v = over[name as keyof FunctionalSteps]; return (typeof v === 'function' ? await (v as () => Promise<T>)() : v ?? value) as T; };
    const s: FunctionalSteps = {
        emulatorsRunning: track('emulatorsRunning', [] as string[]),
        isolate: track('isolate', {} as { problem?: string }),
        build: track('build', passed('built')),
        boot: track('boot', passed('booted')),
        respond: track('respond', passed('responded')),
        plugin: track('plugin', passed('plugin')),
        abort: track('abort', undefined),
        finish: track('finish', { leftovers: [] as string[] }),
    };
    return { s, calls };
}
const status = (rows: Map<CheckId, { status: string }>) => Object.fromEntries([...rows].map(([id, row]) => [id, row.status]));

test('everything works: every functional row passes, in order, and cleanup runs last', async () => {
    const { s, calls } = steps();
    const rows = await runFunctionalChecks(s);
    assert.deepEqual(status(rows), { 'sample-build': 'passed', 'emulator-boot': 'passed', 'app-response': 'passed', 'plugin-roundtrip': 'passed', cleanup: 'passed' });
    assert.deepEqual(calls, ['emulatorsRunning', 'isolate', 'build', 'boot', 'respond', 'plugin', 'finish']);
    assert.ok(rows.get('sample-build')!.evidence!.every(l => !l.includes('Sam')), 'the Windows user name is redacted');
});

test('a failed build blocks the emulator checks as not-tested, never as passed; cleanup still runs', async () => {
    const { s, calls } = steps({ build: { ok: false, detail: 'build: compiler error' } });
    const rows = await runFunctionalChecks(s);
    assert.deepEqual(status(rows), { 'sample-build': 'broken', 'emulator-boot': 'not-tested', 'app-response': 'not-tested', 'plugin-roundtrip': 'not-tested', cleanup: 'passed' });
    assert.ok(!calls.includes('boot') && calls.at(-1) === 'finish');
});

test('an emulator that is already running is never touched: nothing is started, the build still runs', async () => {
    const { s, calls } = steps({ emulatorsRunning: ['4242 qemu-pebble', '4243 pypkjs'] });
    const rows = await runFunctionalChecks(s);
    assert.equal(rows.get('sample-build')!.status, 'passed');
    assert.equal(rows.get('emulator-boot')!.status, 'not-tested');
    assert.match(rows.get('emulator-boot')!.detail, /already running.*4242 qemu-pebble.*never touches it/);
    assert.ok(!calls.includes('boot') && !calls.includes('respond') && !calls.includes('isolate'));
});

test('without an isolated data folder no emulator is started', async () => {
    const { s, calls } = steps({ isolate: { problem: '/home/pebble/.pebble-sdk exists, so pebble-tool ignores a separate data folder' } });
    const rows = await runFunctionalChecks(s);
    assert.match(rows.get('emulator-boot')!.detail, /cannot be isolated: .*\.pebble-sdk exists/);
    assert.equal(rows.get('app-response')!.status, 'not-tested');
    assert.ok(!calls.includes('boot'));
});

test('a failing emulator or app is broken; the optional plugin round trip only warns', async () => {
    let r = await runFunctionalChecks(steps({ boot: { ok: false, detail: 'emulator start: did not start' } }).s);
    assert.deepEqual(status(r), { 'sample-build': 'passed', 'emulator-boot': 'broken', 'app-response': 'not-tested', 'plugin-roundtrip': 'not-tested', cleanup: 'passed' });
    r = await runFunctionalChecks(steps({ respond: { ok: false, detail: 'the screen did not change' } }).s);
    assert.deepEqual([r.get('emulator-boot')!.status, r.get('app-response')!.status, r.get('plugin-roundtrip')!.status], ['passed', 'broken', 'not-tested']);
    r = await runFunctionalChecks(steps({ plugin: { ok: false, detail: 'no reading arrived' } }).s);
    const plugin = r.get('plugin-roundtrip')!;
    assert.deepEqual([plugin.status, plugin.required, plugin.state], ['broken', false, 'warn']);
    r = await runFunctionalChecks(steps({ plugin: { ok: false, skipped: true, detail: 'the diagnostic app is not installed' } }).s);
    assert.equal(r.get('plugin-roundtrip')!.status, 'not-tested');
    r = await runFunctionalChecks(steps().s, { plugin: false });
    assert.deepEqual([r.get('plugin-roundtrip')!.status, r.get('plugin-roundtrip')!.detail], ['not-tested', 'skipped by request']);
});

test('a step that does not finish in time is stopped and reported', async () => {
    const calls: string[] = [];
    let release: () => void = () => undefined;
    const { s } = steps({
        build: () => new Promise<StepOutcome>(resolve => { release = () => resolve({ ok: false, detail: 'cancelled' }); }),
        abort: async () => { calls.push('abort'); release(); },
    });
    const rows = await runFunctionalChecks(s, { limits: { build: 30 } });
    assert.deepEqual([rows.get('sample-build')!.status, calls], ['broken', ['abort']]);
    assert.match(rows.get('sample-build')!.detail, /did not finish within/);
    assert.equal(rows.get('emulator-boot')!.status, 'not-tested');
    assert.equal(rows.get('cleanup')!.status, 'passed');
});

test('cancelling stops the running step and the rest are cancelled or not-tested; cleanup runs', async () => {
    const abort = new AbortController();
    const calls: string[] = [];
    let release: () => void = () => undefined;
    const { s } = steps({
        boot: () => new Promise<StepOutcome>(resolve => { release = () => resolve({ ok: false, detail: 'Run cancelled.' }); setTimeout(() => abort.abort(), 10); }),
        abort: async () => { calls.push('abort'); release(); },
        finish: async () => { calls.push('finish'); return { leftovers: [] }; },
    });
    const rows = await runFunctionalChecks(s, { signal: abort.signal });
    assert.deepEqual([rows.get('sample-build')!.status, rows.get('emulator-boot')!.status, rows.get('app-response')!.status, rows.get('cleanup')!.status], ['passed', 'cancelled', 'not-tested', 'passed']);
    assert.deepEqual(calls, ['abort', 'finish']);
    // Cancelled before it started: nothing runs but the cleanup of nothing.
    const early = new AbortController();
    early.abort();
    const none = steps();
    const stopped = await runFunctionalChecks(none.s, { signal: early.signal });
    assert.ok([...stopped.values()].filter(r => r.id !== 'cleanup').every(r => r.status === 'cancelled'));
    assert.ok(!none.calls.includes('build') && !none.calls.includes('boot'));
});

test('cleanup that cannot finish is a required failure and names what is left; nothing else is touched', async () => {
    const { s } = steps({ finish: { leftovers: ['77 qemu-pebble'] } });
    const rows = await runFunctionalChecks(s);
    assert.equal(rows.get('cleanup')!.status, 'broken');
    assert.match(rows.get('cleanup')!.detail, /77 qemu-pebble/);
    const failed = await runFunctionalChecks(steps({ finish: { leftovers: [], problem: '/tmp/pebble-workbench-validate-ab12cd34 could not be removed (exit 1)' } }).s);
    assert.match(failed.get('cleanup')!.detail, /could not be removed/);
});

test('evidence is redacted of Windows user names', () => {
    assert.equal(redactEvidence('C:\\Users\\Name\\x'), 'C:\\Users\\<user>\\x');
    assert.equal(redactEvidence('/mnt/c/Users/name/AppData'), '/mnt/c/Users/<user>/AppData');
});

// ---- validateRuntime: static checks, then the functional ones ----

/** A distribution where every static check passes. */
function host(over: Partial<{ node: boolean }> = {}): CheckHost {
    const answer = (stdout = '', exitCode = 0) => ({ exitCode, stdout, stderr: '', timedOut: false });
    return {
        wslInstalled: () => true, systemDrive: 'c', git: async () => '2.47.0',
        locate: async () => { throw new Error('not native'); }, native: async () => answer('', 127),
        wsl: async args => {
            if (args[0] === '--list') { return answer('* Ubuntu   Running   2\r\n'); }
            let command = args.slice(args.indexOf('--exec') + 1);
            if (command[0] === '/usr/bin/env') { command = command.slice(1).filter((w, i, all) => !w.includes('=') || all.slice(0, i).some(x => !x.includes('='))); }
            const [executable, ...rest] = command;
            switch (executable) {
                case '/usr/bin/getent': return answer('alex:x:1000:1000::/home/alex:/bin/bash\n');
                case '/usr/bin/uname': return answer('x86_64');
                case '/usr/bin/getconf': return answer('glibc 2.39');
                case '/bin/sh': return answer(over.node === false ? '' : '/usr/bin/node\n/usr/bin/npm\n/usr/bin/gcc\n/usr/bin/make');
                case '/usr/bin/node': return answer('v18.19.1');
                case '/sbin/ldconfig': return answer(['libSDL2-2.0.so.0', 'libglib-2.0.so.0', 'libpixman-1.so.0', 'libz.so.1', 'libsndio.so.7', 'libpng16.so.16', 'libfreetype.so.6'].map(l => `${l} (libc6)`).join('\n'));
                case '/usr/bin/ldd': return answer('');
                case '/usr/bin/readlink': return answer('/home/alex/.local/share/pebble-sdk/SDKs/4.44');
                case '/bin/cat': return answer(JSON.stringify({ version: '4.44', requirements: ['pebble-tool>=5.1.0'] }));
                case '/usr/bin/test': return answer('', rest[1] === '/mnt/c/Windows' || rest[1].includes('.local/') || rest[1].includes('pebble-sdk') || rest[1] === '/usr/bin/clangd' ? 0 : 1);
                default: return executable.endsWith('/python') ? answer('5.3.0\n') : answer('', 127);
            }
        },
    };
}
const request = { mode: 'custom', distribution: 'Ubuntu', user: 'alex' } as const;
const ids = (r: CheckReport, pick: (row: CheckReport['rows'][number]) => boolean) => r.rows.filter(pick).map(row => row.id);

test('validateRuntime: ready only when the static and the functional required rows all passed', async () => {
    const { s, calls } = steps();
    const rows: string[] = [];
    const report = await validateRuntime(request, { host: host(), steps: s, onRow: row => rows.push(`${row.id}:${row.status}`) });
    assert.ok(report.ready && report.functional, JSON.stringify(report.rows.filter(r => r.status !== 'passed')));
    assert.deepEqual(report.choice, { mode: 'custom', distribution: 'Ubuntu', user: 'alex', home: '/home/alex' });
    assert.deepEqual(rows, ['sample-build:passed', 'emulator-boot:passed', 'app-response:passed', 'plugin-roundtrip:passed', 'cleanup:passed']);
    assert.equal(calls[0], 'emulatorsRunning');
    assert.equal(report.validatorVersion, 1);
});

test('validateRuntime: skipped or blocked required checks keep the runtime blocked', async () => {
    const skipped = steps();
    const a = await validateRuntime(request, { host: host(), steps: skipped.s, functional: false });
    assert.deepEqual([a.ready, a.functional, a.choice], [false, false, undefined]);
    assert.deepEqual(ids(a, r => r.phase === 'functional' && r.status !== 'not-tested'), []);
    assert.equal(skipped.calls.length, 0, 'nothing ran');

    const blocked = steps();
    const b = await validateRuntime(request, { host: host({ node: false }), steps: blocked.s });
    assert.deepEqual([b.ready, b.functional, b.rows.find(r => r.id === 'node')!.status], [false, false, 'missing']);
    assert.match(b.rows.find(r => r.id === 'sample-build')!.detail, /a required check above did not pass/);
    assert.equal(blocked.calls.length, 0, 'no build and no emulator on a runtime that fails its checks');

    const failing = await validateRuntime(request, { host: host(), steps: steps({ respond: { ok: false, detail: 'no change' } }).s });
    assert.deepEqual([failing.ready, failing.choice, ids(failing, r => r.required && r.status !== 'passed')], [false, undefined, ['app-response']]);

    const optional = await validateRuntime(request, { host: host(), steps: steps({ plugin: { ok: false, detail: 'no reading' } }).s });
    assert.ok(optional.ready, 'a failed plugin round trip does not block');
});

test('validateRuntime: cancelling leaves every row cancelled or passed, never ready', async () => {
    const abort = new AbortController();
    abort.abort();
    const { s, calls } = steps();
    const r = await validateRuntime(request, { host: host(), steps: s, signal: abort.signal });
    assert.ok(!r.ready);
    assert.ok(r.rows.filter(row => row.id !== 'git').every(row => row.status === 'cancelled'), JSON.stringify(r.rows.map(row => [row.id, row.status])));
    assert.equal(calls.length, 0);
});
