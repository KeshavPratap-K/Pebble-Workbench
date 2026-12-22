import type { Event } from '@theia/core/lib/common/event';
import type { UpdateChannel, UpdateMode, UpdateStatus } from '@pebble-workbench/core/lib/app-update';

export type { UpdateChannel, UpdateMode, UpdateStatus };

/** Electron main process service: the in-app updater. One per app; every window is a client. */
export const APP_UPDATER_PATH = '/services/pebble-app-updater';

export interface AppUpdaterSettings {
    mode: UpdateMode;
    channel: UpdateChannel;
    /** Theia's `http.proxy`; empty: the system's proxy settings. */
    proxy: string;
}

export interface AppUpdater {
    /** Each window sends the user's settings when it starts and when they change; the first call starts the automatic checks. */
    configure(settings: AppUpdaterSettings): Promise<UpdateStatus>;
    status(): Promise<UpdateStatus>;
    /** Resolves when the check has ended. */
    check(): Promise<UpdateStatus>;
    download(): Promise<UpdateStatus>;
    /** Quits the app like File > Exit (each window may still refuse); the installer runs once the app has quit, then the new version starts. */
    restart(): Promise<boolean>;
}

export interface AppUpdaterClient {
    onStatus(status: UpdateStatus): void;
}

/** The frontend's latest status from the updater, for the About dialog; bound in the desktop app only. */
export const UpdateStatusSource = Symbol('UpdateStatusSource');
export interface UpdateStatusSource {
    readonly status: UpdateStatus | undefined;
    readonly onDidChange: Event<void>;
}

/** Electron main process service: opens the bundled license texts. */
export const LICENSES_PATH = '/services/pebble-licenses';
export interface LicensesFile {
    /** Opens THIRD-PARTY-NOTICES.txt in the default text editor. Otherwise returns a sentence that says why not and where the file is. */
    open(): Promise<string | undefined>;
}
/** The window's proxy to it, for the About dialog; bound in the desktop app only. */
export const LicensesFile = Symbol('LicensesFile');
