import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CONTENT_SIZES, ContentSize, defaultContentSize } from './device.js';
import type { Platform } from './pebble.js';

// The watch keeps a text size over restarts and cannot be asked for it, so the last one sent is remembered here. A size
// chosen in the watch's own menus, or from a terminal, stays unknown.

interface EmulatorData { runtime: string; sdk: string; platform: Platform }

/** Beside plugin-fixtures.json. */
export const textSizesPath = (): string =>
    path.join(process.env.PEBBLE_WORKBENCH_DATA_DIR || path.join(os.homedir(), '.pebble-workbench'), 'emulator', 'text-sizes.json');

const folder = (runtime: string, sdk: string) => `${runtime}/${sdk}/`;

function read(): Record<string, unknown> {
    try {
        const data: unknown = JSON.parse(fs.readFileSync(textSizesPath(), 'utf8'));
        return data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : {};
    } catch { return {}; }
}

/** Without the file only the display is wrong after the next start, so a failed write is no error of the command. */
function write(data: Record<string, unknown>): void {
    const file = textSizesPath(), tmp = `${file}.tmp`;
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(tmp, JSON.stringify(data, undefined, 2) + '\n', 'utf8');
        fs.renameSync(tmp, file);
    } catch { /* as above */ }
}

/** The text size that an emulator starts with: the last one sent to it, or the default of its model. */
export function startContentSize({ runtime, sdk, platform }: EmulatorData): ContentSize {
    const size = read()[folder(runtime, sdk) + platform] as ContentSize;
    return CONTENT_SIZES.includes(size) ? size : defaultContentSize(platform);
}

export function rememberContentSize({ runtime, sdk, platform }: EmulatorData, size: ContentSize): void {
    write({ ...read(), [folder(runtime, sdk) + platform]: size });
}

/** After a wipe of the emulators of `sdk`; without one, of all. */
export function forgetContentSizes(runtime: string, sdk?: string): void {
    const gone = sdk ? folder(runtime, sdk) : `${runtime}/`;
    write(Object.fromEntries(Object.entries(read()).filter(([key]) => !key.startsWith(gone))));
}
