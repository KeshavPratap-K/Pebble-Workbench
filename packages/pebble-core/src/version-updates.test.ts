import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { newestStable, runInOrder, updateState } from './version-updates.js';

test('update state: newer, current, not checked and failed are told apart', () => {
    assert.equal(newestStable(['4.9', '4.45', '4.46-beta1']), '4.45');
    assert.deepEqual(updateState(['4.44'], {}), { state: 'unchecked' });
    assert.deepEqual(updateState(['4.44'], { startup: {} }), { state: 'current' });
    assert.deepEqual(updateState(['4.44'], { startup: { error: 'offline' } }), { state: 'failed', error: 'offline' });
    assert.deepEqual(updateState(['4.44'], { startup: { version: '4.45' } }), { state: 'newer', version: '4.45' });
    assert.deepEqual(updateState(['4.44'], { listed: ['4.33', '4.45'] }), { state: 'newer', version: '4.45' });
    assert.deepEqual(updateState(['4.44'], { listed: [], listError: 'offline' }), { state: 'failed', error: 'offline' });
    // The newest installed counts, also when an older one is active; the update that was installed is no longer offered.
    assert.deepEqual(updateState(['4.33', '4.45'], { listed: ['4.45'], startup: { version: '4.45' } }), { state: 'current' });
    // The list wins over an older answer; when it failed, the older answer still stands.
    assert.deepEqual(updateState(['5.4.0'], { listed: ['5.4.0'], startup: { version: '5.5.0' } }), { state: 'current' });
    assert.deepEqual(updateState(['5.4.0'], { listed: [], listError: 'offline', startup: { version: '5.5.0' } }), { state: 'newer', version: '5.5.0' });
    // Nothing installed is Runtime Setup's job.
    assert.deepEqual(updateState([], { listed: ['4.45'] }), { state: 'current' });
});

test('update all: in order, one at a time, with one result', async () => {
    const log: string[] = [];
    const run = async (step: string) => { log.push(`start ${step}`); await new Promise(r => setTimeout(r, 5)); log.push(`end ${step}`); return { ok: true, text: `${step} is installed.` }; };
    assert.deepEqual(await runInOrder(['tool', 'sdk'], run, s => s), { ok: true, text: 'tool is installed. sdk is installed.' });
    assert.deepEqual(log, ['start tool', 'end tool', 'start sdk', 'end sdk']);
});

test('update all: the first failure stops it and says what was not started', async () => {
    const started: string[] = [];
    const run = (failing: string) => async (step: string) => { started.push(step); return step === failing ? { ok: false, text: `${step} failed.` } : { ok: true, text: `${step} done.` }; };
    assert.deepEqual(await runInOrder(['tool', 'sdk'], run('tool'), s => s), { ok: false, text: 'tool failed. Not started: sdk.', failed: 'tool' });
    assert.deepEqual(started.splice(0), ['tool']);
    assert.deepEqual(await runInOrder(['tool', 'sdk'], run('sdk'), s => s), { ok: false, text: 'tool done. sdk failed.', failed: 'sdk' });
    assert.deepEqual(started, ['tool', 'sdk']);
});

test('update all: a cancel between two changes starts no other', async () => {
    let cancelled = false;
    const result = await runInOrder(['tool', 'sdk'], async step => { cancelled = true; return { ok: true, text: `${step} done.` }; }, s => s, () => cancelled);
    assert.deepEqual(result, { ok: false, text: 'tool done. Cancelled. Not started: sdk.', failed: 'sdk' });
});
