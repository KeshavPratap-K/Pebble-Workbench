import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CheckHost, CheckId, CheckReport, checkRuntime, gitPaths, listDistributions, parseDistributionList, userNameProblem } from './runtime-check.js';
import { clangdSettings, loadRuntimeChoice, runtimeConfigPath, saveRuntimeChoice, validateRuntimeChoice } from './runtime-config.js';
import { terminalProfiles } from './terminals.js';
import { managedSetupHint } from './pebble.js';
import { RUNTIME, applyRuntime, nativeRuntime } from './wsl.js';

const LIST = '  NAME              STATE           VERSION\r\n* Ubuntu            Stopped         2\r\n  Pebble-Dev        Running         2\r\n  docker-desktop    Running         2\r\n  Legacy            Stopped         1\r\n';

/** A stand-in for wsl.exe and one Linux account; `world` is changed to model what the user installs. */
function fake() {
    const world = {
        list: LIST, installed: true, passwd: 'alex:x:1000:1000::/home/alex:/bin/bash', arch: 'x86_64', glibc: 'glibc 2.39',
        commands: ['/usr/bin/node', '/usr/bin/npm', '/usr/bin/gcc', '/usr/bin/make'],
        libraries: ['libSDL2-2.0.so.0', 'libglib-2.0.so.0', 'libpixman-1.so.0', 'libz.so.1', 'libsndio.so.7', 'libpng16.so.16', 'libfreetype.so.6'],
        tool: '5.3.0' as string | undefined, sdk: '4.44' as string | undefined, clangd: true, files: [] as string[], marker: true, emulator: true, git: '2.47.0.windows.1' as string | undefined,
    };
    const calls: string[][] = [];
    const answer = (stdout = '', exitCode = 0) => ({ exitCode, stdout, stderr: '', timedOut: false });
    const host: CheckHost = {
        wslInstalled: () => world.installed,
        systemDrive: 'c',
        git: async () => world.git,
        locate: async () => nativeRuntime('alex', '/home/alex'),
        // The same computer without a distribution around it.
        native: async (_target, command) => host.wsl(['--exec', ...command], 0),
        wsl: async args => {
            calls.push(args);
            if (args[0] === '--list') { return answer(world.list); }
            let command = args.slice(args.indexOf('--exec') + 1);
            // Commands inside the distribution run under a known HOME and PATH: /usr/bin/env NAME=value... <executable>.
            if (command[0] === '/usr/bin/env') { command = command.slice(1).filter((word, i, all) => !word.includes('=') || all.slice(0, i).some(w => !w.includes('='))); }
            const [executable, ...rest] = command;
            const sdk = '/home/alex/.local/share/pebble-sdk/SDKs';
            switch (executable) {
                case '/usr/bin/getent': return world.passwd.startsWith(`${rest[1]}:`) ? answer(world.passwd + '\n') : answer('', 2);
                case '/usr/bin/uname': return answer(world.arch);
                case '/usr/bin/getconf': return answer(world.glibc);
                case '/bin/sh': return answer(world.commands.join('\n'));
                case '/usr/bin/node': return answer('v18.19.1');
                case '/sbin/ldconfig': return answer(world.libraries.map(l => `\t${l} (libc6,x86-64) => /lib/${l}`).join('\n'));
                case '/usr/bin/ldd': return answer('\tlibc.so.6 => /lib/libc.so.6\n');
                case '/usr/bin/readlink': return answer(`${sdk}/${world.sdk}`);
                case '/bin/cat': return answer(JSON.stringify({ version: world.sdk, requirements: ['pebble-tool>=5.1.0'] }));
                case '/usr/bin/test': {
                    const file = rest[1];
                    if (file.endsWith('/qemu-pebble')) { return answer('', world.sdk && world.emulator ? 0 : 1); }
                    const exists = file === '/mnt/c/Windows' || (file === '/usr/bin/clangd' && world.clangd) || world.files.includes(file) || (file.endsWith('owner.json') && world.marker)
                        || (file.includes('.local/') && !file.includes('pebble-sdk') && !!world.tool) || (file.includes('pebble-sdk') && !!world.sdk);
                    return answer('', exists ? 0 : 1);
                }
                default: return executable.endsWith('/python') ? answer(`${world.tool}\n`) : answer('', 127);
            }
        },
    };
    return { world, host, calls };
}

