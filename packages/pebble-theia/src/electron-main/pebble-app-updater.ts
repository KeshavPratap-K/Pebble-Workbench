import * as fs from 'fs';
import * as path from 'path';
import { injectable } from '@theia/core/shared/inversify';
import { ElectronMainApplicationContribution } from '@theia/core/lib/electron-main/electron-main-application';
import { app, session } from '@theia/core/electron-shared/electron';
import { UpdateController, UpdateStatus, UpdaterBackend } from '@pebble-workbench/core/lib/app-update';
import { AppUpdater, AppUpdaterClient, AppUpdaterSettings } from '../common/update-protocol.js';

/** electron-updater's own network session (its NET_SESSION_NAME), where the IDE's proxy is set. */
const UPDATER_SESSION = 'electron-updater';
/** A quit that has not happened by then was refused by a window: a later quit installs without starting the app again. */
const QUIT_GRACE_MS = 60_000;
/** The files of the installed Linux package (its name is in electron-builder.yml). */
const DPKG_FILES = '/var/lib/dpkg/info/pebble-workbench.list';

/**
 * Where the update feed is: `app-update.yml` in the resources, which electron-builder writes only when
 * `publish` is configured. Updates run only in an installed build: packaged, with that file, and on Windows with the
 * NSIS uninstaller next to the executable, on Linux with the executable in the list of files that dpkg installed
 * (not an unpacked or portable copy, not `npm start`, not the smoke tests).
 */
export function updateFeed(): { file: string; text: string } | undefined {
    if (!app.isPackaged) { return undefined; }
    const file = path.join(process.resourcesPath, 'app-update.yml');
    try {
        const installed = process.platform === 'linux'
            ? fs.readFileSync(DPKG_FILES, 'utf8').split('\n').includes(process.execPath)
            : fs.readdirSync(path.dirname(process.execPath)).some(name => /^Uninstall .+\.exe$/i.test(name));
        return installed ? { file, text: fs.readFileSync(file, 'utf8') } : undefined;
    } catch {
        return undefined;
    }
}

/** The GitHub release page of a version, for a `github` feed; other feeds have none. */
export function releaseNotesUrl(feedText: string, version: string | undefined): string | undefined {
    const field = (name: string) => new RegExp(`^${name}:\\s*['"]?([\\w.-]+)['"]?\\s*$`, 'm').exec(feedText)?.[1];
    if (field('provider') !== 'github') { return undefined; }
    const owner = field('owner'), repo = field('repo');
    if (!owner || !repo) { return undefined; }
    const base = `https://github.com/${owner}/${repo}/releases`;
    return version ? `${base}/tag/v${version}` : base;
}

/**
 * The in-app updater of the Electron main process: electron-updater's autoUpdater behind UpdateController,
 * served to every window. Without a feed (see `updateFeed`) electron-updater is not even loaded and the
 * status stays `disabled`.
 */
@injectable()
export class PebbleAppUpdater implements AppUpdater, ElectronMainApplicationContribution {
    protected readonly clients = new Set<AppUpdaterClient>();
    protected controller: UpdateController | undefined;
    protected relaunch = false;
    protected relaunchTimer: ReturnType<typeof setTimeout> | undefined;
    protected proxy: string | undefined;

    protected get updates(): UpdateController {
        if (!this.controller) {
            const feed = updateFeed();
            let backend: UpdaterBackend | undefined;
            if (feed) {
                // eslint-disable-next-line @typescript-eslint/no-require-imports
                const { autoUpdater } = require('electron-updater') as typeof import('electron-updater');
                // Its own logger writes every step; failures are logged once by the controller.
                autoUpdater.logger = null;
                backend = autoUpdater;
            }
            this.controller = new UpdateController({
                // electron-updater would install a .deb as root, through pkexec or sudo. The app never asks for that.
                backend, notifyOnly: process.platform === 'linux', currentVersion: app.getVersion(),
                releaseNotesUrl: version => feed ? releaseNotesUrl(feed.text, version) : undefined,
                log: line => console.warn(`[pebble-updater] ${line}`),
            });
            this.controller.onChange(status => this.clients.forEach(c => { try { c.onStatus(status); } catch { /* a closing window */ } }));
            if (backend) {
                app.on('will-quit', () => clearTimeout(this.relaunchTimer));
                // All windows have closed (and stopped their emulators, as on every quit): now the installer may run.
                // This listener comes before electron-updater's own install-on-quit, which then sees the install and does nothing.
                app.once('quit', () => { if (this.relaunch) { this.updates.install(); } });
            }
        }
        return this.controller;
    }

    onStart(): void {
        // Creates the controller (and, with a feed, the quit hook) early; the checks start with the first window's settings.
        void this.updates;
    }

    onStop(): void {
        this.controller?.dispose();
    }

    connect(client: AppUpdaterClient): void { this.clients.add(client); }
    disconnect(client: AppUpdaterClient): void { this.clients.delete(client); }

    async configure(settings: AppUpdaterSettings): Promise<UpdateStatus> {
        const updates = this.updates;
        if (updates.current.state !== 'disabled') { await this.setProxy(settings.proxy); }
        return updates.configure(settings);
    }

    async status(): Promise<UpdateStatus> { return this.updates.current; }
    check(): Promise<UpdateStatus> { return this.updates.check(true); }
    async download(): Promise<UpdateStatus> { return this.updates.download(); }

    async restart(): Promise<boolean> {
        if (this.updates.current.state !== 'ready') { return false; }
        this.relaunch = true;
        clearTimeout(this.relaunchTimer);
        this.relaunchTimer = setTimeout(() => { this.relaunch = false; }, QUIT_GRACE_MS);
        app.quit();
        return true;
    }

    /** Theia's `http.proxy` for the update requests; without one, the system's settings. Proxy sign-in is not supported. */
    protected async setProxy(proxy: string): Promise<void> {
        const value = proxy.trim();
        if (value === this.proxy) { return; }
        this.proxy = value;
        try {
            const updater = session.fromPartition(UPDATER_SESSION, { cache: false });
            await updater.setProxy(value ? { proxyRules: value } : { mode: 'system' });
        } catch (e) {
            console.warn(`[pebble-updater] The proxy was not applied: ${(e as Error).message}`);
        }
    }
}
