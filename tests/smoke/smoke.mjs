// Desktop smoke test. NEEDS THE PEBBLE-DEV RUNTIME (WSL 2) AND THE DEVELOPMENT BUNDLE (`npm run build`), except for the
// groups start, extensions and agents: they need no Pebble tools, and also run on Linux and with a packaged app.
// It starts the real app on a temporary profile and checks a new project's build and run, the emulator,
// the New Pebble Project window,
// the panels, the Extensions view and the AI panel (against a test registry on this computer), and that the text of every
// control in the main window, the panels and the dialogs is centred (measured in a screenshot at 150 %).
//
//   npm run smoke [-- --out folder] [--only workflow,new-project,updates,start,extensions,agents,text-centring] [--packaged folder of the app]
//
// Without --only, everything but "start" runs. release/test-deb.sh runs the groups without tools on the installed Linux package.
// It refuses to start while an emulator runs. It installs a test app into the Pebble-Dev emulator, so
// that emulator's apps and settings change.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { registry } from '../marketplace-fixtures.mjs';
import { launch } from './app.mjs';
import { measureTextCentring, offCentre } from './text-centring.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const outArg = process.argv.indexOf('--out');
const onlyArg = process.argv.indexOf('--only');
const only = onlyArg > 0 ? process.argv[onlyArg + 1].split(',') : undefined;
const packagedArg = process.argv.indexOf('--packaged');
const packaged = packagedArg > 0 ? process.argv[packagedArg + 1] : false;
const out = path.resolve(outArg > 0 ? process.argv[outArg + 1] : path.join(ROOT, 'dist', 'screenshots', 'smoke'));
const results = [];
// Failure evidence: a screenshot taken the moment a check fails, and the app's own output (`<test>-app.log`).
let current;
const evidence = [];
const check = (name, ok, detail = '') => {
    results.push(!!ok);
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === '' ? '' : ` - ${JSON.stringify(detail)}`}`);
    if (!ok && current) {
        const file = path.join(out, `fail-${results.length}-${name.replace(/[^\w]+/g, '-').slice(0, 60)}.png`);
        evidence.push(current.shot(file).then(() => console.log(`     screenshot: ${file}`), e => console.log(`     no screenshot: ${e.message}`)));
    }
};
const open = async (name, options) => {
    const log = path.join(out, `${name}-app.log`);
    fs.rmSync(log, { force: true });
    current = await launch({ packaged, ...options, log });
    try {
        if (!tools) { current.setup = await leaveSetup(current); }
    } catch (e) { await close(current); throw e; }
    return current;
};
const close = async p => {
    await Promise.allSettled(evidence.splice(0));
    current = undefined;
    await p.close();
};
/** Without the app its registry is closed, too: an open one keeps this script from ending. */
const without = async (server, e) => { await server.close(); throw e; };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (fn, ms = 15000) => {
    for (const end = Date.now() + ms; ;) {
        const v = await fn();
        if (v || Date.now() > end) { return v; }
        await new Promise(r => setTimeout(r, 300));
    }
};
const wsl = (cwd, ...command) => execFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'wsl.exe'),
    ['--distribution', 'Pebble-Dev', '--user', 'pebble', '--cd', cwd, '--exec', ...command], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 });
const emulators = () => wsl('/', '/bin/sh', '-c', 'pgrep -x qemu-pebble || true').trim();

const text = (p, selector) => p.evaluate(`[...document.querySelectorAll(${JSON.stringify(selector)})].filter(e => e.getClientRects().length).map(e => e.textContent.trim())`);
/** Without Pebble tools, Runtime Setup opens at every start, over the window: 'closed' once it was left; 'ready' when this computer has the tools. */
const leaveSetup = async p => {
    const SETUP = '.pebble-runtime-setup';
    const state = await until(() => p.evaluate(`document.querySelector('${SETUP} button.theia-button') ? 'open' : window.pebbleService('PebbleEnvironment').report?.ready ? 'ready' : ''`), 60000);
    if (state !== 'open') { return state; }
    await p.click(`${SETUP} button`, { index: (await text(p, `${SETUP} button`)).indexOf('Set up later') });
    return await until(async () => !(await text(p, SETUP)).length, 5000) ? 'closed' : state;
};
const operation = (p, value, ms) => until(() => p.evaluate(`document.body.dataset.pebbleOperation === ${JSON.stringify(value)}`), ms);
const NOTE = '.theia-notification-list-item';

/** New project, build, run, emulator and panels. */
async function workflow(source) {
    const name = path.basename(source);
    const p = await open('workflow', { source });
    const frame = () => p.evaluate(`(() => { const c = document.querySelector('.pebble-emulator canvas'); return c && c.width ? c.toDataURL() : ''; })()`);
    // The template shows the last button, so a different button has to change the display.
    let button = 'up';
    const live = async () => {
        const before = await frame();
        await p.click(`.pebble-emulator [data-button=${button}]`);
        button = button === 'up' ? 'down' : 'up';
        return !!before && until(async () => { const after = await frame(); return !!after && after !== before; }, 15000);
    };
    try {
        // The toolbar renders after the shell is ready, so wait for it like every other check does.
        const missingTools = () => p.evaluate(`['build', 'run', 'stop'].filter(c => !document.querySelector("#main-toolbar [id='pebble." + c + "']"))`);
        check('the toolbar has Build, Run and Stop', await until(async () => (await missingTools()).length === 0, 30000), await missingTools());
        check('the status bar names the open app', await until(async () => (await text(p, '#theia-statusBar .element')).some(t => t.startsWith('App:')), 30000), await text(p, '#theia-statusBar .element'));

        await p.openFile(`src/c/${name}.c`);
        await p.sleep(3000);
        const built = () => fs.existsSync(path.join(p.project, 'build')) && fs.readdirSync(path.join(p.project, 'build')).some(f => f.endsWith('.pbw'));
        await p.click("#main-toolbar [id='pebble.build']");
        check('Build makes the PBW', await until(built, 150000));
        await operation(p, 'none', 90000);
        check('Build does not start an emulator', emulators() === '', emulators());

        const file = path.join(p.project, 'src', 'c', `${name}.c`), code = fs.readFileSync(file, 'utf8');
        fs.writeFileSync(file, `${code}\nthis is not C;\n`);
        await p.sleep(1500);
        await p.click("#main-toolbar [id='pebble.build']");
        check('a failed build is reported', await until(async () => (await text(p, NOTE)).some(t => /Build failed with [0-9]+ compiler error/.test(t)), 150000), await text(p, NOTE));
        await operation(p, 'none', 90000);
        fs.writeFileSync(file, code);
        await p.command('notifications.commands.clearAll');
        await p.sleep(1500);

        await p.click("#main-toolbar [id='pebble.run']");
        check('Run starts the emulator and shows its display', await until(async () => !!await frame(), 180000));
        await operation(p, 'none', 90000);
        check('one emulator process runs', /^[0-9]+$/.test(emulators()), emulators());
        check('a watch button changes the display', await live());
        const pid = emulators();
        await p.command('notifications.commands.clearAll');
        await p.sleep(1500);
        await p.shot(path.join(out, 'workbench.png'));

        const size = (id, side) => p.evaluate(`(e => e && e.getClientRects().length ? Math.round(e.getBoundingClientRect().${side}) : 0)(document.getElementById(${JSON.stringify(id)}))`);
        const settle = () => p.sleep(800);
        const button_ = (panel, action) => `#theia-${panel}-content-panel [id='pebble.panel.${action}']`;
        for (const [side, command] of [['left', 'core.toggle.left.panel'], ['right', 'core.toggle.right.panel']]) {
            if (await size(`theia-${side}-content-panel`, 'width') < 100) { await p.command(command); await settle(); }
            const start = await size(`theia-${side}-content-panel`, 'width');
            await p.click(button_(side, 'minimize')); await settle();
            const small = await size(`theia-${side}-content-panel`, 'width');
            await p.click(`.theia-app-${side} .lm-TabBar-tab.lm-mod-current, .theia-app-${side} .lm-TabBar-tab`); await settle();
            const again = await size(`theia-${side}-content-panel`, 'width');
            check(`${side} panel: minimize and restore`, start > 150 && small < 100 && again > 150, [start, small, again]);
        }
        check('the emulator keeps running while panels change', emulators() === pid, [pid, emulators()]);

        const bottom = () => size('theia-bottom-content-panel', 'height');
        if (!await bottom()) { await p.command('core.toggle.bottom.panel'); await settle(); }
        const height = await bottom(), window_ = await p.evaluate('innerHeight');
        await p.click(button_('bottom', 'maximize')); await settle();
        check('bottom panel: maximize', await bottom() > window_ * 0.75, [height, await bottom()]);
        await p.click(button_('bottom', 'restore')); await settle();
        check('bottom panel: restore', Math.abs(await bottom() - height) <= 2, [height, await bottom()]);
        await p.click(button_('bottom', 'minimize')); await settle();
        check('bottom panel: minimize', await bottom() === 0, await bottom());

        await p.click("#main-toolbar [id='pebble.stop']");
        check('Stop ends the emulator', await until(() => emulators() === '', 60000), emulators());
        await operation(p, 'none', 30000);
    } finally { await close(p); }
}