const custom = { mode: 'custom', distribution: 'Ubuntu', user: 'alex' } as const;
const states = (r: CheckReport) => Object.fromEntries(r.rows.map(row => [row.id, row.state])) as Record<CheckId, string>;
const detail = (r: CheckReport, id: CheckId) => r.rows.find(row => row.id === id)!.detail;

test('the offered distributions are WSL 2 and not those of other programs', async () => {
    assert.equal(parseDistributionList(LIST).length, 4);
    assert.deepEqual((await listDistributions(fake().host)).distributions, ['Ubuntu', 'Pebble-Dev']);
});

test('user names: root and unsafe names are refused', () => {
    for (const name of ['root', '', 'Alex', '1alex', 'alex;id', 'a b', '-u']) { assert.ok(userNameProblem(name), name); }
    assert.equal(userNameProblem('alex_2-x'), undefined);
});

test('all good: every row passes, the choice has the home folder, and only reading commands run as the user', async () => {
    const f = fake();
    const r = await checkRuntime(custom, f.host);
    assert.deepEqual(r.rows.filter(row => row.state !== 'ok'), []);
    assert.ok(r.ready);
    assert.deepEqual(r.choice, { mode: 'custom', distribution: 'Ubuntu', user: 'alex', home: '/home/alex' });
    for (const args of f.calls.slice(1)) {
        assert.ok(!args.includes('root'), args.join(' '));
        const executable = args[args.indexOf('--exec') + 1];
        assert.ok(!/\/(pebble|apt|apt-get|sudo|tee|rm|mkdir)$/.test(executable) && !args.includes('--terminate') && !args.includes('--unregister'), args.join(' '));
    }
});

test('commands that do not need each other run together, but nothing else runs in Pebble-Dev before its marker was found', async () => {
    const f = fake();
    f.world.passwd = 'pebble:x:1000:1000::/home/alex:/bin/bash';
    let running = 0, most = 0, mostBeforeMarker = 0, marked = false;
    const host: CheckHost = {
        ...f.host,
        wsl: async (args, timeoutMs) => {
            most = Math.max(most, ++running);
            if (!marked) { mostBeforeMarker = Math.max(mostBeforeMarker, running); }
            await new Promise(resolve => setTimeout(resolve, 5));
            running--;
            if (args.some(a => a.endsWith('owner.json'))) { marked = true; }
            return f.host.wsl(args, timeoutMs);
        },
    };
    assert.deepEqual((await checkRuntime({ mode: 'managed' }, host)).rows.filter(row => row.state !== 'ok'), []);
    assert.equal(mostBeforeMarker, 1);
    assert.ok(most > 5, `${most} at once`);
    const asked = f.calls.map(c => c.join(' '));
    assert.equal(new Set(asked).size, asked.length, 'nothing is asked twice');

    f.world.marker = false;
    const before = f.calls.length;
    assert.ok(!(await checkRuntime({ mode: 'managed' }, host)).ready);
    assert.ok(f.calls.at(-1)!.some(a => a.endsWith('owner.json')), 'the marker is the last thing that is read');
    assert.equal(f.calls.length, before + 3);
});

test('missing distribution, WSL 1 and missing WSL stop the checks', async () => {
    const f = fake();
    const missing = await checkRuntime({ ...custom, distribution: 'Debian' }, f.host);
    assert.equal(states(missing).distro, 'fail');
    assert.equal(states(missing).sdk, 'pending');
    assert.equal(f.calls.length, 1, 'nothing runs in a distribution');
    assert.equal(states(await checkRuntime({ ...custom, distribution: 'Legacy' }, f.host)).distro, 'fail');
    f.world.installed = false;
    const none = await checkRuntime(custom, f.host);
    assert.equal(states(none).wsl, 'fail');
    assert.ok(!none.ready && !none.choice);
});

