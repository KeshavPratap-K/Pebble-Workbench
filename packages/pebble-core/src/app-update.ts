/**
 * The in-app updater's state machine without Electron: the Electron main
 * process gives it electron-updater's `autoUpdater`, and the unit tests give it a stub. With no updater
 * (a development, unpacked or portable build, or a build without an update feed) it stays `disabled` and
 * never checks.
 */

/** `default`: check and download automatically; `manual`: check only when asked; `none`: never check. */
export type UpdateMode = 'default' | 'manual' | 'none';
/** `alpha` also takes pre-releases. */
export type UpdateChannel = 'stable' | 'alpha';
export const UPDATE_MODES: readonly UpdateMode[] = ['default', 'manual', 'none'];
export const UPDATE_CHANNELS: readonly UpdateChannel[] = ['stable', 'alpha'];
export const DEFAULT_UPDATE_MODE: UpdateMode = 'default';
export const DEFAULT_UPDATE_CHANNEL: UpdateChannel = 'alpha';

export type UpdateState = 'disabled' | 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'error';

export interface UpdateStatus {
    state: UpdateState;
    mode: UpdateMode;
    channel: UpdateChannel;
    /** The running version. */
    currentVersion: string;
    /** The version that is available, downloading or ready. */
    version?: string;
    /** Download progress, 0–100, while `downloading`. */
    percent?: number;
    /** When the last check ended (ms since the epoch), and how. */
    lastCheck?: number;
    lastResult?: 'up-to-date' | 'found' | 'failed';
    /** The release page; undefined when the feed has none. */
    releaseNotesUrl?: string;
}

export interface UpdateSettings {
    mode: UpdateMode;
    channel: UpdateChannel;
}

/** The part of electron-updater's AppUpdater that is used. */
export interface UpdaterBackend {
    autoDownload: boolean;
    allowPrerelease: boolean;
    autoInstallOnAppQuit: boolean;
    on(event: string, listener: (...args: unknown[]) => void): unknown;
    checkForUpdates(): Promise<unknown>;
    downloadUpdate(): Promise<unknown>;
    quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
}

export interface UpdateTimers {
    setTimeout(fn: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
}

export interface UpdateControllerOptions {
    /** Undefined: updates are disabled in this build. */
    backend?: UpdaterBackend;
    currentVersion: string;
    /** The release page of a version, or undefined when the feed has none. */
    releaseNotesUrl?: (version: string | undefined) => string | undefined;
    /** One line per failure; nothing else is logged. */
    log?: (line: string) => void;
    timers?: UpdateTimers;
    now?: () => number;
}

/** First automatic check after the start, then the interval (plan, section 1). */
export const FIRST_CHECK_DELAY_MS = 30_000;
export const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;

const VERSION = (info: unknown): string | undefined => {
    const v = (info as { version?: unknown } | undefined)?.version;
    return typeof v === 'string' ? v : undefined;
};

export class UpdateController {
    protected status: UpdateStatus;
    protected readonly listeners = new Set<(status: UpdateStatus) => void>();
    protected readonly backend: UpdaterBackend | undefined;
    protected readonly timers: UpdateTimers;
    protected readonly now: () => number;
    protected readonly log: (line: string) => void;
    protected timer: unknown;
    protected configured = false;
    /** A user's check, whose result the caller shows (a background check's failure shows nothing). */
    protected explicit: { resolve: (status: UpdateStatus) => void } | undefined;

