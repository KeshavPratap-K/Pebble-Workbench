import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NotificationKinds, SAVED_MS, emulatorKind } from './notification-kinds';

const setup = () => {
    const closed: string[] = [];
    const kinds: NotificationKinds = new NotificationKinds(id => { closed.push(id); kinds.closed(id); });
    return { kinds, closed };
};

test('clearing a kind closes all of it and nothing else', () => {
    const { kinds, closed } = setup();
    kinds.shown('a', { kind: 'build' });
    kinds.shown('b', { kind: 'build' });
    kinds.shown('c', { kind: 'builder' });
    kinds.shown('d', { kind: 'runtime' });
    kinds.shown('e');
    kinds.clear('build');
    assert.deepEqual(closed, ['a', 'b']);
    kinds.clear('build');
    assert.deepEqual(closed, ['a', 'b'], 'once');
});

test('a restarted emulator clears its own problems, not those of another one', () => {
    const { kinds, closed } = setup();
    kinds.shown('start', { kind: emulatorKind('emery', 'start') });
    kinds.shown('battery', { kind: emulatorKind('emery-3', 'battery') });
    kinds.shown('other', { kind: emulatorKind('basalt-1', 'battery') });
    kinds.shown('none', { kind: emulatorKind(undefined, 'battery') });
    kinds.clear(emulatorKind('emery-4', 'battery'));
    assert.deepEqual(closed, ['battery'], 'the same action works');
    kinds.clear(emulatorKind('emery'));
    assert.deepEqual(closed, ['battery', 'start']);
});

test('the same notification shown again is about its last problem', () => {
    const { kinds, closed } = setup();
    kinds.shown('a', { kind: 'build' });
    kinds.shown('a', { kind: 'runtime' });
    kinds.clear('build');
    assert.deepEqual(closed, []);
    kinds.shown('a');
    kinds.clear('runtime');
    assert.deepEqual(closed, []);
});

test('a timed one closes by itself; closing or showing it again starts over', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { kinds, closed } = setup();
    kinds.shown('problem', { kind: 'build' });
    kinds.shown('saved', { closeAfter: SAVED_MS });
    t.mock.timers.tick(SAVED_MS - 1);
    assert.deepEqual(closed, []);
    kinds.shown('saved', { closeAfter: SAVED_MS });
    t.mock.timers.tick(SAVED_MS - 1);
    assert.deepEqual(closed, []);
    t.mock.timers.tick(1);
    assert.deepEqual(closed, ['saved']);
    kinds.shown('saved', { closeAfter: SAVED_MS });
    kinds.closed('saved');
    t.mock.timers.tick(SAVED_MS);
    assert.deepEqual(closed, ['saved'], 'closed by the user before its time');
});