test('missing user, root and an alias of root are refused', async () => {
    const f = fake();
    assert.match(detail(await checkRuntime({ ...custom, user: 'sam' }, f.host), 'user'), /does not exist/);
    const before = f.calls.length;
    assert.equal(states(await checkRuntime({ ...custom, user: 'root' }, f.host)).user, 'fail');
    assert.equal(f.calls.length, before + 1, 'only the list ran for root');
    f.world.passwd = 'toor:x:0:0::/root:/bin/bash';
    assert.match(detail(await checkRuntime({ ...custom, user: 'toor' }, f.host), 'user'), /rights of root/);
});

test('missing tool and libraries: they fail with a command to run, and Refresh sees them once installed', async () => {
    const f = fake();
    Object.assign(f.world, { tool: undefined, sdk: undefined });
    f.world.libraries = f.world.libraries.filter(l => !/SDL2|sndio/.test(l));
    const before = await checkRuntime(custom, f.host);
    assert.equal(states(before)['pebble-tool'], 'fail');
    assert.equal(states(before).sdk, 'fail');
    assert.equal(states(before).libraries, 'fail');
    assert.equal(before.command, 'sudo apt install libsdl2-2.0-0 libsndio7.0');
    assert.ok(!before.ready);
    Object.assign(f.world, { tool: '5.3.0', sdk: '4.44', libraries: fake().world.libraries });
    const after = await checkRuntime(custom, f.host);
    assert.ok(after.ready);
    assert.equal(after.command, undefined);
});

test('versions: an older SDK warns, a newer one passes, a tool older than the SDK needs fails', async () => {
    const f = fake();
    f.world.sdk = '4.45';
    const newer = await checkRuntime(custom, f.host);
    assert.deepEqual([states(newer).sdk, rowOf(newer, 'sdk').fix], ['ok', undefined]);
    f.world.sdk = '4.43';
    const warned = await checkRuntime(custom, f.host);
    assert.equal(states(warned).sdk, 'warn');
    assert.ok(warned.ready);
    f.world.sdk = '4.45';
    f.world.tool = '5.0.0';
    const old = await checkRuntime(custom, f.host);
    assert.equal(states(old)['pebble-tool'], 'fail');
    assert.ok(!old.ready);
});

test('a Node of Windows and an old system do not count', async () => {
    const f = fake();
    f.world.commands = ['/mnt/c/Program Files/nodejs/npm'];
    f.world.glibc = 'glibc 2.35';
    const r = await checkRuntime(custom, f.host);
    assert.equal(states(r).node, 'fail');
    assert.equal(states(r).system, 'fail');
    assert.equal(states(r)['build-tools'], 'warn');
});

test('managed runtime: Pebble-Dev needs the ownership marker', async () => {
    const f = fake();
    f.world.passwd = 'pebble:x:1000:1000::/home/pebble:/bin/bash';
    f.world.marker = false;
    const r = await checkRuntime({ mode: 'managed', distribution: 'Ubuntu', user: 'alex' }, f.host);
    assert.equal(states(r).distro, 'fail');
    assert.match(detail(r, 'distro'), /Pebble-Dev was not created/);
});

test('saved choice: none means managed, a valid one is applied, an invalid one runs nothing', { skip: process.platform !== 'win32' }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pebble-runtime-'));
    const file = runtimeConfigPath({ PEBBLE_WORKBENCH_DATA_DIR: dir });
    try {
        assert.deepEqual(loadRuntimeChoice(file), {});
        saveRuntimeChoice({ mode: 'custom', distribution: 'Ubuntu', user: 'alex', home: '/home/alex' }, file);
        applyRuntime(loadRuntimeChoice(file));
        assert.equal(RUNTIME.pebbleTool, '/home/alex/.local/bin/pebble');
        assert.deepEqual(terminalProfiles({ SystemRoot: 'C:\\Windows' }, () => false)[0].shellArgs, ['--distribution', 'Ubuntu', '--user', 'alex', '--exec', '/bin/bash', '--login']);
        fs.writeFileSync(file, '{"mode":"custom","distribution":"Ubuntu","user":"root","home":"/root"}');
        applyRuntime(loadRuntimeChoice(file));
        assert.match(RUNTIME.configError!, /not valid/);
        assert.deepEqual(terminalProfiles({ SystemRoot: 'C:\\Windows' }, () => false).map(p => p.id), ['PowerShell', 'Command Prompt']);
        assert.throws(() => validateRuntimeChoice({ mode: 'custom', distribution: '--user', user: 'alex', home: '/home/alex' }));
    } finally {
        applyRuntime({});
        fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.equal(RUNTIME.distribution, 'Pebble-Dev');
});

