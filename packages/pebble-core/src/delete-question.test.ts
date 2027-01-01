import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deleteQuestion } from './delete-question';

test('one file: named in the question, and the bin has the name of the system', () => {
    assert.deepEqual(deleteQuestion([{ name: 'a.c' }], [], 'Recycle Bin'),
        { question: 'Delete a.c permanently?', text: ["It is deleted permanently and can't be restored from the Recycle Bin."] });
    assert.match(deleteQuestion([{ name: 'a.c' }], [], 'trash').text[0], /from the trash\.$/);
});

test('folders: the question says that their content goes too', () => {
    assert.deepEqual(deleteQuestion([{ name: 'src', folder: true }], [], 'Trash').text, ["The folder and everything in it are deleted permanently and can't be restored from the Trash."]);
    const both = deleteQuestion([{ name: 'src', folder: true }, { name: 'a.c' }], [], 'Trash');
    assert.equal(both.question, 'Delete 2 items permanently?');
    assert.deepEqual(both.text, ['src (folder), a.c', "They and everything in the folder are deleted permanently and can't be restored from the Trash."]);
});

test('the trash: nothing is called permanent, and the question says where to restore from', () => {
    assert.deepEqual(deleteQuestion([{ name: 'a.c' }], ['a.c'], 'Recycle Bin', true),
        { question: 'Delete a.c?', text: ['a.c has unsaved changes.', 'You can restore it from the Recycle Bin.'] });
    assert.deepEqual(deleteQuestion([{ name: 'src', folder: true }, { name: 'a.c' }], [], 'trash', true),
        { question: 'Delete 2 items?', text: ['src (folder), a.c', 'You can restore them from the trash.'] });
});

test('unsaved changes are said, and a long list is cut', () => {
    const items = Array.from({ length: 12 }, (_, i) => ({ name: `f${i}` }));
    const { question, text } = deleteQuestion(items, ['f1', 'f2'], 'Trash');
    assert.equal(question, 'Delete 12 items permanently?');
    assert.match(text[0], /^f0, .*f9 and 2 more$/);
    assert.equal(text[1], '2 files have unsaved changes.');
    assert.equal(deleteQuestion([{ name: 'src', folder: true }], ['a.c'], 'Trash').text[0], 'a.c has unsaved changes.');
});
