import * as path from 'path';
import { flushCompileCache } from 'node:module';
import type { ForkOptions } from 'node:child_process';
import { promises as fs } from 'fs';
import { ContainerModule, injectable } from '@theia/core/shared/inversify';
import { ElectronMainApplication, ElectronMainApplicationContribution, ElectronMainCommandOptions } from '@theia/core/lib/electron-main/electron-main-application';
import { TheiaRendererAPI } from '@theia/core/lib/electron-main/electron-api-main';
import { BrowserWindow, ClipboardItem, app, clipboard, nativeImage, shell } from '@theia/core/electron-shared/electron';
import { readScreenshot } from '@pebble-workbench/core';
import { SCREENSHOT_CLIPBOARD_PATH, ScreenshotClipboard } from '../common/screenshot-protocol.js';
import { ElectronConnectionHandler } from '@theia/core/lib/electron-main/messaging/electron-connection-handler';
import { RpcConnectionHandler } from '@theia/core/lib/common/messaging';
import { APP_SETTINGS_WINDOW_PATH } from '../common/app-settings-protocol.js';
import { OPEN_FILE_QUERY } from '../common/window-protocol.js';
import { AppSettingsWindowImpl } from './pebble-app-settings-window.js';
import { APP_UPDATER_PATH, AppUpdater, AppUpdaterClient, LICENSES_PATH, LicensesFile } from '../common/update-protocol.js';
import { PebbleAppUpdater } from './pebble-app-updater.js';

/** Real Theia frontend application states, each shown as a line on the splash (no invented percentages). */
const STATUS: Record<string, string> = {
    init: 'Starting the workbench…',
    started_contributions: 'Loading extensions…',
    attached_shell: 'Restoring the layout…',
    initialized_layout: 'Opening the workspace…',
    ready: 'Ready',
};

/**
 * Electron main process: the Pebble Workbench window/taskbar icon on every window, and startup
 * status for the splash window (opened below). If the main window goes away before it is ready,
 * the splash closes at once instead of waiting for the timeout.
 */
@injectable()
class PebbleElectronMainContribution implements ElectronMainApplicationContribution {
    protected splash: BrowserWindow | undefined;
    protected main: BrowserWindow | undefined;
    /** Every status so far; the first ones come before the splash has loaded. */
    protected readonly statuses: string[] = [];

    onStart(): void {
        const icon = process.env.PEBBLE_WORKBENCH_ICON;
        const adopt = (win: BrowserWindow) => {
            if (icon) { try { win.setIcon(icon); } catch { /* keep Electron's icon */ } }
            win.webContents.on('did-start-navigation', details => this.classify(win, details.url));
            const url = win.webContents.getURL();
            if (url) { this.classify(win, url); }
        };
        // Theia shows the initial window and its splash before contributions start, so adopt the
        // windows that already exist as well as later ones.
        BrowserWindow.getAllWindows().forEach(adopt);
        app.on('browser-window-created', (_event, win) => adopt(win));
        // Written once the start is over, not only at the exit.
        setTimeout(flushCompileCache, 15_000).unref();
    }

    protected classify(win: BrowserWindow, url: string): void {
        if (/splash\.html$/i.test(url)) {
            if (this.splash) { return; }
            this.splash = win;
            win.on('closed', () => { this.splash = undefined; });
            win.webContents.on('did-finish-load', () => this.push());
        } else if (/index\.html/i.test(url) && !this.main) {
            this.main = win;
            this.setStatus('Loading the workbench…');
            const listener = TheiaRendererAPI.onApplicationStateChanged(win.webContents, state => {
                if (STATUS[state]) { this.setStatus(STATUS[state]); }
                if (state === 'ready') { listener.dispose(); }
            });
            const abort = () => { if (this.splash && !this.splash.isDestroyed()) { this.splash.close(); } };
            win.on('closed', abort);
            win.webContents.on('render-process-gone', abort);
        }
    }

    protected setStatus(text: string): void {
        if (this.statuses.at(-1) === text) { return; }
        this.statuses.push(text);
        this.push();
    }

    protected push(): void {
        const splash = this.splash;
        if (!splash || splash.isDestroyed() || splash.webContents.isLoading()) { return; }
        splash.webContents.executeJavaScript(`window.pebbleSplashStatus && window.pebbleSplashStatus(${JSON.stringify(this.statuses)})`).catch(() => undefined);
    }
}

/**
 * Window behaviour on top of Theia's electron-main application:
 * - The size of a window without a saved one. Theia takes two thirds of the screen, which on a scaled laptop
 *   screen is too small for the panels (1024x576 for 1920x1080 at 125 %).
 * - The splash. Theia's is always on top and stays until the whole frontend is ready. This one stacks like any
 *   window, gives way as soon as the shell is attached (the window then shows its own loading placeholders),
 *   and does not bring the window to the front if the user has switched to another application meanwhile.
 */
