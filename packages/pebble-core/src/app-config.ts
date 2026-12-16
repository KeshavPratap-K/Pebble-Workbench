import { randomUUID } from 'node:crypto';
import { startPebbleUserProcess } from './wsl.js';

/**
 * Phone-side app settings ("configuration") against the running emulator's pypkjs, over the same
 * phonesim WebSocket messages as `pebble emu-app-config` (pebble-tool 5.3.0, pypkjs 3.1.0). That
 * command itself is not used: it opens the desktop browser and waits for the answer on an HTTP server
 * bound to all interfaces. Here nothing listens; the caller shows the page and returns its answer.
 * URLs and responses are data: they can hold credentials and are never logged.
 */

/** Where pages return to, as in the phone app; appended to the page URL as `return_to` (pebble-tool's convention). */
const RETURN_TO = 'pebblejs://close#';
const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const CONFIG = 0x0a, APP_LOG = 0x02, PERMISSION = 0x0f;
const APP_RUN_STATE = 0x34;

/** The app a Run installed, read from its package.json at that moment. */
export interface InstalledApp {
    uuid: string;
    name: string;
    watchface: boolean;
    /** Declares the "configurable" capability (or a configPage), as the phone app requires for its settings entry. */
    configurable: boolean;
}

/** A settings page that the running app opened; `id` names this one session. */
export interface AppConfigPage {
    id: string;
    url: string;
    app: InstalledApp;
}

export function readInstalledApp(pebble: Record<string, unknown>, fallbackName: string): InstalledApp | undefined {
    if (typeof pebble.uuid !== 'string' || !UUID_RE.test(pebble.uuid)) { return undefined; }
    const watchapp = pebble.watchapp as { watchface?: unknown } | undefined;
    return {
        uuid: pebble.uuid.toLowerCase(),
        name: typeof pebble.displayName === 'string' && pebble.displayName ? pebble.displayName : fallbackName,
        watchface: watchapp?.watchface === true,
        configurable: (Array.isArray(pebble.capabilities) && pebble.capabilities.includes('configurable')) || typeof pebble.configPage === 'string',
    };
}

/** Adds `return_to` to the query, before any fragment (Clay's page is in the fragment). Refuses anything but http(s). */
export function configPageUrl(url: string): string {
    if (!/^https?:\/\//i.test(url)) {
        throw new Error(`The app opened a "${url.slice(0, Math.max(0, url.indexOf(':'))).slice(0, 20)}" address; only http and https settings pages are shown.`);
    }
    const hash = url.indexOf('#');
    const [page, fragment] = hash < 0 ? [url, ''] : [url.slice(0, hash), url.slice(hash)];
    return `${page}${page.includes('?') ? '&' : '?'}return_to=${encodeURIComponent(RETURN_TO)}${fragment}`;
}

