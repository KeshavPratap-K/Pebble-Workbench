import { isWindows } from '@theia/core/lib/common/os';

/** Electron main process service that puts a saved screenshot on the system clipboard. */
export const SCREENSHOT_CLIPBOARD_PATH = '/services/pebble-screenshot-clipboard';

export interface ScreenshotClipboard {
    /** Writes the image itself (not its path); rejects when the file is missing or not a screenshot PNG. */
    copyImage(file: string): Promise<{ width: number; height: number }>;
}

/** The button that shows a saved file in the file manager. */
export const SHOW_IN_FOLDER = isWindows ? 'Show in Explorer' : 'Show in Folder';

/** What the "Screenshot saved" and "Recording saved" notifications offer; bound in the desktop app only. */
export const ScreenshotActions = Symbol('ScreenshotActions');
export interface ScreenshotActions extends ScreenshotClipboard {
    /** Shows the file, selected, in File Explorer. */
    showInExplorer(file: string): Promise<void>;
}