/** The app starts, with its sandbox on Linux, opens the folder and quits by itself. */
async function start(source) {
    // No update check: it would ask GitHub.
    const p = await open('start', { source, settings: { 'pebble.update.mode': 'none' } });
    try {
        check('Runtime Setup opens when the Pebble tools are missing, and can wait', ['closed', 'ready'].includes(p.setup), p.setup);
        const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
        const roots = () => p.evaluate(`window.pebbleService('WorkspaceService').tryGetRoots().map(r => r.resource.path.base)`);
        check('the folder on the command line is open', await until(async () => (await roots()).includes(path.basename(source))), await roots());
        await p.openFile('src/c/main.c');
        check('a file opens in the editor', await until(async () => (await text(p, '#theia-main-content-panel .view-lines')).join().includes('main')), await text(p, '#theia-main-content-panel .view-lines'));
        await p.command('core.about');
        check(`About has version ${version}`, await until(async () => (await text(p, '.dialogBlock')).join().includes(version)), await text(p, '.dialogBlock'));
        await p.shot(path.join(out, 'start.png'));
        await p.key('Escape');
        if (process.platform === 'linux') {
            // Every process of the app is in the group of the one that was started. Chromium's sandboxed processes come from
            // a zygote in a PID namespace of its own, so that one has more than one process ID. (Theia opens its main window
            // without a sandbox on every system, so that one renderer has --no-sandbox.)
            const processes = fs.readdirSync('/proc').filter(d => /^\d+$/.test(d)).flatMap(id => {
                try {
                    const group = fs.readFileSync(`/proc/${id}/stat`, 'utf8').replace(/^.*\) /s, '').split(' ')[2];
                    if (Number(group) !== p.pid) { return []; }
                    return [{ args: fs.readFileSync(`/proc/${id}/cmdline`, 'utf8').replaceAll('\0', ' ').trim(), ids: /^NSpid:\s*(.*)$/m.exec(fs.readFileSync(`/proc/${id}/status`, 'utf8'))[1].split(/\s+/).length }];
                } catch { return []; } // it has ended
            });
            const zygotes = processes.filter(q => / --type=zygote( |$)/.test(q.args) && !q.args.includes('--no-zygote-sandbox'));
            check('the sandbox is on', zygotes.some(z => z.ids > 1) && !processes.some(q => !q.args.includes(' --type=renderer ') && q.args.includes('--no-sandbox')), processes);
        }
    } finally { await close(p); }
    check('the app quits by itself', p.exitCode() === 0, p.exitCode());
}

