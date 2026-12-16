import { BrowserWindow, Event as ElectronEvent, Session, WebContentsView, screen, session } from '@theia/core/electron-shared/electron';
import { AppConfigPage, configPageResponse } from '@pebble-workbench/core';
import { AppSettingsResult, AppSettingsTheme, AppSettingsWindow, WindowBounds } from '../common/app-settings-protocol.js';

const DEFAULT_SIZE = { width: 400, height: 700 };
const MIN_SIZE = { width: 320, height: 400 };
const TITLE_HEIGHT = 36;
const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const COLOR_RE = /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%/]+\))$/i;
const FALLBACK: AppSettingsTheme = { background: '#1E2025', foreground: '#E6E8EB', muted: '#9AA0AA', border: '#34373E', accent: '#FA2545', button: '#33363D', buttonText: '#E6E8EB' };

/** Links of our own title bar; they never load, the click is handled in will-navigate. */
const RETRY = 'pebble-window://retry/', BACK = 'pebble-window://back/';

const hardened = new WeakSet<Session>();

/**
 * Shows the settings page of the app running in the emulator, as the phone app does. The window is
 * owned by the IDE window (above it, not above other applications) and not modal. Two separate web
 * contents: our title bar, and the developer's page in a sandboxed view with its own storage, no
 * preload and no permissions. The page ends by going to pebblejs://close#<response>.
 * One instance per frontend connection; a reload or close of the IDE window closes the connection.
 */
export class AppSettingsWindowImpl implements AppSettingsWindow {
    protected current: { id: string; window: BrowserWindow; setTheme(theme: AppSettingsTheme): void } | undefined;

    async focus(): Promise<boolean> {
        this.current?.window.focus();
        return !!this.current;
    }

    async close(id?: string): Promise<void> {
        if (this.current && (id === undefined || this.current.id === id)) { this.current.window.destroy(); }
    }

    async setTheme(theme: AppSettingsTheme): Promise<void> { this.current?.setTheme(theme); }

