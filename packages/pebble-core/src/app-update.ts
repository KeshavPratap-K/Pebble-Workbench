/**
 * The in-app updater's state machine without Electron: the Electron main
 * process gives it electron-updater's `autoUpdater`, and the unit tests give it a stub. With no updater
 * (a development, unpacked or portable build, or a build without an update feed) it stays `disabled` and
 * never checks.
 */

/** `default`: check and download automatically (a `notifyOnly` build only checks); `manual`: check only when asked; `none`: never check. */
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
    /** The installer's size in bytes, when the feed names it. The download can be smaller: only changed parts are fetched when possible. */
    downloadSize?: number;
    /** The first points of the release notes, shortened, as plain text; undefined when the feed has none. */
    notes?: string[];
    /** The last download of `version` failed; it can be started again. */
    downloadFailed?: boolean;
    /** This build cannot replace itself (the Linux package): it says that there is a new version, and the user installs it. */
    notifyOnly?: boolean;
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
    /** Only check: never download or install anything. */
    notifyOnly?: boolean;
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

/** The size of the installer in electron-updater's UpdateInfo. */
function installerSize(info: unknown): number | undefined {
    const files = (info as { files?: { url?: unknown; size?: unknown }[] } | undefined)?.files;
    if (!Array.isArray(files)) { return undefined; }
    const size = (files.find(f => /\.exe$/i.test(String(f?.url))) ?? files[0])?.size;
    return typeof size === 'number' && size > 0 ? size : undefined;
}

const MAX_NOTES = 4;
const MAX_NOTE_LENGTH = 110;
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** The text outside the tags. Every "<" starts a tag, and one without its ">" is dropped, so none is left before the entities are decoded. */
function withoutTags(html: string): string {
    const [first, ...tags] = html.split('<');
    return first + tags.map(tag => {
        const end = tag.indexOf('>');
        return end < 0 ? '' : (/^br\b/i.test(tag) ? ' ' : '') + tag.slice(end + 1);
    }).join('');
}

function plainText(html: string): string {
    return withoutTags(html)
        .replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]+));/gi, (all, dec?: string, hex?: string, name?: string) => {
            if (name) { return ENTITIES[name.toLowerCase()] ?? all; }
            const code = dec ? Number(dec) : parseInt(hex!, 16);
            return code <= 0x10ffff ? String.fromCodePoint(code) : all;
        }).replace(/\s+/g, ' ').trim();
}

/**
 * The first points of a release's list of changes, each cut to its first sentence: GitHub's feed has the release
 * notes as HTML. Undefined when there is no list. The result is plain text, never markup.
 */
export function shortNotes(releaseNotes: unknown): string[] | undefined {
    if (typeof releaseNotes !== 'string') { return undefined; }
    const items = releaseNotes.split(/<li\b[^>]*>/i).slice(1).map(item => plainText(item.split(/<\/li>|<\/?[uo]l\b/i)[0])).filter(Boolean);
    const notes = items.slice(0, MAX_NOTES).map(item => {
        const sentence = /^.+?[.!?](?=\s)/.exec(item)?.[0] ?? item;
        if (sentence.length <= MAX_NOTE_LENGTH) { return sentence.replace(/\.$/, ''); }
        const cut = sentence.slice(0, MAX_NOTE_LENGTH);
        return `${cut.slice(0, cut.lastIndexOf(' ') > 0 ? cut.lastIndexOf(' ') : undefined).replace(/[\s,;:.(]+$/, '')}…`;
    });
    return notes.length ? notes : undefined;
}

/** What the About dialog says about updates; undefined in a build without them. */
export function updateSummary(status: UpdateStatus | undefined, now = new Date()): { text: string; tone: 'ok' | 'busy' | 'warn' | '' } | undefined {
    if (!status || status.state === 'disabled') { return undefined; }
    const { state, version = 'An update', lastCheck, lastResult, mode } = status;
    if (state === 'ready') { return { text: `${version} is ready: restart to update`, tone: 'ok' }; }
    if (state === 'downloading') { return { text: `Downloading ${version} · ${status.percent ?? 0}%`, tone: 'busy' }; }
    if (state === 'available') { return { text: `${version} is available`, tone: 'warn' }; }
    if (state === 'checking') { return { text: 'Checking for updates…', tone: 'busy' }; }
    if (mode === 'none') { return { text: 'Updates are off', tone: '' }; }
    if (!lastCheck) { return { text: 'Not checked for updates yet', tone: '' }; }
    const at = new Date(lastCheck);
    const when = at.toDateString() === now.toDateString() ? 'today' : at.toLocaleDateString();
    return lastResult === 'failed' ? { text: `Could not check for updates · tried ${when}`, tone: 'warn' } : { text: `Up to date · checked ${when}`, tone: 'ok' };
}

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
            ...(options.notifyOnly ? { notifyOnly: true } : {}),
        };
        const b = this.backend;
        if (!b) { return; }
        b.autoInstallOnAppQuit = !options.notifyOnly;
        this.apply();
        b.on('checking-for-update', () => this.set({ state: 'checking' }));
        b.on('update-not-available', () => this.finishCheck({ state: 'idle', version: undefined, percent: undefined, lastResult: 'up-to-date', downloadSize: undefined, notes: undefined, downloadFailed: undefined }));
        b.on('update-available', info => {
            const version = VERSION(info);
            // With autoDownload, electron-updater starts the download itself.
            this.finishCheck({
                state: b.autoDownload ? 'downloading' : 'available', version, percent: b.autoDownload ? 0 : undefined, lastResult: 'found', releaseNotesUrl: this.notes(version),
                downloadSize: installerSize(info), notes: shortNotes((info as { releaseNotes?: unknown } | undefined)?.releaseNotes), downloadFailed: undefined,
            });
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
            this.finishCheck({ state: wasDownloading ? 'available' : 'error', percent: undefined, ...(wasDownloading ? { downloadFailed: true } : { lastResult: 'failed' as const }) });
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
        if (!b || this.status.notifyOnly || this.status.state !== 'available') { return this.current; }
        this.set({ state: 'downloading', percent: 0, downloadFailed: undefined });
        b.downloadUpdate().catch(() => undefined);
        return this.current;
    }

    /** Runs the installer of a `ready` update and starts the new version afterwards. The caller quits the app. */
    install(): boolean {
        const b = this.backend;
        if (!b || this.status.notifyOnly || this.status.state !== 'ready') { return false; }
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
        b.autoDownload = this.status.mode === 'default' && !this.status.notifyOnly;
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