/** File > New Pebble Project / Package / Plugin: both steps, the keyboard, and a C app with PebbleKit JS that opens and builds. */
async function newProjectWindow(source) {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'pebble-smoke-new-'));
    const p = await open('new-project', { source, folder: false });
    const DIALOG = '.pebble-new-project';
    // A File menu item by its label; the menu bar is Theia's own, so it is clicked like any element.
    const fileMenu = async label => {
        await p.click('.lm-MenuBar-item', { index: await p.evaluate(`[...document.querySelectorAll('.lm-MenuBar-item')].findIndex(e => e.textContent.trim() === 'File')`) });
        const index = await until(() => p.evaluate(`(i => i < 0 ? undefined : i)([...document.querySelectorAll('.lm-Menu-item')].filter(e => e.getClientRects().length).findIndex(e => e.textContent.includes(${JSON.stringify(label)})))`), 5000);
        if (index === undefined) { return false; }
        await p.click('.lm-Menu-item', { index });
        return true;
    };
    /** "kind c" on the first step, "details c" on the second. */
    const step = () => p.evaluate(`(d => d && (d.querySelector('.pebble-new-project-kinds') ? 'kind ' : d.querySelector('.pebble-new-project-name') ? 'details ' : '') + d.dataset.kind)(document.querySelector('${DIALOG}'))`);
    const at = (expected, ms = 5000) => until(async () => await step() === expected, ms);
    const press = async label => p.click(`${DIALOG} .pebble-footer .theia-button`, { index: await p.evaluate(`[...document.querySelectorAll('${DIALOG} .pebble-footer .theia-button')].filter(b => b.getClientRects().length).findIndex(b => b.textContent === ${JSON.stringify(label)})`) });
    const closed = () => until(async () => !await p.evaluate(`!!document.querySelector('${DIALOG}')`), 5000);
    const focused = selector => until(() => p.evaluate(`!!document.activeElement?.matches(${JSON.stringify(selector)})`), 3000);
    const field = () => p.evaluate(`document.querySelector('${DIALOG} .pebble-new-project-name')?.value`);
    try {
        await p.evaluate(`window.pebbleService('PebbleNewProject').storage.setData('pebble.newProject.parent', ${JSON.stringify(pathToFileURL(parent).href)})`);
        for (const [label, expected] of [['New Pebble Package...', 'package'], ['New Pebble Plugin...', 'plugin']]) {
            check(`File has ${label}`, await fileMenu(label));
            check(`${label} opens the second step on ${expected}`, await at(`details ${expected}`, 60000), await step());
            await press('Cancel');
            check(`Cancel closes the ${expected} window`, await closed());
        }
        // Alloy does not build in a path with a space, so the window refuses one.
        const spaced = path.join(parent, 'with space');
        fs.mkdirSync(spaced);
        await p.evaluate(`window.pebbleService('PebbleNewProject').storage.setData('pebble.newProject.parent', ${JSON.stringify(pathToFileURL(spaced).href)})`);
        check('File has New Pebble Project... (Alloy)', await fileMenu('New Pebble Project...'));
        await at('kind c', 60000);
        await p.click(`${DIALOG} .pebble-new-project-kind[data-kind='alloy'] input`);
        await press('Next');
        check('Next goes to the details of the chosen kind', await at('details alloy'), await step());
        await p.click(`${DIALOG} .pebble-new-project-name`);
        await p.type('spaced');
        const refused = await until(() => p.evaluate(`!!document.querySelector('${DIALOG} .pebble-new-project-space') && document.querySelector('${DIALOG} .pebble-footer .main').disabled`), 5000);
        check('Alloy in a folder path with a space is refused', refused, await p.evaluate(`document.querySelector('${DIALOG} .pebble-new-project-space')?.textContent`));
        await press('Cancel');
        await closed();
        await p.evaluate(`window.pebbleService('PebbleNewProject').storage.setData('pebble.newProject.parent', ${JSON.stringify(pathToFileURL(parent).href)})`);
        check('File has New Pebble Project...', await fileMenu('New Pebble Project...'));
        check('New Pebble Project asks for the kind, with C selected', await at('kind c', 60000), await step());
        check('the selected kind has the focus', await focused('.pebble-new-project-kind input:checked'));
        await p.key('ArrowDown');
        check('the arrow keys change the kind', await at('kind alloy'), await step());
        await p.key('ArrowUp');
        await p.key('Enter');
        check('Enter goes to the second step', await at('details c'), await step());
        check('the name has the focus', await focused('.pebble-new-project-name'));
        await p.sleep(600);
        await p.key('Enter');
        check('Enter without a name creates nothing', await step() === 'details c' && fs.readdirSync(parent).join() === 'with space', [await step(), fs.readdirSync(parent)]);
        await p.type('wizard-app');
        await p.click(`${DIALOG} input[data-flag='javascript']`);
        await press('Back');
        check('Back goes to the kinds', await at('kind c'), await step());
        await p.sleep(600);
        await press('Next');
        await at('details c');
        check('Back keeps the name and the options', await field() === 'wizard-app' && await p.evaluate(`document.querySelector('${DIALOG} input[data-flag="javascript"]').checked`), await field());
        await p.key('Escape');
        check('Escape closes the window', await closed());
        await fileMenu('New Pebble Project...');
        await at('kind c', 60000);
        await p.key('Enter');
        await at('details c');
        await p.type('wizard-app');
        await p.click(`${DIALOG} input[data-flag='javascript']`);
        await p.click(`${DIALOG} .pebble-new-project-command summary`);
        const command = await p.evaluate(`document.querySelector('${DIALOG} .pebble-new-project-command code').textContent`);
        check('the window shows the exact command', command === 'pebble new-project --c --javascript wizard-app', command);
        await p.click(`${DIALOG} .pebble-new-project-name`);
        await p.key('Enter');
        const project = path.join(parent, 'wizard-app');
        check('Enter creates the project with PebbleKit JS', await until(() => fs.existsSync(path.join(project, 'src', 'pkjs', 'index.js')), 120000));
        // No folder was open, so the new project opens in this window (the open-folder prompt asks only when one is).
        await until(async () => !await p.evaluate(`!!document.querySelector('${DIALOG}')`).catch(() => false), 60000);
        await p.reloaded();
        const roots = () => p.evaluate(`window.pebbleService('WorkspaceService').tryGetRoots().map(r => r.resource.path.base)`);
        check('the new project is open', await until(async () => (await roots()).includes('wizard-app'), 30000), await roots());
        await until(() => p.evaluate(`!!document.querySelector("#main-toolbar [id='pebble.build']")`), 30000);
        await p.click("#main-toolbar [id='pebble.build']");
        check('the new project builds', await until(() => fs.existsSync(path.join(project, 'build', 'wizard-app.pbw')), 150000));
        await operation(p, 'none', 90000);
    } finally {
        await close(p);
        fs.rmSync(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    }
}

/** Search, install and uninstall from a registry on localhost. */
/**
 * The in-app updater's interface. The development build has no update feed, so the main process says `disabled`
 * and nothing may show. Then the window's updater is replaced by a stub and each state is pushed into it.
 */