/** The text a page returned by going to pebblejs://close (still percent-encoded, as pebble-tool passes it), or undefined for any other URL. */
export function configPageResponse(url: string): string | undefined {
    const match = /^pebblejs:\/\/close\/?(?:[#?]([\s\S]*))?$/i.exec(url);
    return match ? match[1] ?? '' : undefined;
}

/** pypkjs's port from pebble-tool's state file (internal to pebble-tool 5.3.0, see clearStaleEmulatorState). */
export async function pypkjsPort(platform: string): Promise<number> {
    const r = await startPebbleUserProcess('/usr/bin/cat', ['/tmp/pb-emulator.json'], undefined, { timeoutMs: 30_000 }).result;
    const versions = r.exitCode === 0 ? JSON.parse(r.stdout)[platform] as Record<string, { pypkjs?: { port?: unknown } }> | undefined : undefined;
    const ports = Object.values(versions ?? {}).map(v => v.pypkjs?.port).filter((p): p is number => Number.isInteger(p));
    if (ports.length !== 1) { throw new Error(`The ${platform} emulator's phone simulator (pypkjs) was not found.`); }
    return ports[0];
}

/** One open settings page of one running app. Ends when that app stops or restarts, or pypkjs goes away. */
export class AppConfigSession {
    readonly id = randomUUID();
    url = '';
    protected ended = false;
    protected readonly waiting = new Set<{ test: (data: Buffer) => boolean; resolve: (data: Buffer) => void; reject: (e: Error) => void }>();
    protected watching = false;

    protected constructor(protected readonly socket: WebSocket, readonly app: InstalledApp, protected readonly onEnd: (reason: string) => void) {
        socket.addEventListener('message', e => { if (e.data instanceof ArrayBuffer) { this.onMessage(Buffer.from(e.data)); } });
        socket.addEventListener('close', () => this.end('the emulator stopped'));
        socket.addEventListener('error', () => this.end('the connection to the emulator failed'));
    }

    /**
     * Asks the running app for its settings page (showConfiguration) and waits for its URL.
     * `signal` abandons the attempt. `onEnd` is called once, unless close() ended the session.
     */
    static async open(port: number, app: InstalledApp, onEnd: (reason: string) => void, signal: AbortSignal, timeoutMs = 20_000): Promise<AppConfigSession> {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/`);
        socket.binaryType = 'arraybuffer';
        const session = new AppConfigSession(socket, app, onEnd);
        const abort = () => session.end('the emulator session ended');
        signal.addEventListener('abort', abort, { once: true });
        try {
            if (signal.aborted) { throw new Error('The emulator session ended.'); }
            await new Promise<void>((resolve, reject) => {
                socket.addEventListener('open', () => resolve());
                socket.addEventListener('close', () => reject(new Error('Could not connect to the emulator\'s phone simulator (pypkjs).')));
            });
            // Right after an install the watch is still starting the app.
            for (let attempt = 0; !await session.appIsRunning(); attempt++) {
                if (attempt === 10) { throw new Error(`${app.name} is not the app running on the watch. Open it there, or run it again.`); }
                await new Promise(r => setTimeout(r, 500));
            }
            session.watching = true;
            const answer = session.next(m => (m[0] === CONFIG && m[1] === 0x01) || (m[0] === APP_LOG && m.subarray(1).toString().startsWith('No JS found')), timeoutMs,
                `${app.name} did not open a settings page within ${timeoutMs / 1000} s. Its phone-side JavaScript must handle showConfiguration and call Pebble.openURL (Clay does both).`);
            socket.send(Uint8Array.of(CONFIG, 0x01));
            const message = await answer;
            if (message[0] === APP_LOG) { throw new Error(`${app.name} has no phone-side JavaScript running, so it has no settings page.`); }
            session.url = configPageUrl(message.subarray(6, 6 + message.readUInt32BE(2)).toString('utf8'));
            return session;
        } catch (e) {
            session.close();
            throw e;
        } finally {
            signal.removeEventListener('abort', abort);
        }
    }

    /**
     * Delivers what the page returned; undefined or empty is a cancel, which pypkjs reports as
     * webviewclosed with an empty response (as for `pebble emu-app-config`). Always ends the session.
     */
    async respond(response: string | undefined): Promise<void> {
        try {
            if (this.ended || !await this.appIsRunning()) { throw new Error(`${this.app.name} is no longer running on the watch, so nothing was sent to it.`); }
            const data = Buffer.from(response ?? '', 'utf8');
            const header = Buffer.from([CONFIG, data.length > 0 ? 0x02 : 0x03, 0, 0, 0, 0]);
            header.writeUInt32BE(data.length, 2);
            this.socket.send(new Uint8Array(data.length > 0 ? Buffer.concat([header, data]) : header.subarray(0, 2)));
            // pypkjs handles messages in order, so an answer to this question means it has the response.
            await this.runningApp();
        } finally {
            this.close();
        }
    }

    /** Drops the session without telling the app anything. */
    close(): void {
        this.watching = false;
        this.end('');
    }

    protected end(reason: string): void {
        if (this.ended) { return; }
        this.ended = true;
        this.waiting.forEach(w => w.reject(new Error(reason ? `The settings page was closed: ${reason}.` : 'The settings page was closed.')));
        this.waiting.clear();
        this.socket.close();
        if (reason && this.watching) { this.onEnd(reason); }
    }

    protected onMessage(message: Buffer): void {
        for (const w of [...this.waiting]) {
            if (w.test(message)) { this.waiting.delete(w); w.resolve(message); }
        }
        // Watch traffic (0x00 from the watch): Pebble protocol, length and endpoint as big-endian shorts.
        if (this.watching && message[0] === 0x00 && message.length >= 22 && message.readUInt16BE(3) === APP_RUN_STATE && (message[5] === 0x01 || message[5] === 0x02)) {
            // A start is a restart (a new JavaScript instance) or another app taking over: neither may get this page's answer.
            const uuid = message.subarray(6, 22).toString('hex');
            if (message[5] === 0x01 || uuid === this.app.uuid.replace(/-/g, '')) { this.end(`${this.app.name} stopped on the watch`); }
        }
    }

    protected next(test: (data: Buffer) => boolean, timeoutMs: number, timeoutMessage: string): Promise<Buffer> {
        if (this.ended) { return Promise.reject(new Error('The settings page was closed.')); }
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => { this.waiting.delete(waiter); reject(new Error(timeoutMessage)); }, timeoutMs);
            const waiter = { test, resolve: (data: Buffer) => { clearTimeout(timer); resolve(data); }, reject: (e: Error) => { clearTimeout(timer); reject(e); } };
            this.waiting.add(waiter);
        });
    }

    /** UUID of the app on the watch. pypkjs answers it to a permission question, which without a "state" changes nothing. */
    protected async runningApp(): Promise<string | undefined> {
        const answer = this.next(m => m[0] === PERMISSION, 10_000, 'The emulator\'s phone simulator (pypkjs) did not answer.');
        this.socket.send(new Uint8Array(Buffer.concat([Buffer.from([PERMISSION]), Buffer.from(JSON.stringify({ permission: 'WatchMicrophone' }))])));
        const message = await answer;
        return message[1] === 0x00 ? String(JSON.parse(message.subarray(2).toString('utf8')).uuid).toLowerCase() : undefined;
    }

    protected async appIsRunning(): Promise<boolean> {
        return await this.runningApp() === this.app.uuid;
    }
}
