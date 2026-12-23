import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const folders: string[] = [];
process.once('exit', () => {
    for (const folder of folders) {
        try { fs.rmSync(folder, { recursive: true, force: true }); } catch { /* a file in it is still open */ }
    }
});

/** A new folder in the temporary folder, deleted when the test process ends. */
export function tempFolder(prefix: string): string {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    folders.push(folder);
    return folder;
}