async function updates(source) {
    const p = await open('updates', { source });
    const ITEM = "#main-toolbar .toolbar-item[data-id='pebble.update']";
    const toolbar = () => p.evaluate(`(e => !e ? 'missing' : e.getClientRects().length ? e.textContent.trim() : '')(document.querySelector(${JSON.stringify(ITEM)}))`);
    // The Help menu's labels, read from the menu itself and closed again.
    const helpMenu = async () => {
        await p.click('.lm-MenuBar-item', { index: await p.evaluate(`[...document.querySelectorAll('.lm-MenuBar-item')].findIndex(e => e.textContent.trim() === 'Help')`) });
        await sleep(400);
        const labels = await p.evaluate(`[...document.querySelectorAll('.lm-Menu .lm-Menu-itemLabel')].filter(e => e.getClientRects().length).map(e => e.textContent.trim())`);
        await p.key('Escape');
        return labels.filter(l => /Update|Release Notes/.test(l));
    };
    const svc = `window.pebbleService('PebbleUpdates')`;
    const POPUP = '#pebble-update-popup', BUTTON = `${ITEM} .pebble-update-item`, ABOUT = '.pebble-about-dialog';
    const popup = () => p.evaluate(`(e => e ? [e.querySelector('h2').textContent, e.querySelector('p').textContent, [...e.querySelectorAll('li')].map(l => l.textContent).join('; '), [...e.querySelectorAll('button')].map(b => b.textContent).join(', ')].join(' | ') : '')(document.querySelector('${POPUP}'))`);
    const press = async label => p.click(`${POPUP} button`, { index: (await text(p, `${POPUP} button`)).indexOf(label) });
    const focused = () => p.evaluate(`(e => e.id || e.className || e.tagName)(document.activeElement)`);
    const inWindow = selector => p.evaluate(`(r => r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight)(document.querySelector('${selector}').getBoundingClientRect())`);
    // A picture in each theme; the app starts dark.
    const both = async name => {
        for (const theme of ['light', 'dark']) {
            await p.evaluate(`window.pebbleService('ThemeService').setCurrentTheme('pebble-${theme}', false)`);
            await sleep(500);
            await p.shot(path.join(out, `${name}-${theme}.png`));
        }
    };
    const about = async () => { await p.command('core.about'); await p.waitFor(`${ABOUT} .pebble-about-version`); return p.evaluate(`document.querySelector('${ABOUT} .dialogContent').innerText`); };
    const operate = operation => p.evaluate(`(() => { const m = window.pebbleService('PebbleModel'); m.state = { ...m.state, operation: '${operation}' }; m.fire(); return true; })()`).then(() => sleep(300));
    const push = (status) => p.evaluate(`(${svc}.onStatus(${JSON.stringify({ mode: 'default', channel: 'alpha', currentVersion: '0.1.1', releaseNotesUrl: 'https://example.invalid/releases', ...status })}), true)`).then(() => sleep(400));
    try {
        await until(async () => (await toolbar()) !== 'missing', 30000);
        const status = await until(() => p.evaluate(`${svc}.status?.state`), 15000);
        check('no feed: the main process reports updates disabled', status === 'disabled', status);
        check('no feed: no update item in the toolbar', await toolbar() === '', await toolbar());
        check('no feed: no update items in the Help menu', (await helpMenu()).length === 0, await helpMenu());
        const plain = await about();
        check('About: name, version, folded details and extensions', /^Pebble Workbench\s+\d+\.\d+\.\d+\S*\s+Details\s+Built-in extensions$/.test(plain.trim()), plain);
        await p.click(`${ABOUT} summary`, { index: 0 });
        const facts = await p.evaluate(`document.querySelector('${ABOUT} dl').textContent`);
        check('About: Details has the versions, and nothing about updates without a feed', /Electron\d.*Eclipse Theia\d.*VS Code API\d.*Monaco Editor\d/.test(facts) && !/Update channel/.test(facts), facts);
        await p.click(`${ABOUT} summary`, { index: 1 });
        check('About: the extension list', await p.evaluate(`[...document.querySelectorAll('${ABOUT} .theia-aboutExtensions li')].some(e => /^@theia\\/core \\d/.test(e.textContent))`));
        await p.evaluate(`(() => { const c = window.aboutClipboard = window.pebbleService('ClipboardService'); c.writeText = t => { window.copied = t; return Promise.resolve(); }; return true; })()`);
        await p.click(`${ABOUT} .pebble-footer .theia-button.secondary`);
        const copied = await p.evaluate('window.copied');
        check('About: Copy details copies names and versions only', copied.split('\n').length === 5 && copied.split('\n').every(l => /^[A-Za-z ]+ \d[\w.-]*$/.test(l)), copied);
        await p.evaluate('delete window.aboutClipboard.writeText');
        await p.click(`${ABOUT} .pebble-footer .pebble-link-button`, { index: 0 });
        const licenses = await until(() => p.evaluate(`(t => /THIRD-PARTY/.test(t) && t)(document.querySelector('${ABOUT} .pebble-about-message').textContent)`), 5000);
        check('About: Licenses says where the file is in a development build', /installed copy has THIRD-PARTY-NOTICES\.txt in its resources folder/.test(licenses), licenses);
        await both('about-open');
        await p.key('Escape');
        check('About: Escape closes it', !(await text(p, ABOUT)).length);

        // The stub: records the actions instead of reaching the main process.
        await p.evaluate(`(() => { const u = ${svc}; window.updateCalls = []; const ret = s => Promise.resolve({ ...u.status, ...s });
            u.updater = { configure: () => ret({}), status: () => ret({}), check: () => { window.updateCalls.push('check'); return ret({ state: 'idle', lastResult: 'up-to-date' }); },
                download: () => { window.updateCalls.push('download'); return ret({ state: 'downloading', percent: 0 }); }, restart: () => { window.updateCalls.push('restart'); return Promise.resolve(true); } };
            u.windows = { openNewWindow: url => { window.updateCalls.push(url); } };
            return true; })()`);
        const calls = () => p.evaluate('window.updateCalls.join()');
        await push({ state: 'idle', lastCheck: Date.now(), lastResult: 'up-to-date' });
        check('idle: no toolbar item', await toolbar() === '', await toolbar());
        check('idle: Help has Check for Updates… and Release Notes', JSON.stringify(await helpMenu()) === '["Check for Updates…","Release Notes"]', await helpMenu());
        await p.command('pebble.update.check');
        check('Check for Updates… asks the updater and says it is up to date', await calls() === 'check' && (await text(p, NOTE)).some(t => t.includes('is up to date')), [await calls(), await text(p, NOTE)]);
        await p.command('notifications.commands.clearAll');
        const aboutOn = await about();
        await p.click(`${ABOUT} summary`, { index: 0 });
        const updateFacts = await p.evaluate(`document.querySelector('${ABOUT} dl').textContent`);
        check('About shows the update state, and the channel and the last check in Details', aboutOn.includes('Up to date · checked today') && /Update channelalpha.*Last check.*\d/.test(updateFacts), [aboutOn, updateFacts]);
        await both('about-updates');
        await p.key('Escape');
        await p.command('core.about');
        check('About opens folded each time', await p.evaluate(`document.querySelectorAll('${ABOUT} details').length === 2 && !document.querySelector('${ABOUT} details[open]')`));
        await push({ state: 'downloading', version: '0.1.2', percent: 7 });
        check('About follows the update state', await p.evaluate(`document.querySelector('.pebble-about-updates').textContent`) === 'Downloading 0.1.2 · 7%');
        await p.key('Escape');
        await push({ state: 'idle' });

        // The manual check answers in every case.
        const answer = async result => {
            await p.evaluate(`(() => { const u = ${svc}; u.updater.check = () => ${result}; return true; })()`);
            await p.command('pebble.update.check');
            const said = (await text(p, NOTE)).join(' ');
            await p.command('notifications.commands.clearAll');
            return said;
        };
        check('a failed manual check says so', /could not check for updates/.test(await answer(`Promise.resolve({ ...u.status, state: 'error', lastResult: 'failed' })`)));
        await push({ state: 'idle' });
        check('a manual check without an answer from the updater says so', /could not check for updates\. no connection/.test(await answer(`Promise.reject(new Error('no connection'))`)));
        const found = await answer(`Promise.resolve({ ...u.status, state: 'available', version: '0.1.2' })`);
        check('a manual check that finds an update opens the popup, without a notification', found === '' && (await popup()).startsWith('Version 0.1.2 | Available |'), [found, await popup()]);
        await push({ state: 'idle' });
        check('the popup closes when there is no update any more', await popup() === '', await popup());

        await push({ state: 'checking' });
        check('checking: no toolbar item', await toolbar() === '', await toolbar());
        await push({ state: 'available', version: '0.1.2' });
        check('available: the toolbar reads Update available', await toolbar() === 'Update available', await toolbar());
        check('available: nothing opens by itself', await popup() === '' && !(await text(p, NOTE)).length, [await popup(), await text(p, NOTE)]);
        await p.click(BUTTON);
        check('available: the popup leaves out a size and notes that the feed does not have', await popup() === 'Version 0.1.2 | Available |  | Release notes, Later, Download', await popup());
        check('the popup has the focus, and the button says that it is open', await focused() === 'pebble-update-popup' && await p.evaluate(`document.querySelector("${BUTTON}").getAttribute('aria-expanded')`) === 'true', await focused());
        await press('Later');
        check('Later closes the popup, keeps the button and gives it the focus', await popup() === '' && await toolbar() === 'Update available' && await focused() === 'pebble-update-item', [await popup(), await toolbar(), await focused()]);
        const notes = ['Install on Watch: a simpler dialog', 'Several windows: builds, runs, emulators, logs, Stop and watch installs now belong to the window that started…', 'Messages show Windows paths correctly'];
        const size = { version: '0.1.2', downloadSize: 192994791, notes };
        await push({ state: 'available', ...size });
        await p.key('Enter');
        check('Enter on the button opens it; the size and the notes of the feed are shown', await popup() === `Version 0.1.2 | Available · up to 193 MB | ${notes.join('; ')} | Release notes, Later, Download`, await popup());
        await both('update-available');
        await p.key('Escape');
        check('Escape closes it and gives the focus back', await popup() === '' && await focused() === 'pebble-update-item', await focused());
        await p.click(BUTTON); await p.click(BUTTON);
        check('a second click on the button closes it', await popup() === '', await popup());
        await p.click(BUTTON);
        await p.click('#theia-statusBar', { at: [500, 10] });
        check('a click elsewhere closes it', await popup() === '', await popup());
        await p.click(BUTTON);
        await p.key('Tab');
        const first = await p.evaluate('document.activeElement.textContent');
        for (let i = 0; i < 3; i++) { await p.key('Tab'); }
        check('Tab goes through the popup and leaves it at the end', first === 'Release notes' && await popup() === '' && await focused() === 'pebble-update-item', [first, await popup(), await focused()]);
        await p.click(BUTTON);
        await press('Release notes');
        check('Release notes opens the release page', (await calls()).endsWith('https://example.invalid/releases'), await calls());
        await press('Download');
        check('Download downloads', (await calls()).endsWith('download'), await calls());
        await push({ state: 'downloading', percent: 42, ...size });
        check('downloading: the toolbar shows the percentage', await toolbar() === 'Downloading 42%', await toolbar());
        check('downloading: the open popup shows the progress and keeps the focus', (await popup()).startsWith('Version 0.1.2 | Downloading 42% |') && await p.evaluate(`document.querySelector('${POPUP} progress').value`) === 42 && await focused() === 'pebble-update-popup', [await popup(), await focused()]);
        await both('update-downloading');
        await push({ state: 'available', downloadFailed: true, ...size });
        check('a failed download: the reason and Try again', /The download did not finish.*Later, Try again$/.test(await popup()), await popup());
        await both('update-failed');
        await push({ state: 'downloading', percent: 42, ...size });
        await p.key('Escape');
        check('downloading: Help has no Restart to Update', !(await helpMenu()).includes('Restart to Update'), await helpMenu());

        await push({ state: 'ready', ...size });
        check('ready: the toolbar reads Restart to update, with the badge', await toolbar() === 'Restart to update' && await p.evaluate(`!!document.querySelector('.pebble-update-badge')`), await toolbar());
        check('ready: no notification and no popup by itself', !(await text(p, NOTE)).length && await popup() === '', [await text(p, NOTE), await popup()]);
        check('ready: Help has Restart to Update', (await helpMenu()).includes('Restart to Update'), await helpMenu());
        await p.click(BUTTON);
        check('ready: Later and Restart', /Ready\. It installs when you restart or close the app\..*Later, Restart$/.test(await popup()), await popup());
        await both('update-ready');

        // Busy guard: with a build in progress the popup gives the reason and waits for it.
        await operate('build');
        check('busy: the open popup changes to the reason and Restart when finished', /A build, run or other Pebble operation is in progress\..*Later, Restart when finished$/.test(await popup()), await popup());
        await both('update-busy');
        await p.key('Escape');
        await p.command('pebble.update.restart');
        check('busy: Restart to Update in the Help menu opens the popup instead of restarting', /Restart when finished$/.test(await popup()) && !(await calls()).includes('restart'), [await popup(), await calls()]);
        await press('Restart when finished');
        check('busy: it waits for the build', await toolbar() === 'Restart when finished' && /restarts when it has finished\..*Do not restart, Close$/.test(await popup()) && !(await calls()).includes('restart'), [await toolbar(), await popup(), await calls()]);
        await both('update-waiting');
        await press('Do not restart');
        await operate('none');
        check('busy: a cancelled restart does not happen', await toolbar() === 'Restart to update' && !(await calls()).includes('restart'), [await toolbar(), await calls()]);
        await operate('build');
        await press('Restart when finished');
        await operate('none');
        check('busy: it restarts once the build has finished', await until(async () => (await calls()).split('restart').length === 2, 5000) && await popup() === '', [await calls(), await popup()]);
        // Work in another window: the backend's answer is replaced, the app has one window here.
        const others = building => p.evaluate(`(() => { const u = ${svc}; window.realService ??= u.service; u.service = { unfinishedElsewhere: async () => ${building ? `'Another Workbench window is building (two).'` : 'undefined'} }; return true; })()`);
        check('other windows: the backend answers that none is busy', await p.evaluate(`${svc}.service.unfinishedElsewhere().then(r => r ?? 'idle')`) === 'idle');
        await others(true);
        await p.command('pebble.update.restart');
        check('other windows: the reason and Restart when finished, no restart', /Another Workbench window is building \(two\)\..*Restart when finished$/.test(await popup()) && (await calls()).split('restart').length === 2, [await popup(), await calls()]);
        await press('Restart when finished');
        await sleep(2500);
        check('other windows: it waits', await toolbar() === 'Restart when finished' && (await calls()).split('restart').length === 2, [await toolbar(), await calls()]);
        await others(false);
        check('other windows: it restarts once they have finished', await until(async () => (await calls()).split('restart').length === 3, 8000), await calls());
        await p.evaluate(`(() => { ${svc}.service = window.realService; return true; })()`);
        await p.click(BUTTON); await press('Restart');
        check('idle: Restart restarts at once', (await calls()).split('restart').length === 4 && await popup() === '', [await calls(), await popup()]);

        // A small window, and one without the toolbar.
        await p.send('Emulation.setDeviceMetricsOverride', { width: 480, height: 400, deviceScaleFactor: 1, mobile: false }); await sleep(500);
        await p.evaluate(`(${svc}.openPopup(), true)`); await sleep(400);
        check('a small window: the popup stays inside it', await inWindow(POPUP));
        await p.shot(path.join(out, 'update-small.png'));
        await p.key('Escape');
        await about();
        check('a small window: About stays inside it', await inWindow(`${ABOUT} .dialogBlock`));
        await p.click(`${ABOUT} summary`, { index: 1 }); await p.click(`${ABOUT} summary`, { index: 0 });
        await p.click(`${ABOUT} .pebble-footer .pebble-link-button`, { index: 0 });
        check('a small window: the answer of Licenses is in view', await p.evaluate(`(() => { const m = document.querySelector('${ABOUT} .pebble-about-message').getBoundingClientRect(), c = document.querySelector('${ABOUT} .dialogContent').getBoundingClientRect(); return m.height > 0 && m.bottom <= c.bottom + 1 && m.top >= c.top; })()`));
        await p.shot(path.join(out, 'about-small.png'));
        await p.key('Escape');
        await p.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }); await sleep(500);
        await p.evaluate(`(document.querySelector('#main-toolbar').style.display = 'none', document.querySelector('#theia-statusBar').setAttribute('tabindex', '-1'), document.querySelector('#theia-statusBar').focus(), window.hadFocus = document.activeElement, ${svc}.openPopup(), true)`); await sleep(400);
        check('without the toolbar the popup is at the top right', await inWindow(POPUP) && await p.evaluate(`innerWidth - document.querySelector('${POPUP}').getBoundingClientRect().right`) < 20);
        await p.key('Escape');
        check('without the toolbar the focus goes back to where it was', await p.evaluate('window.hadFocus !== document.body && document.activeElement === window.hadFocus'), await focused());
        await p.evaluate(`(document.querySelector('#main-toolbar').style.display = '', true)`);

        await push({ state: 'error', lastResult: 'failed' });
        check('error of an automatic check: nothing is shown', await toolbar() === '' && await popup() === '' && !(await text(p, NOTE)).some(t => /fail|error/i.test(t)), [await toolbar(), await text(p, NOTE)]);
        await push({ state: 'idle', mode: 'none' });
        check('mode none: no Check for Updates…', !(await helpMenu()).includes('Check for Updates…'), await helpMenu());
        await p.shot(path.join(out, 'updates.png'));
    } finally {
        await close(p);
    }
}

