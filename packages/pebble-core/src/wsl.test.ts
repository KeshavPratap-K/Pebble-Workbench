import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { buildWslArgs, managedRuntime, knownPath, RUNTIME, runtimeEnv, runtimeTarget, runWithRuntime } from './wsl.js';

const base = { distribution: 'Pebble-Dev', user: 'pebble', executable: '/bin/true', args: [] };

test('builds the verified argument array', () => {
    assert.deepEqual(
        buildWslArgs({ ...base, executable: managedRuntime().pebbleTool, args: ['--version', 'a b'] }),
        ['--distribution', 'Pebble-Dev', '--user', 'pebble', '--exec', '/home/pebble/.local/bin/pebble', '--version', 'a b']);
});

test('rejects unsafe input', () => {
    assert.throws(() => buildWslArgs({ ...base, distribution: 'Pebble-Dev --user root' }));
    assert.throws(() => buildWslArgs({ ...base, user: 'root;x' }));
    assert.throws(() => buildWslArgs({ ...base, executable: 'pebble' }));
    assert.throws(() => buildWslArgs({ ...base, args: ['say "hi"'] }));
});

test('a command with env runs through /usr/bin/env with a known HOME and PATH, as an argument array', () => {
    const env = runtimeEnv({ home: '/home/a b', extraEnv: { XDG_DATA_HOME: '/tmp/x' } });
    assert.deepEqual(env, { HOME: '/home/a b', PATH: '/home/a b/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', XDG_DATA_HOME: '/tmp/x' });
    assert.deepEqual(
        buildWslArgs({ ...base, env, args: ['--version'] }),
        ['--distribution', 'Pebble-Dev', '--user', 'pebble', '--exec', '/usr/bin/env', 'HOME=/home/a b', `PATH=${env.PATH}`, 'XDG_DATA_HOME=/tmp/x', '/bin/true', '--version']);
    assert.ok(!knownPath('/home/pebble').includes('/mnt/'), 'no Windows folders on the PATH');
});

test('unsafe environment input is refused', () => {
    assert.throws(() => buildWslArgs({ ...base, env: { 'A B': '1' } }), /Unsupported environment/);
    assert.throws(() => buildWslArgs({ ...base, env: { A: 'x"y' } }), /Unsupported environment/);
    assert.throws(() => buildWslArgs({ ...base, env: { A: 'x\ny' } }), /Unsupported environment/);
    assert.throws(() => buildWslArgs({ ...base, executable: '/home/a=b/pebble', env: { A: '1' } }), /cannot contain "="/);
    // Without env nothing is wrapped and "=" in the path is fine.
    assert.deepEqual(buildWslArgs({ ...base, executable: '/home/a=b/pebble' }).slice(-2), ['--exec', '/home/a=b/pebble']);
});

test('runWithRuntime shows a candidate to that call only; the selection and other calls are unchanged', async () => {
    const candidate = runtimeTarget('Pebble-Dev-Test', 'tester', '/home/tester');
    const { distribution: before, managed } = RUNTIME;
    const seen: string[] = [];
    await Promise.all([
        runWithRuntime(candidate, async () => { await new Promise(r => setTimeout(r, 20)); seen.push(`in:${RUNTIME.distribution}:${RUNTIME.pebbleTool}`); }),
        (async () => { await new Promise(r => setTimeout(r, 5)); seen.push(`out:${RUNTIME.distribution}`); })(),
    ]);
    assert.deepEqual(seen, [`out:${before}`, 'in:Pebble-Dev-Test:/home/tester/.local/bin/pebble']);
    assert.equal(RUNTIME.distribution, before);
    assert.equal(RUNTIME.managed, managed);
    assert.equal(candidate.managed, false);
});