    async open(page: AppConfigPage, requestedTheme: AppSettingsTheme, bounds?: WindowBounds): Promise<AppSettingsResult> {
        if (!UUID_RE.test(page.app.uuid) || !/^https?:\/\//i.test(page.url)) { throw new Error('Invalid settings page.'); }
        await this.close();
        const parent = this.ideWindow();
        const theme = cleanTheme(requestedTheme);
        const placed = placeWindow(parent, bounds);
        const window = new BrowserWindow({
            ...placed, minWidth: MIN_SIZE.width, minHeight: MIN_SIZE.height,
            parent, modal: false, show: false, minimizable: false, maximizable: false, fullscreenable: false,
            title: `${page.app.name} Settings`, backgroundColor: theme.background,
            titleBarStyle: 'hidden', titleBarOverlay: overlay(theme),
            webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false },
        });
        window.removeMenu();
        const view = new WebContentsView({
            webPreferences: {
                sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, safeDialogs: true, spellcheck: false,
                // As on a phone, a page keeps its own storage between openings; apps do not share it.
                session: pageSession(page.app.uuid),
            },
        });
        const contents = view.webContents;
        let response: string | undefined;
        // On Windows, Electron 44.9.1 makes a window with a hidden title bar a few pixels larger than asked, so
        // saving getBounds() as it is would grow the window at every opening: remember what was asked, or what
        // has to be asked to get the size the user chose.
        window.setBounds(placed);
        const actual = window.getBounds();
        let lastBounds = placed;
        const remember = () => {
            const now = window.getBounds();
            lastBounds = {
                x: placed.x + now.x - actual.x, y: placed.y + now.y - actual.y,
                width: placed.width + now.width - actual.width, height: placed.height + now.height - actual.height,
            };
        };

        // ----- Our title bar
        const chrome = (script: string) => { if (!window.isDestroyed()) { window.webContents.executeJavaScript(script).catch(() => undefined); } };
        const update = (state: { loading?: boolean; error?: string }) => {
            const host = /^https?:\/\/([^/?#]+)/i.exec(contents.getURL() || page.url)?.[1] ?? '';
            view.setVisible(!state.error);
            chrome(`show(${JSON.stringify({ loading: false, error: '', ...state, host, back: contents.navigationHistory.canGoBack() })})`);
        };
        const load = () => { update({ loading: true }); contents.loadURL(page.url).catch(() => undefined /* did-fail-load reports it */); };
        window.webContents.on('will-navigate', event => {
            // Theia already prevents every navigation of this web contents.
            event.preventDefault();
            if (event.url === RETRY) { load(); }
            if (event.url === BACK) { contents.navigationHistory.goBack(); }
        });
        window.webContents.on('page-title-updated', event => event.preventDefault());

        // ----- The page: untrusted web content
        // Theia blocks all navigation and opens links in the system browser; this view replaces both rules with its own.
        contents.removeAllListeners('will-navigate');
        const guard = (event: ElectronEvent<{ url: string; isMainFrame: boolean }>) => {
            const answer = configPageResponse(event.url);
            if (answer !== undefined) {
                event.preventDefault();
                response = answer;
                setImmediate(() => { if (!window.isDestroyed()) { window.close(); } });
            } else if (!(event.isMainFrame ? /^https?:/i : /^(https?|data|blob|about):/i).test(event.url)) {
                event.preventDefault();
            }
        };
        contents.on('will-frame-navigate', guard);
        contents.on('will-redirect', guard);
        // A phone's web view has one page: a pop-up the user asked for opens in place, with Back to return.
        contents.setWindowOpenHandler(({ url }) => {
            if (/^https?:/i.test(url)) { setImmediate(() => { if (!contents.isDestroyed()) { contents.loadURL(url).catch(() => undefined); } }); }
            return { action: 'deny' };
        });
        contents.on('will-prevent-unload', event => event.preventDefault()); // a page cannot keep the window open
        contents.on('select-client-certificate', (event, _url, _list, callback) => { event.preventDefault(); (callback as () => void)(); });
        contents.on('did-start-loading', () => update({ loading: true }));
        contents.on('did-stop-loading', () => { if (!failed) { update({}); } });
        let failed = false;
        contents.on('did-start-navigation', details => { if (details.isMainFrame) { failed = false; } });
        contents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
            if (!isMainFrame || code === -3 /* aborted, for example by a newer navigation */) { return; }
            failed = true;
            update({ error: `The settings page could not be loaded (${description || code}). It may need an internet connection.` });
        });
        contents.on('render-process-gone', () => { failed = true; update({ error: 'The settings page stopped working.' }); });

        // ----- Window
        const layout = () => {
            const [width, height] = window.getContentSize();
            view.setBounds({ x: 0, y: TITLE_HEIGHT, width, height: Math.max(0, height - TITLE_HEIGHT) });
        };
        window.contentView.addChildView(view);
        layout();
        window.on('resize', layout);
        window.on('focus', () => contents.focus());
        window.on('resized', remember);
        window.on('moved', remember);
        window.on('close', remember);
        const current = this.current = {
            id: page.id, window,
            setTheme: (next: AppSettingsTheme) => {
                const clean = cleanTheme(next);
                window.setTitleBarOverlay(overlay(clean));
                window.setBackgroundColor(clean.background);
                chrome(`theme(${JSON.stringify(clean)})`);
            },
        };
        const closed = new Promise<AppSettingsResult>(resolve => window.once('closed', () => {
            if (this.current === current) { this.current = undefined; }
            if (!contents.isDestroyed()) { contents.close(); }
            resolve({ response, bounds: lastBounds });
        }));
        await window.webContents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(titleBarHtml(page, theme))}`).catch(() => undefined);
        if (!window.isDestroyed()) {
            window.show();
            load();
        }
        return closed;
    }

    /** The IDE window that asked: the focused one, since a user just clicked in it, else the first. */
    protected ideWindow(): BrowserWindow {
        const windows = BrowserWindow.getAllWindows().filter(w => /\/index\.html/i.test(w.webContents.getURL()));
        const window = windows.find(w => w.isFocused()) ?? windows[0];
        if (!window) { throw new Error('No Pebble Workbench window is open.'); }
        return window;
    }
}

/** The page's own storage, with every permission, device and download refused. */
function pageSession(uuid: string): Session {
    const result = session.fromPartition(`persist:pebble-config-${uuid}`);
    if (!hardened.has(result)) {
        hardened.add(result);
        result.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
        result.setPermissionCheckHandler(() => false);
        result.setDevicePermissionHandler(() => false);
        result.setDisplayMediaRequestHandler((_request, callback) => callback({}));
        result.on('will-download', event => event.preventDefault());
        // An ordinary Chrome user agent, without the names and versions of Electron and this app.
        result.setUserAgent(result.getUserAgent().replace(/(like Gecko\)).*?(Chrome\/\S+).*?(Safari\/\S+)/, '$1 $2 $3'));
    }
    return result;
}

/** Remembered bounds if they are still on a screen, else the default size centred on the IDE window. */
function placeWindow(parent: BrowserWindow, saved?: WindowBounds): WindowBounds {
    if (saved && [saved.x, saved.y, saved.width, saved.height].every(Number.isFinite)) {
        const area = screen.getDisplayMatching(saved).workArea;
        const width = Math.min(Math.max(Math.round(saved.width), MIN_SIZE.width), area.width);
        const height = Math.min(Math.max(Math.round(saved.height), MIN_SIZE.height), area.height);
        return {
            x: Math.min(Math.max(Math.round(saved.x), area.x), area.x + area.width - width),
            y: Math.min(Math.max(Math.round(saved.y), area.y), area.y + area.height - height), width, height,
        };
    }
    const ide = parent.getBounds(), area = screen.getDisplayMatching(ide).workArea;
    const height = Math.min(DEFAULT_SIZE.height, area.height);
    return {
        x: Math.round(ide.x + (ide.width - DEFAULT_SIZE.width) / 2),
        y: Math.max(area.y, Math.min(Math.round(ide.y + (ide.height - height) / 2), area.y + area.height - height)),
        width: DEFAULT_SIZE.width, height,
    };
}

function cleanTheme(theme: AppSettingsTheme): AppSettingsTheme {
    const result = { ...FALLBACK };
    for (const key of Object.keys(FALLBACK) as (keyof AppSettingsTheme)[]) {
        const value = String(theme?.[key] ?? '').trim();
        if (COLOR_RE.test(value)) { result[key] = value; }
    }
    return result;
}

const overlay = (theme: AppSettingsTheme) => ({ color: theme.background, symbolColor: theme.foreground, height: TITLE_HEIGHT - 1 });

/** Our title bar, and the message shown instead of a page that failed. Fixed text only; page data is set as textContent. */
function titleBarHtml(page: AppConfigPage, theme: AppSettingsTheme): string {
    const kind = page.app.watchface ? 'Watchface settings' : 'App settings';
    const data = JSON.stringify({ name: page.app.name, kind }).replace(/</g, '\\u003c');
    return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>
html, body { margin: 0; height: 100%; overflow: hidden; background: var(--background); color: var(--foreground); font: 13px/1.5 'Segoe UI', system-ui, sans-serif; user-select: none; }
header { position: relative; display: flex; align-items: center; gap: 8px; height: ${TITLE_HEIGHT}px; box-sizing: border-box; padding: 0 56px 0 12px; border-bottom: 1px solid var(--border); -webkit-app-region: drag; }
header > * { flex: none; }
svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.2; stroke-linecap: round; stroke-linejoin: round; }
#name { flex: 0 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
#host { flex: 1 1 0; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted); font-size: 11px; }
a { color: inherit; text-decoration: none; -webkit-app-region: no-drag; }
#back { display: none; align-items: center; justify-content: center; width: 24px; height: 24px; margin-left: -4px; border-radius: 5px; }
#back:hover { background: var(--button); }
a:focus-visible { outline: 2px solid var(--accent); outline-offset: -1px; }
#progress { position: absolute; left: 0; bottom: -1px; width: 30%; height: 2px; background: var(--accent); visibility: hidden; }
.loading #progress { visibility: visible; animation: slide 1.2s ease-in-out infinite; }
@keyframes slide { from { left: -30%; } to { left: 100%; } }
@media (prefers-reduced-motion: reduce) { .loading #progress { animation: none; width: 100%; } }
main { display: none; flex-direction: column; align-items: center; justify-content: center; gap: 16px; height: calc(100% - ${TITLE_HEIGHT}px); padding: 0 24px; box-sizing: border-box; text-align: center; color: var(--muted); }
main a { padding: 4px 12px; border-radius: 7px; background: var(--button); color: var(--buttonText); }
</style></head><body>
<header><a id="back" href="${BACK}" title="Back" aria-label="Back"><svg viewBox="0 0 16 16"><path d="M7 3.5 2.5 8 7 12.5M2.5 8h11"/></svg></a>
<span id="name"></span><span id="host"></span><span id="progress"></span></header>
<main role="alert"><span id="error"></span><a href="${RETRY}">Try again</a></main>
<script>
const $ = id => document.getElementById(id);
function theme(t) { for (const k in t) { document.documentElement.style.setProperty('--' + k, t[k]); } }
function show(s) {
  document.body.classList.toggle('loading', s.loading);
  $('back').style.display = s.back ? 'flex' : 'none';
  $('host').textContent = $('host').title = s.host;
  $('error').textContent = s.error;
  document.querySelector('main').style.display = s.error ? 'flex' : 'none';
}
const app = ${data};
$('name').textContent = app.name; $('name').title = app.kind + ': ' + app.name;
document.title = app.name + ' Settings';
theme(${JSON.stringify(theme)});
</script></body></html>`;
}