test('clangd arguments follow the runtime; the defaults of the app name Pebble-Dev', () => {
    const app = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../apps/desktop/package.json'), 'utf8'));
    const defaults: string[] = app.theia.frontend.config.preferences['clangd.arguments'];
    const { arguments: args, path: program } = clangdSettings(defaults, { kind: 'wsl', distribution: 'Ubuntu', user: 'alex', home: '/home/alex' });
    assert.deepEqual(args.slice(0, 4), ['--distribution', 'Ubuntu', '--user', 'alex']);
    assert.equal(program, undefined, 'still wsl.exe');
    assert.ok(args.some(a => a.startsWith('--query-driver=/home/alex/.local/share/pebble-sdk/')));
    assert.ok(!args.some(a => a.includes('/home/pebble') || a === 'Pebble-Dev'));
    assert.deepEqual(clangdSettings(defaults, { kind: 'wsl', distribution: 'Pebble-Dev', user: 'pebble', home: '/home/pebble' }).arguments, defaults);
    assert.deepEqual(clangdSettings(defaults, { kind: 'native', distribution: 'this computer', user: 'alex', home: '/home/alex' }), {
        path: '/usr/bin/clangd',
        arguments: ['--query-driver=/home/alex/.local/share/pebble-sdk/SDKs/*/toolchain/arm-none-eabi/bin/arm-none-eabi-*', '--header-insertion=never'],
    });
});

const row = (r: CheckReport, id: CheckId) => r.rows.find(x => x.id === id)!;

test('own distribution: every missing item says how to fix it, and passing rows say nothing', async () => {
    const f = fake();
    Object.assign(f.world, { tool: undefined, sdk: undefined, clangd: false, git: undefined, glibc: 'glibc 2.35', commands: [] });
    f.world.libraries = f.world.libraries.filter(l => !/SDL2/.test(l));
    const r = await checkRuntime(custom, f.host);
    const commands = (id: CheckId) => row(r, id).fix!.commands;
    assert.deepEqual(commands('node'), ['sudo apt install nodejs npm']);
    assert.deepEqual(commands('libraries'), ['sudo apt install libsdl2-2.0-0']);
    assert.deepEqual(commands('build-tools'), ['sudo apt install build-essential']);
    assert.deepEqual(commands('pebble-tool'), ['uv tool install pebble-tool']);
    assert.deepEqual(commands('sdk'), ['pebble sdk install 4.44']);
    assert.deepEqual(commands('clangd'), ['sudo apt install clangd']);
    assert.equal(row(r, 'pebble-tool').fix!.shell, 'wsl');
    assert.equal(row(r, 'git').fix!.shell, 'powershell');
    assert.equal(row(r, 'git').state, 'warn');
    for (const x of r.rows) {
        if (x.state === 'ok' || x.state === 'pending') { assert.equal(x.fix, undefined, x.id); } else {
            assert.ok(x.fix!.commands.length > 0 || x.fix!.links.length > 0 || x.fix!.note, x.id);
            for (const link of x.fix!.links) { assert.ok(link.url.startsWith('https://'), link.url); }
        }
    }
});

test('SDK toolchain: pending without an SDK, fails without its emulator', async () => {
    const f = fake();
    f.world.sdk = undefined;
    assert.equal(states(await checkRuntime(custom, f.host)).toolchain, 'pending');
    Object.assign(f.world, { sdk: '4.44', emulator: false });
    const r = await checkRuntime(custom, f.host);
    assert.equal(states(r).toolchain, 'fail');
    assert.equal(detail(r, 'toolchain'), 'not found in the active SDK: emulator');
    assert.deepEqual(row(r, 'toolchain').fix!.commands, ['pebble sdk uninstall 4.44', 'pebble sdk install 4.44']);
    assert.ok(!r.ready);
});