    constructor(protected readonly options: UpdateControllerOptions) {
        this.backend = options.backend;
        this.timers = options.timers ?? { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: h => clearTimeout(h as ReturnType<typeof setTimeout>) };
        this.now = options.now ?? Date.now;
        this.log = options.log ?? (line => console.warn(line));
        this.status = {
            state: this.backend ? 'idle' : 'disabled', mode: DEFAULT_UPDATE_MODE, channel: DEFAULT_UPDATE_CHANNEL,
            currentVersion: options.currentVersion, releaseNotesUrl: options.releaseNotesUrl?.(undefined),
        };
        const b = this.backend;
        if (!b) { return; }
        b.autoInstallOnAppQuit = true;
        this.apply();
        b.on('checking-for-update', () => this.set({ state: 'checking' }));
        b.on('update-not-available', () => this.finishCheck({ state: 'idle', version: undefined, percent: undefined, lastResult: 'up-to-date' }));
        b.on('update-available', info => {
            const version = VERSION(info);
            // With autoDownload, electron-updater starts the download itself.
            this.finishCheck({ state: b.autoDownload ? 'downloading' : 'available', version, percent: b.autoDownload ? 0 : undefined, lastResult: 'found', releaseNotesUrl: this.notes(version) });
        });
        b.on('download-progress', progress => {
            const percent = Math.max(0, Math.min(100, Math.floor(Number((progress as { percent?: number })?.percent) || 0)));
            this.set({ state: 'downloading', percent });
        });
        b.on('update-downloaded', info => {
            const version = VERSION(info) ?? this.status.version;
            this.set({ state: 'ready', version, percent: undefined, releaseNotesUrl: this.notes(version) });
        });
        b.on('error', (error: unknown) => {
            this.log(`Update ${this.status.state === 'downloading' ? 'download' : 'check'} failed: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
            // A failed download can be retried from `available`; a failed check leaves nothing to do.
            const wasDownloading = this.status.state === 'downloading';
            this.finishCheck({ state: wasDownloading ? 'available' : 'error', percent: undefined, ...(wasDownloading ? {} : { lastResult: 'failed' as const }) });
        });
    }

    get current(): UpdateStatus { return { ...this.status }; }

    onChange(listener: (status: UpdateStatus) => void): { dispose(): void } {
        this.listeners.add(listener);
        return { dispose: () => this.listeners.delete(listener) };
    }

    /** The user's settings; the first call starts the automatic checks (mode `default` only). */
    configure(settings: Partial<UpdateSettings>): UpdateStatus {
        const mode = UPDATE_MODES.includes(settings.mode as UpdateMode) ? settings.mode as UpdateMode : DEFAULT_UPDATE_MODE;
        const channel = UPDATE_CHANNELS.includes(settings.channel as UpdateChannel) ? settings.channel as UpdateChannel : DEFAULT_UPDATE_CHANNEL;
        const first = !this.configured;
        this.configured = true;
        if (first || mode !== this.status.mode || channel !== this.status.channel) {
            this.set({ mode, channel });
            this.apply();
            this.schedule(first ? FIRST_CHECK_DELAY_MS : undefined);
        }
        return this.current;
    }

    /**
     * A check. `explicit` (the user's Check for Updates…) resolves when the check has ended, so the caller can
     * say "up to date"; otherwise it resolves at once. Nothing happens while disabled, in mode `none`, or while a
     * check, a download or a ready update is under way.
     */
    check(explicit = false): Promise<UpdateStatus> {
        const b = this.backend;
        if (!b || this.status.mode === 'none' || ['checking', 'downloading', 'ready'].includes(this.status.state)) { return Promise.resolve(this.current); }
        const done = explicit ? new Promise<UpdateStatus>(resolve => { this.explicit = { resolve }; }) : Promise.resolve(this.current);
        this.set({ state: 'checking' });
        // electron-updater also reports the failure as an `error` event, which is logged once.
        b.checkForUpdates().then(result => {
            // With autoDownload the result carries the download, whose failure (a wrong SHA-512, say) is that same
            // `error` event; unhandled, it would also be an unhandled rejection in the main process.
            (result as { downloadPromise?: Promise<unknown> | null } | null | undefined)?.downloadPromise?.catch(() => undefined);
            // No feed answer at all (it returns null when it decided not to check).
            if ((result === null || result === undefined) && this.status.state === 'checking') { this.finishCheck({ state: 'idle', lastResult: 'failed' }); }
        }, () => {
            if (this.status.state === 'checking') { this.finishCheck({ state: 'error', lastResult: 'failed' }); }
        });
        return done;
    }

    /** Starts the download of an `available` update (mode `manual`, or after a failed download). */
    download(): UpdateStatus {
        const b = this.backend;
        if (!b || this.status.state !== 'available') { return this.current; }
        this.set({ state: 'downloading', percent: 0 });
        b.downloadUpdate().catch(() => undefined);
        return this.current;
    }

    /** Runs the installer of a `ready` update and starts the new version afterwards. The caller quits the app. */
    install(): boolean {
        const b = this.backend;
        if (!b || this.status.state !== 'ready') { return false; }
        b.quitAndInstall(true, true);
        return true;
    }

    dispose(): void {
        if (this.timer !== undefined) { this.timers.clearTimeout(this.timer); }
        this.timer = undefined;
        this.listeners.clear();
    }

    protected apply(): void {
        const b = this.backend;
        if (!b) { return; }
        b.autoDownload = this.status.mode === 'default';
        b.allowPrerelease = this.status.channel === 'alpha';
    }

    /** Automatic checks run in mode `default` only: after `delay`, then every CHECK_INTERVAL_MS. */
    protected schedule(delay?: number): void {
        if (this.timer !== undefined) { this.timers.clearTimeout(this.timer); }
        this.timer = undefined;
        if (!this.backend || this.status.mode !== 'default') { return; }
        this.timer = this.timers.setTimeout(() => {
            this.timer = undefined;
            void this.check();
            this.schedule(CHECK_INTERVAL_MS);
        }, delay ?? CHECK_INTERVAL_MS);
    }

    protected notes(version: string | undefined): string | undefined {
        return this.options.releaseNotesUrl?.(version);
    }

    protected finishCheck(change: Partial<UpdateStatus>): void {
        const checked = this.status.state === 'checking' || change.lastResult !== undefined;
        this.set({ ...change, ...(checked ? { lastCheck: this.now() } : {}) });
        const pending = this.explicit;
        if (pending && checked) { this.explicit = undefined; pending.resolve(this.current); }
    }

    protected set(change: Partial<UpdateStatus>): void {
        this.status = { ...this.status, ...change };
        const snapshot = this.current;
        this.listeners.forEach(l => l(snapshot));
    }
}

/** The IDE's work that a restart would interrupt, in the frontend's terms. */
export interface UpdateBusyState {
    /** PebbleModel.state.operation */
    operation: string;
    /** A Runtime Setup transaction is in flight. */
    setupActive: boolean;
    /** PebbleModel.watch.phase: a watch install or sign-in. */
    watchPhase: string;
}

/** Why Restart to Update has to wait, or undefined when the IDE is idle. Running emulators do not count: quitting stops them. */
export function updateRestartBlocker(busy: UpdateBusyState): string | undefined {
    if (busy.setupActive) { return 'Runtime Setup is running.'; }
    if (busy.operation && busy.operation !== 'none') { return 'A build, run or other Pebble operation is in progress.'; }
    if (busy.watchPhase && busy.watchPhase !== 'idle') { return 'A watch installation is in progress.'; }
    return undefined;
}
