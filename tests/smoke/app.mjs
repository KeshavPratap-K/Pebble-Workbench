// Starts the real Electron app on scratch data and drives it through the Chrome DevTools protocol.
// Node's own fetch and WebSocket, no extra dependency. Needs the development bundle (`npm run build`).
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// npm may install Electron under apps/desktop or at the root; its package exports the path to the binary.
const ELECTRON = createRequire(path.join(ROOT, 'apps', 'desktop', 'package.json'))('electron');
const WINDOWS = process.platform === 'win32';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const KEYS = { Enter: 13, Escape: 27, ArrowDown: 40, ArrowUp: 38, ArrowRight: 39, ArrowLeft: 37, Tab: 9, Backspace: 8, Delete: 46, F2: 113 };

/**
 * Rejects when something already listens on the debugging port: the new app could not open it, and the caller would
 * drive the other app instead (another session's test app, for example).
 */
export async function assertPortFree(port) {
    const probe = net.createServer();
    await new Promise((ok, fail) => { probe.once('error', fail); probe.listen({ port, host: '127.0.0.1', exclusive: true }, ok); }).catch(e => {
        throw new Error(e.code === 'EADDRINUSE'
            ? `Debugging port ${port} is already in use, probably by another test app. Nothing was started. Wait until it is free, or close that app if it is yours.`
            : `Debugging port ${port} cannot be used (${e.code ?? e.message}). Nothing was started.`);
    });
    await new Promise(ok => { probe.close(ok); });
}

/**
 * Starts the app with its own profile, config, plugin data and a copy of `source` as the project; resolves when the workbench is ready.
 * Every app gets a free debugging port of its own (`page.port`), so that two can run side by side. With a `port` it fails at once,
 * before anything is started, when that is in use. It never attaches to an app it did not start.
 * `folder`: true opens the project; a path in the project is given on the command line instead (a file opens its folder and the file).
 * `prepare({ project, config })` runs before the start; `log` is a file that receives the app's output; `packaged` starts dist/desktop/win-unpacked (Linux: linux-unpacked), or the unpacked app in the folder it names (production bundle: pebbleService knows only the services listed below).
 * `work`: the `work` folder of an earlier launch that was closed with `close({ keep: true })`; the app starts again with its profile, settings and project.
 * `observe`: a script that runs in every page of the window from its start; the window's size and focus are then left alone, so that startup is measured as it is.
 */