test('Git for Windows only warns, and is checked when WSL is not there', async () => {
    const f = fake();
    f.world.git = undefined;
    const r = await checkRuntime(custom, f.host);
    assert.equal(states(r).git, 'warn');
    assert.ok(r.ready);
    Object.assign(f.world, { installed: false, git: '2.47.0' });
    const none = await checkRuntime(custom, f.host);
    assert.equal(states(none).git, 'ok');
    assert.deepEqual(row(none, 'wsl').fix!.commands, ['wsl --install']);
    assert.deepEqual(gitPaths({ ProgramFiles: String.raw`C:\Program Files`, Path: String.raw`relative;D:\tools` }), [String.raw`C:\Program Files\Git\cmd\git.exe`, String.raw`D:\tools\git.exe`]);
});

test('Pebble-Dev is never fixed with sudo: its rows name its own script', async () => {
    const f = fake();
    Object.assign(f.world, { passwd: 'pebble:x:1000:1000::/home/pebble:/bin/bash', clangd: false, git: undefined });
    f.world.libraries = f.world.libraries.filter(l => !/sndio/.test(l));
    const r = await checkRuntime({ mode: 'managed' }, f.host);
    for (const id of ['libraries', 'clangd'] as const) {
        assert.equal(row(r, id).fix!.shell, 'powershell', id);
        assert.match(row(r, id).fix!.commands.join(), /create-runtime.ps1/, id);
        assert.doesNotMatch(row(r, id).fix!.commands.join(), /sudo|RuntimeArchive/, id);
    }
    assert.match(r.command!, /create-runtime.ps1/);
    assert.equal(row(r, 'git').fix!.commands.length, 0, 'Git is not part of Pebble-Dev');
    f.world.libraries = fake().world.libraries;
    assert.equal((await checkRuntime({ mode: 'managed' }, f.host)).command, undefined, 'a warning alone offers Runtime Setup no command');
    f.world.list = LIST.split('Pebble-Dev').join('Other');
    const missing = await checkRuntime({ mode: 'managed' }, f.host);
    assert.match(row(missing, 'distro').fix!.commands[0], /create-runtime.ps1/);
});

test('a missing Pebble-Dev in the installed app points at Runtime Setup, not at a runtime archive', async () => {
    const saved = process.env.PEBBLE_WORKBENCH_RESOURCES;
    try {
        delete process.env.PEBBLE_WORKBENCH_RESOURCES;
        assert.match(managedSetupHint(), /^Provision or repair it from the repository with: .*create-runtime\.ps1$/, 'a checkout keeps the script');
        process.env.PEBBLE_WORKBENCH_RESOURCES = 'C:\\Program Files\\Pebble Workbench\\resources';
        const f = fake();
        f.world.list = LIST.split('Pebble-Dev').join('Other');
        const fix = row(await checkRuntime({ mode: 'managed' }, f.host), 'distro').fix!;
        assert.deepEqual(fix.commands, []);
        for (const text of [fix.note!, managedSetupHint()]) {
            assert.match(text, /Pebble > Runtime Setup\.\.\.: choose Create a new development environment/);
            assert.match(text, /Details: C:\\Program Files\\Pebble Workbench\\resources\\docs\\setup\.md$/);
            assert.doesNotMatch(text, /archive|\.tar\.xz|SHA-256|RuntimeArchive/);
        }
    } finally {
        if (saved === undefined) { delete process.env.PEBBLE_WORKBENCH_RESOURCES; } else { process.env.PEBBLE_WORKBENCH_RESOURCES = saved; }
    }
});

// ---- RT01: statuses, required rows, timeouts and cancellation ----

const rowOf = (r: CheckReport, id: CheckId) => r.rows.find(row => row.id === id)!;
const statuses = (r: CheckReport) => Object.fromEntries(r.rows.map(row => [row.id, row.status])) as Record<CheckId, string>;