async function extensions(source) {
    const server = await registry([{ name: 'hello', version: '1.0.0' }]);
    const p = await open('extensions', {
        source,
        prepare: ({ config }) => fs.writeFileSync(path.join(config, 'extension-sources.json'), JSON.stringify({
            version: 1, defaultSourceId: 'test', sources: [{ id: 'test', name: 'Test registry', url: server.url, protocol: 'open-vsx', enabled: true }],
        })),
    }).catch(e => without(server, e));
    const SEARCH = '.theia-vsx-extensions-search-bar input';
    const CARD = '.theia-vsx-extension';
    const DIALOG = '.lm-Widget.dialogOverlay';
    const dialog = () => p.evaluate(`[...document.querySelectorAll(${JSON.stringify(DIALOG)})].map(e => e.innerText).join('\\n')`);
    const press = async label => {
        const found = await until(async () => (await text(p, `${DIALOG} button`)).indexOf(label) + 1);
        if (!found) { throw new Error(`no button ${label}`); }
        await p.click(`${DIALOG} button`, { index: found - 1 });
    };
    const actions = () => p.evaluate(`[...document.querySelectorAll(${JSON.stringify(`${CARD} .theia-vsx-extension-action-bar .action`)})].filter(e => e.getClientRects().length).map(e => e.textContent.trim())`);
    const press_ = label => p.evaluate(`(a => { a?.click(); return !!a; })([...document.querySelectorAll(${JSON.stringify(`${CARD} .theia-vsx-extension-action-bar .action`)})].find(e => e.getClientRects().length && e.textContent.trim() === ${JSON.stringify(label)}))`);
    const search = async query => {
        await p.click(SEARCH);
        await p.evaluate(`document.querySelector(${JSON.stringify(SEARCH)}).select()`);
        await p.type(query);
        await p.sleep(900);
    };
    try {
        await p.command('pebble.extensions.show');
        await p.waitFor(SEARCH, 20000);
        await search('pebble-test');
        check('the test extension is found', await until(async () => (await text(p, `${CARD} .name`)).includes('Pebble Test hello'), 30000), await text(p, `${CARD} .name`));
        check('Install is offered', await press_('Install'));
        // An added source is confirmed first, then Theia asks about the unverified publisher.
        for (const [pattern, label] of [[/a source you added/, 'Install'], [/unverified/, 'OK']]) {
            if (await until(async () => pattern.test(await dialog()), 8000)) { await press(label); await p.sleep(500); }
        }
        const active = await until(async () => {
            await p.command('pebbleTest.hello');
            return (await text(p, NOTE)).some(t => /Pebble Test hello 1\.0\.0 is active/.test(t));
        }, 45000);
        check('the installed extension is active without a restart', active, await text(p, NOTE));
        await p.command('notifications.commands.clearAll');
        await search('@installed');
        check('Uninstall is offered', await until(() => press_('Uninstall'), 20000), await actions());
        check('the uninstallation finishes', await until(async () => !(await actions()).some(a => /^Uninstall/.test(a)), 30000), await actions());
        await p.shot(path.join(out, 'extensions.png'));
    } finally {
        await close(p);
        await server.close();
    }
}

