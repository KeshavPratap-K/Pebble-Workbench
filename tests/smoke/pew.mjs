// Runs the command pew of a packaged app the way a user does, and checks which window opens. Temporary profile and settings.
//
//   node tests/smoke/pew.mjs [unpacked app folder, default dist/desktop/win-unpacked; on Linux the installed commands]
//
// Windows: from PowerShell, Command Prompt and, when it is installed, Git Bash. Linux: needs a display.
// `pew pebble` runs only `pebble --version`, in Pebble-Dev or on this Linux computer, when the tool is there.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertPortFree } from './app.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WINDOWS = process.platform === 'win32';
const PORT = 9377;
const bin = process.argv[2] || WINDOWS ? path.join(path.resolve(process.argv[2] ?? path.join(ROOT, 'dist', 'desktop', 'win-unpacked')), 'bin') : '/usr/bin';
const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, detail) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` - ${JSON.stringify(detail)}`}`); if (!ok) { failed++; } };

await assertPortFree(PORT);
const work = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pebble-pew-')));
const dir = name => { const d = path.join(work, name); fs.mkdirSync(d, { recursive: true }); return d; };
const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, THEIA_CONFIG_DIR: dir('config'), PEBBLE_WORKBENCH_DATA_DIR: dir('data'), PEBBLE_WORKBENCH_SKILL_HOME: dir('home'),
    ELECTRON_RUN_AS_NODE: '1' }; // as in the terminal of another Electron app
if (WINDOWS) { for (const k of Object.keys(env)) { if (k !== 'PATH' && k.toUpperCase() === 'PATH') { delete env[k]; } } }
fs.writeFileSync(path.join(dir('config'), 'settings.json'), JSON.stringify({ 'security.workspace.trust.enabled': false }));
// A choice of a distribution that does not exist, and on Linux a home folder without the tool.
fs.mkdirSync(path.join(dir('no runtime'), 'ide'));
fs.writeFileSync(path.join(work, 'no runtime', 'ide', 'runtime.json'), JSON.stringify({ mode: 'custom', distribution: 'Pebble-No-Such-Test', user: 'nobody', home: '/home/nobody' }));
const noRuntime = { PEBBLE_WORKBENCH_DATA_DIR: dir('no runtime'), ...WINDOWS ? {} : { HOME: dir('home'), XDG_BIN_HOME: '', XDG_DATA_HOME: '' } };
const options = [`--remote-debugging-port=${PORT}`, `--user-data-dir=${dir('profile')}`];

const system = path.join(process.env.SystemRoot ?? '', 'System32');
const gitBash = path.join(process.env.ProgramFiles ?? '', 'Git', 'bin', 'bash.exe');
const single = (a, quote) => `'${a.replaceAll("'", quote)}'`;
const shells = WINDOWS ? {
    PowerShell: (name, args) => [path.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-Command', `& ${[name, ...args].map(a => single(a, "''")).join(' ')}; exit $LASTEXITCODE`]],
    // As typed at the prompt: a command in quotes, in a cmd.exe that was not started for pew.
    'Command Prompt': (name, args) => [path.join(system, 'cmd.exe'), ['/d', '/s', '/c', `"${name} ${args.map(a => `"${a}"`).join(' ')}"`], { windowsVerbatimArguments: true }],
    ...(fs.existsSync(gitBash) ? { 'Git Bash': (name, args) => [gitBash, ['-c', '"$0" "$@"', name, ...args]] } : {}),
} : { sh: (name, args) => ['/bin/sh', ['-c', '"$0" "$@"', name, ...args]] };
const run = (shell, name, args, cwd = work, extraEnv = {}) => {
    const [command, list, extra] = shells[shell](name, args);
    // Files, not pipes: PowerShell lets everything it starts inherit its own output, so a pipe would stay open while the app runs.
    const files = ['out', 'err'].map(n => path.join(work, `${n}.txt`));
    const fds = files.map(f => fs.openSync(f, 'w'));
    const started = Date.now();
    const r = spawnSync(command, list, { cwd, env: { ...env, ...extraEnv }, stdio: ['ignore', ...fds], timeout: 60000, windowsHide: true, ...extra });
    const ms = Date.now() - started;
    fds.forEach(fd => fs.closeSync(fd));
    const [out, err] = files.map(f => fs.readFileSync(f, 'utf8'));
    return { code: r.status, out, err, ms };
};

const json = async page => (await fetch(`http://127.0.0.1:${PORT}/json${page}`)).json();
/** Folder and file of every window. */
const windows = async () => (await json('').catch(() => [])).filter(t => t.type === 'page' && /index\.html/.test(t.url)).map(t => {
    const url = new URL(t.url);
    const folder = decodeURIComponent(url.hash.slice(1));
    return { id: t.id, folder: path.normalize(WINDOWS ? folder.replace(/^\//, '') : folder), url: decodeURIComponent(decodeURIComponent(url.search)) };
});
const same = (a, b) => WINDOWS ? a.toLowerCase() === b.toLowerCase() : a === b;
const until = async (fn, ms) => { for (const end = Date.now() + ms; ; await sleep(300)) { const v = await fn(); if (v || Date.now() > end) { return v; } } };
/** Calls a method of the browser process (not of a page). */
const browser = async method => {
    const ws = new WebSocket((await json('/version')).webSocketDebuggerUrl);
    await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = fail; });
    return new Promise(ok => { ws.onmessage = e => ok(JSON.parse(e.data).result); ws.onclose = () => ok(); ws.send(JSON.stringify({ id: 1, method })); });
};
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

// Letters outside ASCII, and everything that a shell could take for code. A quote is no Windows file name.
const special = `R&D (50% off) %PATH% it's 100! Zoë ^x${WINDOWS ? '' : ' "q" $HOME `id`'}`;
const noSpaces = `R&D%PATH%!(x)^é`; // PowerShell passes this one without quotes
// Command Prompt itself replaces %PATH% by its value before it runs anything, so it gets a name that does not exist.
const names = shell => [special, noSpaces].map(n => shell === 'Command Prompt' ? n.replace('%PATH%', '%NoSuch%') : n);
let pid;
try {
    for (const shell of Object.keys(shells)) {
        const [spaces, plain] = names(shell);
        for (const name of ['pew', 'pebble-workbench']) {
            const v = run(shell, name, ['--version']);
            check(`${shell}: ${name} --version`, v.code === 0 && v.out.trim() === `Pebble Workbench ${version}` && !v.err, v);
        }
        const help = run(shell, 'pew', ['--help']);
        check(`${shell}: pew --help`, help.code === 0 && help.out.startsWith(`Pebble Workbench ${version}\npew! pew! pew!..\n\nUsage: pew `) && !help.err, help);
        // With the options of the temporary profile, in case one of these opens the app.
        for (const word of ['-help', 'help']) {
            const h = run(shell, 'pew', [...options, word]);
            check(`${shell}: pew ${word} shows the same help`, h.code === 0 && h.out === help.out && !h.err, h);
        }
        const v = run(shell, 'pew', [...options, '-version']);
        check(`${shell}: pew -version`, v.code === 0 && v.out === `Pebble Workbench ${version}\n` && !v.err, v);
        const x = run(shell, 'pew', [...options, '-x']);
        check(`${shell}: pew -x fails and names it`, x.code === 1 && !x.out && x.err === 'pew: unknown option "-x".\nRun "pew --help" to see what you can use.\n', x);
        for (const missing of ['missing', `missing ${spaces}`, `missing${plain}`]) {
            const m = run(shell, 'pew', [...options, missing]);
            check(`${shell}: pew "${missing}" fails and names it`, m.code === 1 && m.err.includes(`"${missing}"`), m);
        }
        const none = run(shell, 'pew', ['pebble', '--version'], work, noRuntime);
        check(`${shell}: pew pebble without a runtime points to Runtime Setup`, none.code === 1 && !none.out && /^pew: [^\n]*Open Runtime Setup in Pebble Workbench\.\r?\n$/.test(none.err), none);
        const tool = run(shell, 'pebble-workbench', ['pebble', '--version']);
        if (tool.code === 1 && /Open Runtime Setup/.test(tool.err)) { console.log(`skip ${shell}: pew pebble, no Pebble tool here`); continue; }
        check(`${shell}: pew pebble --version is the tool's (${tool.ms} ms)`, tool.code === 0 && /^Pebble Tool v\d/.test(tool.out), tool);
        const wrong = run(shell, 'pew', ['pebble', 'no such command']);
        check(`${shell}: pew pebble passes on error output and exit code`, wrong.code === 2 && !wrong.out && /no such command/.test(wrong.err), wrong);
    }
    await sleep(1500);
    check('none of these started the app', !await json('/version').catch(() => undefined));

    let first = true;
    for (const shell of Object.keys(shells)) {
        const [spaces, plain] = names(shell);
        const cases = [
            ['pew .', ['.'], dir(`${shell}/here`), undefined],
            ['pew <folder>', [spaces], undefined, dir(`${shell}/${spaces}`)],
            ['pew help with such a folder', ['help'], dir(`${shell}/with help`), dir(`${shell}/with help/help`)],
            ['pew <folder without spaces>', [plain], undefined, dir(`${shell}/${plain}`)],
        ];
        for (const [what, args, cwd, folder] of cases) {
            const r = run(shell, 'pew', [...options, ...args], cwd ?? dir(shell));
            const wanted = folder ?? cwd;
            const opened = await until(async () => (await windows()).some(w => same(w.folder, wanted)), first ? 60000 : 20000);
            check(`${shell}: ${what} opens it${first ? ' (first start)' : ''}`, r.code === 0 && opened, { r, wanted, windows: await windows() });
            check(`${shell}: ${what} is silent and returns at once (${r.ms} ms)`, !r.out && !r.err && r.ms < 10000, r);
            if (first) { pid = (await browser('SystemInfo.getProcessInfo'))?.processInfo.find(p => p.type === 'browser')?.id; first = false; await sleep(8000); }
            // One window at a time: with several, a computer with little memory is slow, and so are the times above.
            for (const w of await windows()) { if (!same(w.folder, wanted)) { await fetch(`http://127.0.0.1:${PORT}/json/close/${w.id}`); } }
            await sleep(1000);
        }
    }
    const [shell] = Object.keys(shells);
    const file = path.join(dir('with file'), `a & b.txt`);
    fs.writeFileSync(file, 'x');
    run(shell, 'pew', [...options, path.join('with file', 'a & b.txt')]);
    check('pew <file> opens its folder with the file', await until(async () => (await windows()).some(w => same(w.folder, path.dirname(file)) && w.url.includes('a & b.txt')), 20000), await windows());
    const before = (await windows()).length;
    run(shell, 'pew', options);
    check('pew opens a new window when the app runs', await until(async () => (await windows()).length === before + 1, 20000), await windows());
    check('all windows belong to one app', (await browser('SystemInfo.getProcessInfo'))?.processInfo.find(p => p.type === 'browser')?.id === pid);
} finally {
    // Only the app that this script started.
    await browser('Browser.close').catch(() => undefined);
    if (pid && !await until(() => !alive(pid), 15000)) {
        if (WINDOWS) { spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' }); } else { process.kill(pid, 'SIGKILL'); }
    }
    await sleep(1000);
    try { fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 }); } catch (e) { console.warn(`left behind: ${work} (${e.code})`); }
}
console.log(failed ? `${failed} failed` : 'pew ok');
process.exit(failed ? 1 : 0);