test('statuses say what was found; required is separate from the outcome', async () => {
    const f = fake();
    const ok = await checkRuntime(custom, f.host);
    assert.ok(ok.ready && !ok.functional);
    assert.ok(ok.rows.every(r => r.status === 'passed'), JSON.stringify(statuses(ok)));
    assert.deepEqual(ok.rows.filter(r => !r.required).map(r => r.id), ['build-tools', 'clangd', 'git']);
    assert.equal(rowOf(ok, 'node').version, '18.19.1');
    assert.equal(rowOf(ok, 'system').version, '2.39');
    assert.ok(rowOf(ok, 'sdk').expected?.includes('4.44'));

    f.world.installed = false;
    assert.equal(statuses(await checkRuntime(custom, f.host)).wsl, 'missing');
    f.world.installed = true;
    assert.equal(statuses(await checkRuntime({ ...custom, distribution: 'Nope' }, f.host)).distro, 'missing');
    assert.equal(statuses(await checkRuntime({ ...custom, distribution: 'Legacy' }, f.host)).distro, 'unsupported');
    assert.equal(statuses(await checkRuntime({ ...custom, user: 'sam' }, f.host)).user, 'missing');
    assert.equal(statuses(await checkRuntime({ ...custom, user: 'root' }, f.host)).user, 'incompatible');
    f.world.arch = 'aarch64';
    const arm = await checkRuntime(custom, f.host);
    assert.equal(statuses(arm).distro, 'unsupported');
    assert.equal(rowOf(arm, 'distro').version, 'aarch64');
    f.world.arch = 'x86_64';
    f.world.glibc = 'glibc 2.35';
    assert.equal(statuses(await checkRuntime(custom, f.host)).system, 'incompatible');
    f.world.glibc = 'glibc 2.39';
    f.world.sdk = '4.45';
    const other = await checkRuntime(custom, f.host);
    assert.deepEqual([statuses(other).sdk, rowOf(other, 'sdk').state, rowOf(other, 'sdk').deviation, other.ready], ['passed', 'ok', undefined, true]);
    f.world.sdk = '4.44';
    // Every version from the minimum on is used without a warning, also one that is older than the tested version.
    for (const [tool, detail] of [['5.3.0', /tested with 5\.4\.0/], ['5.4.0', /tested version/], ['5.5.0', /newer than the tested 5\.4\.0/]] as const) {
        f.world.tool = tool;
        const row = rowOf(await checkRuntime(custom, f.host), 'pebble-tool');
        assert.deepEqual([row.state, row.deviation], ['ok', undefined], tool);
        assert.match(row.detail, detail);
    }
    f.world.tool = '5.2.0';
    const below = rowOf(await checkRuntime(custom, f.host), 'pebble-tool');
    assert.deepEqual([below.state, below.deviation], ['warn', true]);
    f.world.tool = '5.0.0';
    const old = await checkRuntime(custom, f.host);
    assert.deepEqual([statuses(old)['pebble-tool'], rowOf(old, 'pebble-tool').state, old.ready], ['incompatible', 'fail', false]);
    f.world.tool = undefined;
    assert.equal(statuses(await checkRuntime(custom, f.host))['pebble-tool'], 'missing');
    f.world.tool = '5.3.0';
    f.world.clangd = false;
    const noClangd = await checkRuntime(custom, f.host);
    assert.deepEqual([statuses(noClangd).clangd, rowOf(noClangd, 'clangd').state, rowOf(noClangd, 'clangd').required, noClangd.ready], ['missing', 'warn', false, true]);
    f.world.emulator = false;
    assert.equal(statuses(await checkRuntime(custom, f.host)).toolchain, 'missing');
});

test('a command that does not answer makes its row broken and leaves the rest pending', async () => {
    const f = fake();
    const real = f.host.wsl;
    const slow: CheckHost = { ...f.host, wsl: async (args, timeoutMs, signal) => args.includes('/usr/bin/getconf') ? { exitCode: null, stdout: '', stderr: '', timedOut: true } : real(args, timeoutMs, signal) };
    const r = await checkRuntime(custom, slow);
    assert.deepEqual([statuses(r).system, statuses(r).node, statuses(r).sdk, r.ready], ['broken', 'pending', 'pending', false]);
    assert.match(detail(r, 'system'), /did not answer in time/);
    // WSL itself not answering to the list command.
    const hung: CheckHost = { ...f.host, wsl: async () => ({ exitCode: null, stdout: '', stderr: '', timedOut: true }) };
    assert.equal(statuses(await checkRuntime(custom, hung)).wsl, 'broken');
});