/** A stand-in for an official agent extension: its identifier and its secondary side bar view, from a registry on localhost. */
const standIn = (namespace, name, containerId, view, title) => ({
    namespace, name, version: '1.0.0', options: {
        manifest: {
            displayName: title, categories: ['AI'], activationEvents: ['onStartupFinished'],
            contributes: { viewsContainers: { secondarySidebar: [{ id: containerId, title, icon: 'icon.svg' }] }, views: { [containerId]: [{ type: 'webview', id: view, name: title }] } },
        },
        files: {
            'extension/icon.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>',
            'extension/extension.js': `const vscode = require('vscode');\nexports.activate = context => { context.subscriptions.push(vscode.window.registerWebviewViewProvider('${view}', { resolveWebviewView(v) { v.webview.html = '<h2>${title} test stand-in</h2>'; } })); };\n`,
        },
    },
});

/** The AI panel: three choices, an agent's own view in its place, the choice kept over a reload, Copilot in Theia's AI Chat. */
async function agents(source) {
    const server = await registry([
        standIn('anthropic', 'claude-code', 'claude-sidebar-secondary', 'claudeVSCodeSidebarSecondary', 'Claude Code'),
        standIn('openai', 'chatgpt', 'codexSecondaryViewContainer', 'chatgpt.sidebarSecondaryView', 'Codex'),
    ]);
    let config;
    const p = await open('agents', {
        source,
        // A 0.1.x AI Setup choice, which is migrated.
        settings: { 'pebble.ai.setup.providers': ['claude-code', 'ollama'] },
        prepare: ({ config: dir }) => {
            config = dir;
            fs.writeFileSync(path.join(dir, 'extension-sources.json'), JSON.stringify({
                version: 1, defaultSourceId: 'test', sources: [{ id: 'test', name: 'Test registry', url: server.url, protocol: 'open-vsx', enabled: true }],
            }));
        },
    }).catch(e => without(server, e));
    const RIGHT = '#theia-right-content-panel';
    const PANEL = '#pebble-ai-agents';
    const view = id => `[id='plugin-view-container:workbench.view.extension.${id}']`;
    const CLAUDE = view('claude-sidebar-secondary'), CODEX = view('codexSecondaryViewContainer'), CHAT = '#chat-view-widget';
    const has = selector => p.evaluate(`!!document.querySelector(${JSON.stringify(selector)})`);
    const settings = () => { try { return JSON.parse(fs.readFileSync(path.join(config, 'settings.json'), 'utf8')); } catch { return {}; } };
    const cards = () => p.evaluate(`[...document.querySelectorAll('${PANEL} [data-agent]')].filter(c => c.checkVisibility()).map(c => c.dataset.agent + ': ' + c.querySelector('button').textContent.trim())`);
    const DIALOG = '.lm-Widget.dialogOverlay';
    const confirmInstall = async () => {
        // An added source is confirmed first, then Theia asks about the unverified publisher.
        for (const [pattern, label] of [[/a source you added/, 'Install'], [/unverified/, 'OK']]) {
            const shown = await until(async () => pattern.test(await p.evaluate(`[...document.querySelectorAll('${DIALOG}')].map(e => e.innerText).join('\\n')`)), 15000);
            if (!shown) { continue; }
            const index = await p.evaluate(`[...document.querySelectorAll('${DIALOG} button')].filter(e => e.getClientRects().length).findIndex(b => b.textContent.trim() === ${JSON.stringify(label)})`);
            await p.click(`${DIALOG} button`, { index });
            await p.sleep(500);
        }
    };
    const choose = async agent => { await p.click(`${PANEL} [data-agent='${agent}'] button`); await confirmInstall(); };
    try {
        check('the AI panel is in the right side bar', await until(() => has(`${RIGHT} ${PANEL}`), 30000));
        check('the 0.1.x AI Setup setting is removed', await until(() => !('pebble.ai.setup.providers' in settings())), settings());
        check('Theia\'s AI Chat is not shown without an agent', !await has(CHAT));
        await p.command('pebble.ai.switch');
        const offered = await cards();
        check('the panel offers Claude Code, Codex and GitHub sign-in',
            JSON.stringify(offered) === JSON.stringify(['claude-code: Install', 'codex: Install', 'copilot: Sign in to GitHub']), offered);
        const fold = name => p.click(`${PANEL} [data-fold='${name}'] > summary`);
        await fold('notice');
        check('the notice about user rights and the provider is there before installing', await until(async () => /user rights[\s\S]*provider/.test((await text(p, `${PANEL} [data-fold='notice']`)).join())), await text(p, PANEL));
        await p.shot(path.join(out, 'agents-choose.png'));

        await choose('claude-code');
        check('Claude Code\'s view replaces the panel in the right side bar',
            await until(async () => await has(`${RIGHT} ${CLAUDE}`) && !await has(PANEL), 90000), await cards().catch(() => []));
        check('the choice is remembered and Theia\'s AI Chat stays off', await until(() => settings()['pebble.ai.agent'] === 'claude-code') && !settings()['ai-features.AiEnable.enableAI'] && !await has(CHAT), settings());
        check('the agent\'s header has Switch AI agent', await until(() => has(`${RIGHT} [id='pebble.ai.switch']`), 10000));
        const runtimeSkill = path.join(p.work, 'home', '.claude', 'skills', 'pebble-workbench-runtime', 'SKILL.md');
        check('choosing Claude Code adds Pebble Workbench\'s skill, with the SDK docs link, for it (stand-in home)',
            fs.existsSync(runtimeSkill) && fs.readFileSync(runtimeSkill, 'utf8').includes('https://developer.repebble.com/llms.txt'));
        await p.sleep(1500);
        await p.shot(path.join(out, 'agents-claude.png'));

        await p.click(`${RIGHT} [id='pebble.ai.switch']`);
        check('Switch shows the panel again with Claude Code current', await until(async () => JSON.stringify(await cards().catch(() => [])) === JSON.stringify(['claude-code: Open']), 10000), await cards().catch(() => []));
        const skills = await p.evaluate(`[...document.querySelectorAll('${PANEL} .pebble-list-row[data-skill]')].map(e => e.dataset.skill + ': ' + e.dataset.skillState + ': ' + [...e.querySelectorAll('button')].map(b => b.textContent.trim()).join(','))`);
        check('the panel lists both skills: Pebble Workbench\'s installed, the watchface skill to add', JSON.stringify(skills) === JSON.stringify(['pebble-workbench-runtime: managed: Remove skill', 'pebble-watchface: not-installed: Add skill']), skills);
        await p.evaluate(`document.querySelector("${PANEL} [data-skill='pebble-watchface']").scrollIntoView()`);
        await p.shot(path.join(out, 'agents-switch.png'));
        await fold('switch');
        check('the other agents are under Switch to another agent', await until(async () => JSON.stringify(await cards()) === JSON.stringify(['claude-code: Open', 'codex: Install', 'copilot: Sign in to GitHub'])), await cards());
        await choose('codex');
        check('Codex\'s view takes the place of Claude Code\'s', await until(async () => await has(`${RIGHT} ${CODEX}`) && !await has(CLAUDE) && !await has(PANEL), 90000));
        check('the new choice is remembered', await until(() => settings()['pebble.ai.agent'] === 'codex'), settings());

        await p.command('workbench.action.reloadWindow');
        await p.reloaded();
        check('after a reload Codex\'s view is there and the panel and AI Chat are not',
            await until(async () => await has(`${RIGHT} ${CODEX}`) && !await has(PANEL) && !await has(CHAT), 30000));

        // GitHub Copilot without its sign-in (no account is used): the choice as the panel stores it, then the view.
        await p.evaluate(`(async () => {
            const prefs = window.pebbleService('PreferenceService');
            await prefs.set('pebble.ai.agent', 'copilot', 1);
            await prefs.set('ai-features.AiEnable.enableAI', true, 1);
            const agents = window.pebbleService('PebbleAgents');
            await agents.show(agents.chosen);
        })()`);
        check('Copilot shows Theia\'s AI Chat in the same place, and Codex\'s view goes', await until(async () => await has(`${RIGHT} ${CHAT}`) && !await has(CODEX), 30000));
        check('AI Chat has Switch AI agent too', await until(() => has(`${RIGHT} [id='pebble.ai.switch']`), 10000));
        await p.shot(path.join(out, 'agents-copilot.png'));
    } finally {
        await close(p);
        await server.close();
    }
}

