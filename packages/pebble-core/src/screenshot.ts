import * as fs from 'node:fs';
import * as path from 'node:path';

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Far above a watch screenshot (at most 260×260). */
const MAX_BYTES = 5 * 1024 * 1024;

/**
 * Reads a screenshot that the IDE saved, for the clipboard: a complete PNG in a `screenshots` folder.
 * The path comes from the window, so nothing else is read.
 */
export function readScreenshot(file: string): { bytes: Buffer; width: number; height: number } {
    if (!path.isAbsolute(file) || path.extname(file).toLowerCase() !== '.png' || path.basename(path.dirname(file)) !== 'screenshots') {
        throw new Error(`Not a saved screenshot: ${file}`);
    }
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) { throw new Error(`The screenshot no longer exists: ${file}`); }
    const invalid = () => new Error(`Not a valid PNG image: ${file}`);
    if (stat.size < 45 || stat.size > MAX_BYTES) { throw invalid(); }
    const bytes = fs.readFileSync(file);
    // Signature, the header chunk first and the end chunk last.
    if (!bytes.subarray(0, 8).equals(SIGNATURE) || bytes.toString('latin1', 12, 16) !== 'IHDR' || bytes.toString('latin1', bytes.length - 8, bytes.length - 4) !== 'IEND') { throw invalid(); }
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
    if (!width || !height) { throw invalid(); }
    return { bytes, width, height };
}