test('cancelling stops the checks: the row in progress and the rest say cancelled', async () => {
    const f = fake();
    const abort = new AbortController();
    const real = f.host.wsl;
    const host: CheckHost = { ...f.host, wsl: async (args, timeoutMs, signal) => { if (args.includes('/sbin/ldconfig')) { abort.abort(); } return real(args, timeoutMs, signal); } };
    const r = await checkRuntime(custom, host, { signal: abort.signal });
    assert.equal(statuses(r).user, 'passed');
    assert.equal(statuses(r).libraries, 'cancelled');
    assert.equal(statuses(r).sdk, 'cancelled');
    assert.ok(!r.ready && !r.choice);
    assert.equal(rowOf(r, 'libraries').state, 'pending');
    // Cancelled before anything ran.
    const early = new AbortController();
    early.abort();
    const none = await checkRuntime(custom, fake().host, { signal: early.signal });
    assert.ok(none.rows.filter(row => row.id !== 'git').every(row => row.status === 'cancelled'), JSON.stringify(statuses(none)));
});

test('commands in the distribution run under a known HOME and PATH', async () => {
    const f = fake();
    await checkRuntime(custom, f.host);
    const inside = f.calls.filter(c => c.includes('--exec') && c[c.indexOf('--exec') + 1] === '/usr/bin/env');
    assert.ok(inside.length > 10);
    for (const call of inside) {
        const words = call.slice(call.indexOf('--exec') + 2);
        assert.equal(words[0], 'HOME=/home/alex');
        assert.match(words[1], /^PATH=\/home\/alex\/\.local\/bin:\/usr\/local\/sbin:/);
        assert.ok(!words[1].includes('/mnt/'));
    }
    // Only the account lookup, which has to run before the home folder is known, goes without.
    assert.deepEqual(f.calls.filter(c => c.includes('--exec') && c[c.indexOf('--exec') + 1] !== '/usr/bin/env').map(c => c[c.indexOf('--exec') + 1]), ['/usr/bin/getent']);
});

test('a home folder with "=" is refused, so /usr/bin/env cannot take the tool path for an assignment', async () => {
    const { loginUsers, parsePasswd } = await import('./runtime-archive.js');
    assert.throws(() => validateRuntimeChoice({ mode: 'custom', distribution: 'Ubuntu', user: 'alex', home: '/home/a=b' }), /home folder/);
    assert.deepEqual(validateRuntimeChoice({ mode: 'custom', distribution: 'Ubuntu', user: 'alex', home: '/home/alex/' }), { mode: 'custom', distribution: 'Ubuntu', user: 'alex', home: '/home/alex' });
    assert.deepEqual(loginUsers(parsePasswd('eq:x:1000:1000::/home/a=b:/bin/bash\nok:x:1001:1001::/home/ok:/bin/bash\n')).map(u => u.name), ['ok']);
});

test('a user whose home folder the saved choice would refuse is not ready', async () => {
    for (const home of ['/home/a=b', '/']) {
        const f = fake();
        f.world.passwd = `alex:x:1000:1000::${home}:/bin/bash`;
        const r = await checkRuntime(custom, f.host);
        assert.equal(states(r).user, 'fail', home);
        assert.match(detail(r, 'user'), /cannot be used/);
        assert.equal(r.ready, false);
        assert.equal(r.choice, undefined);
    }
    // A home with a trailing slash is used without it, as the saved choice is.
    const f = fake();
    f.world.passwd = 'alex:x:1000:1000::/home/alex/:/bin/bash';
    assert.deepEqual((await checkRuntime(custom, f.host)).choice, { mode: 'custom', distribution: 'Ubuntu', user: 'alex', home: '/home/alex' });
});

test('a saved home of only slashes is refused', () => {
    for (const home of ['/', '//', '///']) {
        assert.throws(() => validateRuntimeChoice({ mode: 'custom', distribution: 'Ubuntu', user: 'alex', home }), /home folder/, home);
    }
});