/** Every control's label is within 1px of the control's middle, in each main view and dialog (150 %, where a pixel is measurable). */
async function textCentring(source) {
    const scale = 1.5;
    const p = await open('text-centring', { source, scale });
    try {
        await sleep(4000);
        const measure = async view => {
            await sleep(1500);
            const rows = await measureTextCentring(p, scale, path.join(out, `text-centring-${view}.png`));
            const off = offCentre(rows);
            check(`text centred: ${view} (${rows.filter(r => r.dy !== undefined).length} controls)`, rows.length > 0 && off.length === 0, off.slice(0, 6).join('; '));
        };
        await measure('main');
        for (const [view, command] of [['pebble-panel', 'pebble.view.toggle'], ['emulator-panel', 'pebble.showEmulator'], ['extensions', 'pebble.extensions.show'], ['ai', 'pebble.ai.switch']]) {
            // A fresh layout may have opened the Pebble panel already; toggling it then would close it.
            const shown = view === 'pebble-panel' && await p.evaluate(`[...document.querySelectorAll('.pebble-panel')].some(e => e.getClientRects().length)`);
            if (!shown) { await p.command(command); }
            if (view === 'pebble-panel') {
                // A simulated answer of the startup update check: the panel offers both, each with an Update button.
                await p.waitFor('.pebble-overview [data-section=versions]', 60000);
                await until(() => p.evaluate(`!!window.pebbleService('PebbleModel').versions?.versions`), 60000);
                await p.evaluate(`document.querySelectorAll('.pebble-overview details').forEach(d => { d.open = true; })`);
                await p.evaluate(`(() => { const v = window.pebbleService('PebbleVersions'); v.updates = { sdk: '99.0', tool: '99.0.0' }; v.model.fire(); })()`);
                await sleep(500);
                const offered = await p.evaluate(`[...document.querySelectorAll('.pebble-update-button')].map(b => b.dataset.update + ' ' + b.getAttribute('aria-label')).join(', ')`);
                check('update check: Update buttons for the SDK and pebble-tool', offered === 'tool Update to pebble-tool 99.0.0, sdk Update to SDK 99.0', offered);
                // The same answer in a distribution the user selected (owner decision: only Pebble-Dev): no buttons.
                const own = await p.evaluate(`(async () => { const v = window.pebbleService('PebbleVersions'); const was = v.model.versions; v.model.versions = { ...was, managed: false }; v.model.fire(); await new Promise(r => setTimeout(r, 500)); const n = document.querySelectorAll('.pebble-update-button').length; v.model.versions = was; v.model.fire(); return n; })()`);
                check('update check: no Update button in a distribution the user selected', own === 0, own);
            }
            await measure(view);
        }
        await p.message('info', 'Text centring check', 'Open', 'Dismiss');
        await measure('notification');
        for (const [view, command] of [['new-project', 'pebble.newProject'], ['new-package', 'pebble.newPackage'], ['runtime-setup', 'pebble.runtimeSetup'], ['versions', 'pebble.manageVersions'], ['extension-sources', 'pebble.extensions.manageSources']]) {
            await p.command(command);
            await sleep(1500);
            await measure(view);
            for (let i = 0; i < 3; i++) { await p.key('Escape'); await sleep(300); }
        }
    } finally {
        await close(p);
    }
}

