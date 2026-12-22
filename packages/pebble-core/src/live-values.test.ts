import assert from 'node:assert/strict';
import test from 'node:test';
import { Fields, LiveValue, LiveValues, isWhole } from './live-values.js';

/** A panel with one battery level per emulator; each request waits for `answer`. */
function panel() {
    const has: Record<string, string> = {}, sent: string[] = [], waiting: ((ok: boolean) => void)[] = [];
    const live = new LiveValues(() => undefined);
    const known = (emulator: string): Fields => ({ level: has[emulator] ?? '' });
    const read = (emulator: string) => (f: Fields): LiveValue | string => isWhole(f.level, 0, 100) ? {
        fields: { level: String(Number(f.level)) },
        send: () => {
            sent.push(`${emulator} ${Number(f.level)}`);
            return new Promise<boolean>(resolve => waiting.push(ok => { if (ok) { has[emulator] = String(Number(f.level)); } resolve(ok); }));
        },
    } : 'not a level';
    return {
        live, sent,
        shown: (emulator = 'emery') => live.fields(emulator, 'battery', known(emulator)).level,
        type: (level: string) => live.edit('battery', { level }),
        finish: (leaving = false, emulator = 'emery') => live.finish(emulator, 'battery', known(emulator), read(emulator), leaving),
        answer: async (ok = true) => { waiting.shift()!(ok); await new Promise(resolve => setImmediate(resolve)); },
    };
}

test('a value is sent when it is finished, not on every step', async () => {
    const p = panel();
    for (const level of ['7', '70', '71', '72']) { p.type(level); }
    assert.deepEqual([p.sent, p.shown()], [[], '72']);
    assert.equal(p.finish(), undefined);
    assert.deepEqual([p.sent, p.shown(), p.live.editing('battery')], [['emery 72'], '72', false]);
    await p.answer();
    assert.equal(p.shown(), '72');
    // Leaving the field after Enter does not send it again.
    p.finish(true);
    assert.deepEqual(p.sent, ['emery 72']);
});

test('an unchanged value is not sent', async () => {
    const p = panel();
    p.type('50'); p.finish(); await p.answer();
    p.type('5'); p.type('50'); p.finish(true);
    p.type('050'); p.finish();
    assert.deepEqual([p.sent, p.shown(), p.live.editing('battery')], [['emery 50'], '50', false]);
    p.type('9'); p.live.discard('battery'); p.finish(true);
    assert.deepEqual([p.sent, p.shown()], [['emery 50'], '50']);
});

test('an invalid value is not sent: Enter keeps it for correction, leaving restores the watch’s value', async () => {
    const p = panel();
    p.type('50'); p.finish(); await p.answer();
    for (const bad of ['101', '-1', '1.5', '', 'x']) {
        p.type(bad);
        assert.equal(p.finish(), 'not a level');
        assert.equal(p.shown(), bad);
        assert.equal(p.finish(true), 'not a level');
        assert.equal(p.shown(), '50');
    }
    assert.deepEqual(p.sent, ['emery 50']);
});

test('a failed change returns to the value the watch has', async () => {
    const p = panel();
    p.type('50'); p.finish(); await p.answer();
    p.type('20'); p.finish();
    assert.equal(p.shown(), '20');
    await p.answer(false);
    assert.equal(p.shown(), '50');
    // The same value can be tried again.
    p.type('20'); p.finish(); await p.answer();
    assert.deepEqual([p.sent, p.shown()], [['emery 50', 'emery 20', 'emery 20'], '20']);
});

test('a sender that throws counts as failed', async () => {
    const live = new LiveValues(() => undefined);
    live.set('emery', 'x', { on: 'false' }, { fields: { on: 'true' }, send: () => Promise.reject(new Error('lost')) });
    assert.equal(live.fields('emery', 'x', { on: 'false' }).on, 'true');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(live.fields('emery', 'x', { on: 'false' }).on, 'false');
});

test('one request at a time: only the latest of the values set meanwhile follows, also after a failure', async () => {
    const p = panel();
    for (const level of ['10', '20', '30']) { p.type(level); p.finish(); }
    assert.deepEqual([p.sent, p.shown()], [['emery 10'], '30']);
    await p.answer(false);
    assert.deepEqual([p.sent, p.shown()], [['emery 10', 'emery 30'], '30']);
    // Back to the value on its way is no change.
    p.type('30'); p.finish();
    await p.answer();
    assert.deepEqual([p.sent, p.shown()], [['emery 10', 'emery 30'], '30']);
});

test('emulators do not wait for each other, and an edit does not move to another emulator', async () => {
    const p = panel();
    p.type('10'); p.finish();
    p.type('55');
    p.live.discard();
    p.type('20'); p.finish(false, 'basalt');
    assert.deepEqual([p.sent, p.shown(), p.shown('basalt')], [['emery 10', 'basalt 20'], '10', '20']);
    await p.answer(); await p.answer();
    assert.deepEqual([p.shown(), p.shown('basalt')], ['10', '20']);
});

test('a value waits for a field that is still missing', () => {
    const live = new LiveValues(() => undefined), sent: Fields[] = [], known = { heading: '', calibrated: 'true' };
    const read = (f: Fields) => f.heading ? { fields: f, send: async () => { sent.push(f); return true; } } : undefined;
    live.edit('compass', { calibrated: 'false' });
    assert.equal(live.finish('basalt', 'compass', known, read, true), undefined);
    assert.equal(live.fields('basalt', 'compass', known).calibrated, 'false');
    live.edit('compass', { heading: '90' });
    live.finish('basalt', 'compass', known, read);
    assert.deepEqual(sent, [{ heading: '90', calibrated: 'false' }]);
});