test('Git for Windows is not looked for in root-relative PATH folders', () => {
    assert.deepEqual(gitPaths({ Path: String.raw`\tools;\\server\share\bin;E:\git\cmd;\\` }), [String.raw`\\server\share\bin\git.exe`, String.raw`E:\git\cmd\git.exe`]);
    assert.deepEqual(gitPaths({ ProgramFiles: String.raw`\Program Files` }), []);
});

// ---- This computer itself (a native runtime) ----

const native = { mode: 'native' } as const;
const LINUX = ['/usr/bin/apt', '/usr/bin/python3', '/usr/bin/pgrep'];
const nativeRow = (report: CheckReport, id: CheckId) => report.rows.find(r => r.id === id)!;

test('native: everything there is ready, and nothing in the report is about Windows or WSL', async () => {
    const { world, host } = fake();
    world.files = LINUX;
    world.commands.push('/usr/local/bin/uv', '/usr/bin/git');
    const report = await checkRuntime(native, host);
    assert.equal(report.ready, true, JSON.stringify(report.rows));
    assert.equal(report.choice, undefined);
    assert.deepEqual(report.rows.map(r => r.id), ['system', 'node', 'libraries', 'build-tools', 'pebble-tool', 'sdk', 'toolchain', 'system-tools', 'uv', 'clangd', 'git']);
    world.files = [];
    Object.assign(world, { commands: [], libraries: [], tool: undefined, sdk: undefined, clangd: false, glibc: 'glibc 2.35' });
    const empty = await checkRuntime(native, host);
    assert.equal(empty.ready, false);
    assert.doesNotMatch(JSON.stringify(empty), /WSL|wsl|Windows|distribution|Change environment|powershell/);
});

test('native: a missing package is shown with the command of the system\'s package manager', async () => {
    const { world, host } = fake();
    world.files = LINUX;
    world.libraries = world.libraries.filter(l => !/SDL2|sndio/.test(l));
    const fixes = async () => { const r = nativeRow(await checkRuntime(native, host), 'libraries'); return [r.state, r.fix!.shell, r.fix!.commands, r.fix!.links[0].url.split('#')[1]]; };
    assert.deepEqual(await fixes(), ['fail', 'terminal', ['sudo apt install libsdl2-2.0-0 libsndio7.0'], 'ubuntu']);
    world.files = ['/usr/bin/dnf', '/usr/bin/python3'];
    assert.deepEqual(await fixes(), ['fail', 'terminal', ['sudo dnf install SDL2 sndio'], 'fedora']);
    assert.deepEqual(nativeRow(await checkRuntime(native, host), 'system-tools').fix!.commands, ['sudo dnf install procps-ng']);
    // Neither: the names only, never a command that cannot work.
    world.files = [];
    const other = nativeRow(await checkRuntime(native, host), 'libraries').fix!;
    assert.deepEqual(other.commands, []);
    assert.match(other.note!, /package manager of your system: libsdl2-2\.0-0, libsndio7\.0/);
});

test('native: the system has to be new enough and of a known architecture', async () => {
    const { world, host } = fake();
    world.files = LINUX;
    world.glibc = 'glibc 2.35';
    const old = nativeRow(await checkRuntime(native, host), 'system');
    assert.deepEqual([old.status, /Ubuntu 24\.04, Fedora 39 or newer/.test(old.detail)], ['incompatible', true]);
    world.glibc = 'glibc 2.39';
    world.arch = 'aarch64';
    assert.deepEqual([nativeRow(await checkRuntime(native, host), 'system').state], ['warn']);
    world.arch = 'riscv64';
    assert.equal(nativeRow(await checkRuntime(native, host), 'system').status, 'unsupported');
});

test('the checks of a distribution have no rows of a native runtime', async () => {
    const report = await checkRuntime(custom, fake().host);
    assert.equal(report.ready, true);
    assert.ok(!report.rows.some(r => r.id === 'uv' || r.id === 'system-tools'));
    assert.equal(nativeRow(report, 'git').label, 'Git for Windows (optional)');
});