export async function launch({ theme = 'dark', folder = true, port: wanted = 0, width = 1440, height = 900, settings = {}, scale = 1, source, prepare, env = {}, packaged = false, log, work: previous, observe } = {}) {
    if (wanted) { await assertPortFree(wanted); }
    let port = wanted;
    const work = previous ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pebble-ui-'));
    const dir = name => { const d = path.join(work, name); fs.mkdirSync(d, { recursive: true }); return d; };
    const project = path.join(dir('projects'), path.basename(source));
    if (!previous) {
        fs.cpSync(source, project, { recursive: true });
        fs.writeFileSync(path.join(dir('config'), 'settings.json'), JSON.stringify({
            'workbench.colorTheme': `pebble-${theme}`, 'security.workspace.trust.enabled': false, ...settings,
        }, undefined, 2));
    }
    prepare?.({ project, config: dir('config') });
    // The profile of an earlier launch still has that app's id.
    const active = path.join(dir('profile'), 'DevToolsActivePort');
    fs.rmSync(active, { force: true });
    const started = Date.now();
    const app = spawn(packaged ? path.join(packaged === true ? path.join(ROOT, 'dist', 'desktop', WINDOWS ? 'win-unpacked' : 'linux-unpacked') : packaged, WINDOWS ? 'Pebble Workbench.exe' : 'pebble-workbench') : ELECTRON,
        [...(packaged ? [] : [path.join(ROOT, 'apps', 'desktop')]), ...(folder ? [folder === true ? project : path.join(project, folder)] : []), `--remote-debugging-port=${wanted}`, `--user-data-dir=${dir('profile')}`,
            // A window behind the one of another test app is still drawn.
            ...WINDOWS ? ['--disable-features=CalculateNativeWinOcclusion'] : []],
        { detached: !WINDOWS, env: { ...process.env, THEIA_CONFIG_DIR: dir('config'), PEBBLE_WORKBENCH_DATA_DIR: dir('data'), PEBBLE_WORKBENCH_SKILL_HOME: dir('home'), ...env }, stdio: log ? ['ignore', fs.openSync(log, 'a'), fs.openSync(log, 'a')] : 'ignore' });

    const poll = async (what, fn, ms) => {
        for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) {
            const v = await Promise.resolve().then(fn).catch(() => undefined);
            if (v) { return v; }
        }
        throw new Error(`timed out waiting for ${what}`);
    };
    const kill = () => { if (WINDOWS) { spawnSync('taskkill', ['/pid', String(app.pid), '/T', '/F'], { stdio: 'ignore' }); } else { try { process.kill(-app.pid, 'SIGKILL'); } catch { /* it has ended */ } } };
    const json = async page => (await fetch(`http://127.0.0.1:${port}/json${page}`)).json();
    try {
        // Chromium writes the port it took, and its id, into the profile.
        if (!wanted) { port = await poll('the debugging port', () => Number(fs.readFileSync(active, 'utf8').split('\n')[0]), 60000); }
        // Two launches can both find the port free. The app that got it writes its own id into its profile, so an answer
        // with another id comes from somebody else's app.
        const answering = await poll('the debugging port', async () => new URL((await json('/version')).webSocketDebuggerUrl).pathname, 60000);
        await poll('its id', () => fs.readFileSync(active, 'utf8').split('\n')[1]?.trim() === answering, 3000)
            .catch(() => { throw new Error(`Another app took debugging port ${port} while this one started. This one was closed; the other was left alone. Try again when the port is free.`); });
        const target = await poll('the app window', async () =>
            (await json('')).find(t => t.type === 'page' && /index\.html/.test(t.url)), 60000);
        const ws = new WebSocket(target.webSocketDebuggerUrl);
        await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = fail; });
        const pending = new Map();
        let seq = 0;
        ws.onmessage = e => {
            const m = JSON.parse(e.data), p = pending.get(m.id);
            if (p) { pending.delete(m.id); m.error ? p[1](new Error(m.error.message)) : p[0](m.result); }
        };
        ws.onclose = () => pending.forEach(p => p[1](new Error('the app closed')));
        const send = (method, params = {}) => new Promise((ok, fail) => { pending.set(++seq, [ok, fail]); ws.send(JSON.stringify({ id: seq, method, params })); });
        const evaluate = async expression => {
            const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
            if (r.exceptionDetails) { throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text); }
            return r.result.value;
        };
        if (observe) {
            await send('Page.enable');
            await send('Page.addScriptToEvaluateOnNewDocument', { source: observe });
            await evaluate(observe);
        } else {
            await send('Emulation.setFocusEmulationEnabled', { enabled: true });
            await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false });
        }
        const ready = async () => {
            await poll('the workbench', () => evaluate(`!!window.theia?.container && !document.querySelector('.theia-preload') && !!document.querySelector('#theia-statusBar .element')`), 90000);
            await evaluate(`window.pebbleService = name => {
                const keys = [...window.theia.container._bindingDictionary._map.keys()];
                // The production bundle has no class names; these services are recognised by their methods.
                const methods = { CommandRegistry: ['executeCommand', 'registerCommand'], EditorManager: ['getOrCreateByUri', 'getByUri'], WorkspaceService: ['tryGetRoots', 'isMultiRootWorkspaceOpened'], ApplicationShell: ['getAreaFor', 'collapsePanel'],
                    ThemeService: ['setCurrentTheme', 'loadUserTheme'], ProblemManager: ['getProblemStat'], VSXExtensionsContribution: ['installFromVSIX', 'canChangeWorkspaceRecommendation'],
                    PreferenceSchemaService: ['getSchemaProperty', 'getDefaultValue'], PebbleUpdates: ['askOthers', 'openReleaseNotes'], PebbleEnvironment: ['ensureChecked', 'runChecks'], PebbleModel: ['onWatchState', 'updatePlatformChoice'], PebbleVersions: ['updateAll', 'checkAvailable'],
                    PebbleContribution: ['updateBuildMarkers', 'refreshLeftover'], PebbleOpenFolderHandler: ['whereToOpen'], PebbleExtensionsModel: ['pebbleSearchAgain'], PebbleAgents: ['changeSkill', 'loadSkill'], JsonSchemaDataStore: ['hasSchema', 'notifySchemaUpdate'] }[name];
                const id = keys.find(k => k?.name === name || k?.description === name) ?? (methods && keys.find(k => methods.every(m => k?.prototype && m in k.prototype)));
                if (!id) { throw new Error('no service ' + name + ' (is this the development bundle?)'); }
                return window.theia.container.get(id);
            }; true`);
        };
        await ready();

        const rect = (selector, index = 0) => poll(selector, () => evaluate(`(() => {
            const e = [...document.querySelectorAll(${JSON.stringify(selector)})].filter(e => e.getClientRects().length)[${index}];
            if (!e) { return undefined; }
            e.scrollIntoViewIfNeeded();
            const r = e.getBoundingClientRect();
            return { x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, top: r.top, width: r.width, height: r.height };
        })()`), 8000);
        const mouse = (type, p, extra = {}) => send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, ...extra });
        const page = {
            pid: app.pid, port, started, ready,
            work, project, send, evaluate, rect, sleep,
            /** Waits until a reloaded window is usable again. */
            reloaded: async () => { await sleep(4000); await ready(); await sleep(2000); },
            waitFor: (selector, ms = 8000) => poll(selector, () => evaluate(`[...document.querySelectorAll(${JSON.stringify(selector)})].some(e => e.getClientRects().length)`), ms),
            /** Runs a Theia command by its exact id (never by searching the palette). Does not wait: some commands resolve only when their dialog closes. */
            command: async (id, ...args) => {
                await evaluate(`void window.pebbleService('CommandRegistry').executeCommand(${[id, ...args].map(a => JSON.stringify(a)).join(', ')}).catch(e => console.error(e))`);
                await sleep(700);
            },
            message: (kind, text, ...actions) => evaluate(`void window.pebbleService('MessageService').${kind}(${[text, ...actions].map(a => JSON.stringify(a)).join(', ')})`).then(() => sleep(500)),
            openFile: async (name, line = 1, column = 1) => {
                const uri = pathToFileURL(path.join(project, name)).href;
                await evaluate(`(async () => {
                    const URI = window.pebbleService('WorkspaceService').workspace.resource.constructor;
                    await window.pebbleService('EditorManager').open(new URI(${JSON.stringify(uri)}), { selection: { start: { line: ${line - 1}, character: ${column - 1} } } });
                })()`);
                await sleep(700);
            },
            hover: async (selector, index) => { const p = await rect(selector, index); await mouse('mouseMoved', { x: p.x - 3, y: p.y }); await mouse('mouseMoved', p); await sleep(500); },
            click: async (selector, { index, button = 'left', at, modifiers = 0 } = {}) => {
                const point = async () => { const r = await rect(selector, index); return at ? { x: r.left + at[0], y: r.top + at[1] } : r; };
                // Like a hand: arrive, let hover effects settle, then press where the element is now.
                let p = await point();
                await mouse('mouseMoved', { x: p.x - 4, y: p.y }); await mouse('mouseMoved', p); await sleep(250);
                p = await point(); await mouse('mouseMoved', p); await sleep(50);
                for (const type of ['mousePressed', 'mouseReleased']) { await mouse(type, p, { button, clickCount: 1, modifiers }); }
                await sleep(400);
            },
            moveTo: async (x, y) => { await mouse('mouseMoved', { x, y }); await sleep(150); },
            key: async (key, modifiers = 0) => {
                const code = KEYS[key] ?? key.toUpperCase().charCodeAt(0);
                for (const type of ['keyDown', 'keyUp']) {
                    await send('Input.dispatchKeyEvent', { type, key, code: key.length === 1 ? `Key${key.toUpperCase()}` : key, windowsVirtualKeyCode: code, modifiers, ...(type === 'keyDown' && key === 'Enter' ? { text: '\r' } : {}) });
                }
                await sleep(200);
            },
            type: async text => { await send('Input.insertText', { text }); await sleep(400); },
            shot: async (file, clip) => {
                const { data } = await send('Page.captureScreenshot', { format: 'png', ...(clip ? { clip: { scale: 1, ...clip } } : {}) });
                fs.mkdirSync(path.dirname(file), { recursive: true });
                fs.writeFileSync(file, Buffer.from(data, 'base64'));
            },
            /** Closes menus, pickers, dialogs and toasts, so a failed surface does not leak into the next one. */
            reset: async () => {
                for (let i = 0; i < 3; i++) { await page.key('Escape'); }
                await page.command('notifications.commands.clearAll');
                await page.moveTo(700, 4);
            },
            /** 0 once the app has quit by itself; null while it runs and after it was killed. */
            exitCode: () => app.exitCode,
            /** `keep`: leaves the work folder for another launch. */
            close: async ({ keep = false } = {}) => {
                // A dialog about unsaved files can keep the window open and the request unanswered.
                await Promise.race([send('Browser.close').catch(() => undefined), sleep(5000)]);
                for (let i = 0; i < 50 && app.exitCode === null; i++) { await sleep(200); }
                if (app.exitCode === null) { kill(); }
                await sleep(500);
                if (keep) { return; }
                try { fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 }); } catch (e) { console.warn(`left behind: ${work} (${e.code})`); }
            },
        };
        return page;
    } catch (e) {
        kill();
        throw e;
    }
}