const groups = { workflow, 'new-project': newProjectWindow, updates, start, extensions, agents, 'text-centring': textCentring };
const WITHOUT_TOOLS = ['start', 'extensions', 'agents'];
const chosen = only ?? Object.keys(groups).filter(name => name !== 'start');
const unknown = chosen.filter(name => !groups[name]);
if (unknown.length) {
    console.error(`Unknown group: ${unknown.join(', ')}. There are: ${Object.keys(groups).join(', ')}.`);
    process.exit(2);
}
const tools = chosen.some(name => !WITHOUT_TOOLS.includes(name));
if (tools) {
    try {
        wsl('/', '/home/pebble/.local/bin/pebble', '--version');
    } catch (e) {
        console.error(`The Pebble-Dev runtime is needed: ${String(e.stderr || e.message).trim()}`);
        process.exit(2);
    }
    if (emulators()) {
        console.error('An emulator is already running in Pebble-Dev. Stop it first; it was left alone.');
        process.exit(2);
    }
}
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pebble-smoke-'));
fs.mkdirSync(out, { recursive: true });
try {
    const source = path.join(work, 'smoke-app');
    if (tools) {
        wsl(work, '/home/pebble/.local/bin/pebble', 'new-project', 'smoke-app');
    } else {
        fs.mkdirSync(path.join(source, 'src', 'c'), { recursive: true });
        fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ name: 'smoke-app', version: '1.0.0', pebble: { displayName: 'smoke-app', uuid: '5f0f0b1e-3c55-4f0a-9d0e-2b1d5a7c9e11', sdkVersion: '3', targetPlatforms: ['basalt'], watchapp: { watchface: false }, resources: { media: [] } } }, undefined, 2));
        fs.writeFileSync(path.join(source, 'src', 'c', 'main.c'), '#include <pebble.h>\n\nint main(void) {\n  app_event_loop();\n}\n');
    }
    for (const name of chosen) {
        console.log(`# ${name}`);
        try { await groups[name](source); } catch (e) { check(`${name} ran to the end`, false, e.message.slice(0, 400)); }
    }
} finally {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}
console.log(`${results.filter(Boolean).length}/${results.length} passed. Screenshots: ${out}`);
if (results.includes(false)) { process.exitCode = 1; }