@injectable()
class PebbleElectronMainApplication extends ElectronMainApplication {
    protected override async configureAndShowSplashScreen(mainWindow: BrowserWindow): Promise<BrowserWindow> {
        const options = this.getSplashScreenOptions()!;
        const splash = new BrowserWindow({
            ...await this.determineSplashScreenBounds(mainWindow.getBounds()),
            frame: false, show: false, transparent: true, webPreferences: { backgroundThrottling: false },
        });
        // Whether the splash had the focus and lost it to something else.
        let switchedAway = false;
        splash.on('blur', () => { switchedAway = true; });
        splash.on('focus', () => { switchedAway = false; });
        splash.once('ready-to-show', () => splash.show());
        void splash.loadFile(path.resolve(this.globals.THEIA_APP_PROJECT_PATH, options.content!));

        let done = false;
        const handOff = () => {
            if (done) { return; }
            done = true;
            clearTimeout(timer);
            listener.dispose();
            if (!mainWindow.isDestroyed() && !mainWindow.isVisible()) {
                if (switchedAway) { mainWindow.showInactive(); } else { mainWindow.show(); }
            }
            if (!splash.isDestroyed()) { splash.close(); }
        };
        const listener = TheiaRendererAPI.onApplicationStateChanged(mainWindow.webContents, state => {
            if (state === 'attached_shell' || state === 'initialized_layout' || state === 'ready') { handOff(); }
        });
        const timer = setTimeout(handOff, options.maxDuration ?? 30000);
        return splash;
    }

    /**
     * A file on the command line: Theia would take it as a workspace file. Its folder becomes the workspace
     * and the window opens the file. Folders, workspace files and everything else stay Theia's.
     */
    override async handleMainCommand(options: ElectronMainCommandOptions): Promise<void> {
        const file = !options.claimed && options.file ? await this.plainFile(path.resolve(options.cwd, options.file)) : undefined;
        if (!file) { return super.handleMainCommand(options); }
        const [uri, window] = await Promise.all([
            this.createWindowUri({ [OPEN_FILE_QUERY]: encodeURIComponent(file) }),
            this.reuseOrCreateWindow(this.getLastWindowOptions()),
        ]);
        this.stashLaunchArgs(window, options.launchArgs);
        void window.loadURL(uri.withFragment(encodeURI(path.dirname(file))).toString(true));
    }

    protected async plainFile(candidate: string): Promise<string | undefined> {
        try {
            const real = await fs.realpath(candidate);
            return (await fs.stat(real)).isFile() && !/\.(theia|code)-workspace$/i.test(real) ? real : undefined;
        } catch {
            return undefined;
        }
    }

    /** The backend keeps its compiled code next to that of this process (scripts/pebble-electron-main.js). */
    protected override async getForkOptions(): Promise<ForkOptions> {
        const options = await super.getForkOptions();
        const cache = process.env.PEBBLE_WORKBENCH_COMPILE_CACHE;
        return cache ? { ...options, env: { ...options.env, NODE_COMPILE_CACHE: cache } } : options;
    }

    protected override getDefaultTheiaWindowBounds() {
        const { workArea } = this.getDisplayForNewWindow();
        const width = Math.min(workArea.width, Math.max(Math.round(workArea.width * 2 / 3), 1440));
        const height = Math.min(workArea.height, Math.max(Math.round(workArea.height * 2 / 3), 900));
        return { width, height, x: workArea.x + Math.round((workArea.width - width) / 2), y: workArea.y + Math.round((workArea.height - height) / 2) };
    }
}

/** Electron's own image clipboard: the saved PNG as image/png, which Windows also offers as a bitmap. */
const screenshotClipboard: ScreenshotClipboard = {
    async copyImage(file) {
        const { bytes, width, height } = readScreenshot(String(file));
        if (nativeImage.createFromBuffer(bytes).isEmpty()) { throw new Error(`Not a valid PNG image: ${file}`); }
        await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(bytes)], { type: 'image/png' }) })]);
        return { width, height };
    },
};

/** The file that the installer puts next to the app (electron-builder.yml); a development build has none. */
const licenses: LicensesFile = {
    async open() {
        if (!app.isPackaged) {
            return 'This development build has no license file. An installed copy has THIRD-PARTY-NOTICES.txt in its resources folder.';
        }
        const file = path.join(process.resourcesPath, 'THIRD-PARTY-NOTICES.txt');
        const problem = await shell.openPath(file);
        return problem ? `The license file could not be opened (${problem.trim()}). It is ${file}` : undefined;
    },
};

export default new ContainerModule((bind, _unbind, _isBound, rebind) => {
    rebind(ElectronMainApplication).to(PebbleElectronMainApplication).inSingletonScope();
    bind(ElectronConnectionHandler).toConstantValue(new RpcConnectionHandler<object>(SCREENSHOT_CLIPBOARD_PATH, () => screenshotClipboard));
    bind(ElectronConnectionHandler).toConstantValue(new RpcConnectionHandler<object>(LICENSES_PATH, () => licenses));
    bind(PebbleElectronMainContribution).toSelf().inSingletonScope();
    bind(ElectronMainApplicationContribution).toService(PebbleElectronMainContribution);
    bind(ElectronConnectionHandler).toConstantValue(new RpcConnectionHandler<object>(APP_SETTINGS_WINDOW_PATH, client => {
        const settings = new AppSettingsWindowImpl();
        client.onDidCloseConnection(() => settings.close());
        return settings;
    }));
    bind(PebbleAppUpdater).toSelf().inSingletonScope();
    bind(ElectronMainApplicationContribution).toService(PebbleAppUpdater);
    // Every window is a client of the one updater; it sees only the actions, not the client list.
    bind(ElectronConnectionHandler).toDynamicValue(ctx => new RpcConnectionHandler<AppUpdaterClient>(APP_UPDATER_PATH, client => {
        const updater = ctx.container.get(PebbleAppUpdater);
        updater.connect(client);
        client.onDidCloseConnection(() => updater.disconnect(client));
        const api: AppUpdater = {
            configure: settings => updater.configure(settings), status: () => updater.status(), check: () => updater.check(),
            download: () => updater.download(), restart: () => updater.restart(),
        };
        return api;
    })).inSingletonScope();
});
