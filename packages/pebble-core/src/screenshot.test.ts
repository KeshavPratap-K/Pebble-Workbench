import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readScreenshot } from './screenshot.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWpiWQAAAABJRU5ErkJggg==', 'base64');

test('only a complete PNG saved in a screenshots folder is read for the clipboard', () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pebble-shot-'));
    const dir = path.join(work, 'screenshots');
    fs.mkdirSync(dir);
    const write = (name: string, bytes: Buffer, folder = dir) => { const f = path.join(folder, name); fs.writeFileSync(f, bytes); return f; };
    try {
        const good = readScreenshot(write('emery.png', PNG));
        assert.deepEqual([good.width, good.height, good.bytes.equals(PNG)], [1, 1, true]);
        assert.throws(() => readScreenshot(path.join(dir, 'gone.png')), /no longer exists/);
        assert.throws(() => readScreenshot(write('text.png', Buffer.from('not an image, but long enough to pass the size check......'))), /valid PNG/);
        assert.throws(() => readScreenshot(write('cut.png', PNG.subarray(0, PNG.length - 6))), /valid PNG/);
        assert.throws(() => readScreenshot(write('elsewhere.png', PNG, work)), /Not a saved screenshot/);
        assert.throws(() => readScreenshot(write('secret.txt', PNG)), /Not a saved screenshot/);
        assert.throws(() => readScreenshot('screenshots\\relative.png'), /Not a saved screenshot/);
    } finally { fs.rmSync(work, { recursive: true, force: true }); }
});
