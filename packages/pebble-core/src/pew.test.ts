import { TestContext, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { linuxArgument, pewPebble, quoteSh, quoteWindows, splitWindowsArguments } from './pew-pebble.js';
import { WslResult, applyRuntime } from './wsl.js';

// The command pew: apps/desktop/scripts/pew.js, its launchers (resources/bin) and the installer's PATH edit
// (resources/user-path.ps1). The launchers run in a temporary folder that looks like an installed app, with Node.js as
// the app. The PATH edit runs on a test key under HKCU\Software\PebbleWorkbenchTest, never on the user's environment.

const DESKTOP = path.resolve(__dirname, '..', '..', '..', 'apps', 'desktop');
const BIN = path.join(DESKTOP, 'resources', 'bin');
const WINDOWS = process.platform === 'win32';
const SYSTEM32 = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
const PS = path.win32.join(SYSTEM32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const GIT_BASH = path.join(process.env.ProgramFiles ?? '', 'Git', 'bin', 'bash.exe');

interface Pew {
    readArguments(argv: string[], commandLine?: string): string[];
    plan(args: string[], version: string): { text?: string; error?: string; args?: string[] };
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
const pew = require(path.join(DESKTOP, 'scripts', 'pew.js')) as Pew;

test('pew: help, version and paths', t => {
    const help = pew.plan(['--help'], '1.2.3').text ?? '';
    assert.match(help, /^Pebble Workbench 1\.2\.3\npew! pew! pew!\.\.\n\nUsage: pew \[file or folder\]\n/);
    assert.deepEqual(help.split('\n').filter(l => l.length > 80 || /[^ -~]/.test(l)), [], 'fits every terminal');
    for (const args of [['-h'], ['-help'], ['.', '-help'], ['-x', '--help']]) { assert.equal(pew.plan(args, '1.2.3').text, help, args.join(' ')); }
    for (const option of ['-v', '-version', '--version']) { assert.equal(pew.plan(['.', option], '1.2.3').text, 'Pebble Workbench 1.2.3\n'); }
    for (const option of ['-x', '-helpme', '-']) { assert.deepEqual(pew.plan(['.', option], '1'), { error: `unknown option "${option}".\nRun "pew --help" to see what you can use.` }); }

    const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pebble-pew-help-')));
    const before = process.cwd();
    t.after(() => { process.chdir(before); fs.rmSync(folder, { recursive: true, force: true }); });
    process.chdir(folder);
    assert.equal(pew.plan(['help'], '1.2.3').text, help);
    for (const args of [['./help'], ['--', 'help']]) { assert.match(pew.plan(args, '1').error ?? '', /there is no file or folder/); }
    fs.mkdirSync('help');
    for (const args of [['help'], ['./help'], ['--', 'help']]) { assert.equal(pew.plan(args, '1').args?.[0], path.join(folder, 'help')); }
    process.chdir(before);

    assert.deepEqual(pew.plan([], '1'), { args: [] });
    assert.deepEqual(pew.plan(['.'], '1'), { args: [process.cwd()] });
    assert.deepEqual(pew.plan(['--a=b', __filename], '1'), { args: [__filename, '--a=b'] }, 'the path comes first');
    assert.match(pew.plan(['no such file'], '1').error ?? '', /there is no file or folder "no such file"/);
    assert.match(pew.plan([''], '1').error ?? '', /there is no file or folder ""/);
    assert.match(pew.plan(['.', '..'], '1').error ?? '', /only one/);
    assert.match(pew.plan(['--', '--version'], '1').error ?? '', /"--version"/, 'after --, everything is a path');
});

test('pew: the command line that PowerShell gives to cmd.exe', () => {
    const read = (args: string) => pew.readArguments([], `"C:\\My Apps\\bin\\pew.cmd" ${args}"`);
    assert.deepEqual(read(''), []);
    assert.deepEqual(read('.\\R&D%PATH%^! --a=b'), ['.\\R&D%PATH%^!', '--a=b']);
    assert.deepEqual(read('"C:\\My Folder\\" -v'), ['C:\\My Folder\\', '-v']);
    assert.deepEqual(pew.readArguments([], 'pew.cmd"'), []);
});

// Arguments that a shell, a launcher or wsl.exe could change. None of them is a path.
const FREE = ['a b', 'R&D', '%NoSuch% 100%', '!x! ^y^', '(z) | < >', 'it\u2019s Zo\u00eb \u20ac', '', '{"a": "b c", "d": [1, "x&y"]}', 'say "hi"', 'end\\', 'two words\\', '\\"', '--key=C:\\x', 'https://x.example/a?b=c&d', '--help', '-v', '--', '*'];

test('pew pebble: Windows command lines', () => {
    for (const args of [FREE, ['""'], ['a\\\\"b\\\\', '"'], []]) { assert.deepEqual(splitWindowsArguments(args.map(quoteWindows).join(' ')), args); }
    // Many backslashes must not take long.
    const many = '\\'.repeat(200_000), started = Date.now();
    assert.equal(quoteWindows(`${many} a`), `"${many} a"`);
    assert.equal(quoteWindows(` ${many}`), `" ${many}${many}"`);
    assert.ok(Date.now() - started < 1000);
    const cases: [string, string[]][] = [
        ['  a\t b ', ['a', 'b']],
        ['"C:\\My Folder\\" -v', ['C:\\My Folder\\', '-v']],
        ['".\\a b\\"', ['.\\a b\\']],
        ['"C:\\My Folder\\\\" -v', ['C:\\My Folder\\', '-v']],
        ['"say \\" hi"', ['say " hi']],
        ['"{""a"": 1}"', ['{"a": 1}']],
        ['--name="a b"c', ['--name=a bc']],
        ['"open', ['open']],
    ];
    for (const [line, args] of cases) { assert.deepEqual(splitWindowsArguments(line), args, line); }
});

test('pew pebble: only arguments that are Windows paths change', () => {
    const convert = (arg: string, gitBash = false) => linuxArgument(arg, gitBash, f => f === 'build\\x.pbw');
    for (const arg of [...FREE, 'a\\nb', 'C:', 'C:x.pbw', '{"p": "C:\\\\x"}', 'C:\\x and D:\\y', '\\\\server\\share\\x', '\\d+', '/c/x', 'build/x.pbw', 'other\\x.pbw']) { assert.equal(convert(arg), arg); }
    const paths = { 'C:\\apps\\my app.pbw': '/mnt/c/apps/my app.pbw', 'd:/x': '/mnt/d/x', 'C:\\': '/mnt/c/', '.\\build\\x.pbw': './build/x.pbw', '..\\Zo\u00eb\\': '../Zo\u00eb/', 'build\\x.pbw': 'build/x.pbw' };
    for (const [arg, wanted] of Object.entries(paths)) { assert.equal(convert(arg), wanted); }
    assert.equal(convert('/c/My Apps/x', true), '/mnt/c/My Apps/x');
    assert.equal(convert('/usr/x', true), '/usr/x');
});

test('pew pebble: the command for the chosen distribution, and clear messages without one', { skip: !WINDOWS }, async t => {
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pebble-pew-data-'));
    const before = process.env.PEBBLE_WORKBENCH_DATA_DIR;
    process.env.PEBBLE_WORKBENCH_DATA_DIR = data;
    t.after(() => {
        if (before === undefined) { delete process.env.PEBBLE_WORKBENCH_DATA_DIR; } else { process.env.PEBBLE_WORKBENCH_DATA_DIR = before; }
        applyRuntime({});
        fs.rmSync(data, { recursive: true, force: true });
    });
    fs.mkdirSync(path.join(data, 'ide'));
    const save = (text: string) => fs.writeFileSync(path.join(data, 'ide', 'runtime.json'), text);
    const answer = (args: string[], shell: 'cmd' | 'sh', stdout = '/mnt/c/x\n/home/sam\n/home/sam/tools/pebble\n', exitCode = 0, cwd = 'C:\\x') =>
        pewPebble({ args, shell, cwd }, async () => ({ stdout, exitCode }) as WslResult);
    save('{"mode":"custom","distribution":"My-Linux","user":"sam","home":"/home/sam"}');
    const start = '--distribution My-Linux --user sam --exec /usr/bin/env HOME=/home/sam PATH=';
    const line = await answer(['install', 'C:\\a b\\x.pbw'], 'cmd');
    assert.ok(line.startsWith(start) && line.endsWith(' /home/sam/.local/bin/pebble install "/mnt/c/a b/x.pbw"'), line);
    assert.ok((await answer([], 'cmd')).endsWith(' /home/sam/.local/bin/pebble'));
    assert.match(await answer(['Zo\u00eb "x"'], 'cmd'), /^[ -~]+ %2Fhome%2Fsam%2F\.local%2Fbin%2Fpebble Zo%C3%AB%20%22x%22$/, 'cmd.exe gets ASCII only');
    assert.ok((await answer(["it's", '/c/x', 'Zo\u00eb'], 'sh')).endsWith(` '/home/sam/.local/bin/pebble' 'it'\\''s' '/mnt/c/x' 'Zo\u00eb'`));

    const setup = /Open Runtime Setup in Pebble Workbench\.$/;
    await assert.rejects(answer([], 'cmd', '', 1), setup);
    await assert.rejects(answer([], 'cmd', 'There is no distribution with the supplied name.\r\n', 4294967295), /"My-Linux" with the user "sam" is missing.*Runtime Setup/);
    await assert.rejects(pewPebble({ args: [], shell: 'cmd', cwd: 'C:\\x' }, async () => { throw new Error('ENOENT'); }), setup);
    await assert.rejects(answer([], 'cmd', '/mnt/c/x\n/home/sam\n', 1), /tool is not installed in "My-Linux".*Runtime Setup/);
    await assert.rejects(answer([], 'sh', '/home/sam\n/home/sam\n/home/sam/tools/pebble\n', 0, 'Z:\\x'), /cannot reach the current folder/);
    await answer([], 'sh', '/home/sam\n/home/sam\n/home/sam/tools/pebble\n', 0, '\\\\wsl.localhost\\My-Linux\\home\\sam');
    await assert.rejects(answer([], 'sh', '/home/sam\n/home/sam\n/home/sam/tools/pebble\n', 0, '\\\\wsl$\\Other\\home'), /cannot reach the current folder/);
    await assert.rejects(answer([], 'cmd', undefined, 0, process.env.SystemRoot), /network folder/);
    await assert.rejects(answer(['x'.repeat(8000)], 'cmd'), /too long/);
    save('{');
    await assert.rejects(answer([], 'cmd'), setup);
    save('{"mode":"managed"}');
    assert.match(await answer([], 'cmd'), /^--distribution Pebble-Dev --user pebble /);
});

// -EncodedCommand: the text does not depend on the code page.
const powershell = (script: string) => ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(`$ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; ${script}; exit $LASTEXITCODE`, 'utf16le').toString('base64')];

/** A temporary folder that looks like an installed app, with Node.js as the app and the real launchers. */
function fakeApp(t: TestContext): { app: string; scripts: string } {
    const app = fs.mkdtempSync(path.join(os.tmpdir(), 'pebble-pew-Zo\u00eb & (x) '));
    t.after(() => fs.rmSync(app, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
    const scripts = path.join(app, 'resources', 'app.asar', 'scripts');
    fs.mkdirSync(scripts, { recursive: true });
    fs.mkdirSync(path.join(app, 'bin'));
    const exe = path.join(app, WINDOWS ? 'Pebble Workbench.exe' : 'pebble-workbench');
    try { fs.linkSync(process.execPath, exe); } catch { fs.copyFileSync(process.execPath, exe); }
    // As in the repository, whatever the checkout made of the line endings.
    fs.writeFileSync(path.join(app, 'bin', 'pew'), fs.readFileSync(path.join(BIN, 'pew.sh'), 'utf8').replaceAll('\r\n', '\n'), { mode: 0o755 });
    fs.copyFileSync(path.join(BIN, 'pew.cmd'), path.join(app, 'bin', 'pew.cmd'));
    return { app, scripts };
}

test('pew: the launchers pass every argument on unchanged', { timeout: 120_000 }, t => {
    const { app, scripts } = fakeApp(t);
    fs.writeFileSync(path.join(scripts, 'pew.js'), `const { readArguments } = require(${JSON.stringify(path.join(DESKTOP, 'scripts', 'pew.js'))});
        process.stdout.write(JSON.stringify([process.env.ELECTRON_RUN_AS_NODE, ...readArguments(process.argv.slice(2), process.env.PEW_COMMAND_LINE)]));
        process.exitCode = 7;`);

    const run = (command: string, args: string[], options = {}) => {
        const env = { ...process.env, PEW: path.join(app, 'bin', 'pew'), PEW_COMMAND_LINE: 'left over' };
        const r = spawnSync(command, args, { encoding: 'utf8', timeout: 60_000, windowsHide: true, env, ...options });
        assert.equal(r.status, 7, `${r.stdout}${r.stderr}`);
        return JSON.parse(r.stdout) as string[];
    };
    const args = ['.', 'a b', 'R&D', 'a&echo injected', '%PATH%', '100% !x! ^y^', '(z)', 'it\u2019s Zo\u00eb', '--name=a b', 'C:\\x'];
    if (!WINDOWS) {
        const link = path.join(app, 'link');
        fs.symlinkSync(path.join(app, 'bin', 'pew'), link);
        assert.deepEqual(run(link, [...args, '"q" $HOME `id`']), ['1', ...args, '"q" $HOME `id`']);
        return;
    }
    const quoted = (list: string[], quote: string) => list.map(a => `${quote}${a}${quote}`).join(' ');
    assert.deepEqual(run(PS, powershell(`& "$env:PEW.cmd" ${quoted(args.map(a => a.replaceAll('\u2019', '\u2019\u2019')), "'")}`)), ['1', ...args], 'PowerShell');
    assert.deepEqual(run(PS, powershell(`& "$env:PEW.cmd" 'C:\\My Folder\\'`)), ['1', 'C:\\My Folder\\'], 'PowerShell, trailing backslash');
    // At the prompt, %NAME% is replaced before pew starts, so it is not in this list.
    const typed = args.filter(a => a !== '%PATH%');
    // "call" as from another batch file: what follows must still run.
    const cmd = (line: string) => run(path.join(SYSTEM32, 'cmd.exe'), ['/d', '/v:off', '/s', '/c', `"${line}"`], { windowsVerbatimArguments: true });
    assert.deepEqual(cmd(`"%PEW%.cmd" ${quoted(typed, '"')}`), ['1', ...typed], 'Command Prompt');
    assert.deepEqual(cmd('"%PEW%.cmd" "C:\\My Folder\\"'), ['1', 'C:\\My Folder\\'], 'Command Prompt, trailing backslash');
    const batch = path.join(app, 'caller.cmd');
    fs.writeFileSync(batch, '@call "%PEW%.cmd" "a b"\r\n@if not %ERRORLEVEL%==7 exit /b 1\r\n@exit /b 7\r\n');
    assert.deepEqual(run(PS, powershell(`& '${batch}'`)), ['1', 'a b'], 'another batch file');
    if (fs.existsSync(GIT_BASH)) { assert.deepEqual(run(GIT_BASH, ['-c', '"$PEW" "$@"', 'bash', ...args]), ['1', ...args], 'Git Bash'); }
});

test('pew pebble: the launchers run the command with its arguments, input, output and exit code', { timeout: 120_000 }, t => {
    const { app, scripts } = fakeApp(t);
    for (const f of ['package.json', 'scripts/pew.js']) { fs.copyFileSync(path.join(DESKTOP, f), path.join(scripts, '..', f)); }
    // Stands in for the pebble tool, on Windows for wsl.exe with it: shows what arrived.
    const tool = path.join(app, 'tool.js');
    fs.writeFileSync(tool, `#!${process.execPath}
        let args = process.argv.slice(2);
        const decode = args.indexOf('-c');
        if (decode >= 0) { args = args.slice(decode + 2).map(decodeURIComponent); }
        args = args.slice(args.findIndex(a => a.endsWith('/bin/pebble')) + 1);
        process.stdout.write(JSON.stringify({ args, input: require('fs').readFileSync(0, 'utf8') }));
        process.stderr.write('error text');
        process.exitCode = 7;`, { mode: 0o755 });
    // The real module, with an answer in place of the question to WSL.
    const backend = path.join(app, 'resources', 'app.asar', 'lib', 'backend');
    fs.mkdirSync(backend, { recursive: true });
    fs.writeFileSync(path.join(backend, 'pew-pebble.cjs'), `const core = require(${JSON.stringify(path.join(__dirname, 'pew-pebble.js'))});
        const look = async () => process.env.PEW_TEST_MISSING ? { stdout: '', exitCode: 1 } : { stdout: '/mnt/c/x\\n/home/pebble\\n/tool\\n', exitCode: 0 };
        exports.splitWindowsArguments = core.splitWindowsArguments;
        exports.pewPebble = async request => (await core.pewPebble(request, look)).replace(/^'[^']*wsl\\.exe'/i, () => ${JSON.stringify(`${quoteSh(process.execPath)} ${quoteSh(tool)}`)});`);
    const launcher = path.join(app, 'bin', 'pew.cmd');
    const text = fs.readFileSync(launcher, 'utf8');
    assert.ok(text.includes('"%SystemRoot%\\System32\\wsl.exe"'));
    fs.writeFileSync(launcher, text.replace('"%SystemRoot%\\System32\\wsl.exe"', '"%PEW_NODE%" "%PEW_APP%\\tool.js"'));

    const home = path.join(app, 'home');
    fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
    if (!WINDOWS) { fs.symlinkSync(tool, path.join(home, '.local', 'bin', 'pebble')); }
    const { XDG_DATA_HOME: _data, XDG_BIN_HOME: _bin, ...inherited } = process.env;
    const env = { ...inherited, PEW: path.join(app, 'bin', 'pew'), PEBBLE_WORKBENCH_DATA_DIR: path.join(app, 'data'), ...WINDOWS ? {} : { HOME: home } };
    const run = (command: string, args: string[], options = {}) => spawnSync(command, args, { encoding: 'utf8', timeout: 60_000, windowsHide: true, env, input: 'typed\n', ...options });
    const check = (name: string, r: ReturnType<typeof run>, args: string[]) => {
        assert.equal(r.status, 7, `${name}: ${r.stdout}${r.stderr}`);
        assert.deepEqual(JSON.parse(r.stdout.replace('\\r\\n', '\\n')), { args, input: 'typed\n' }, name);
        assert.equal(r.stderr, 'error text', name);
    };
    if (!WINDOWS) {
        const args = [...FREE, 'C:\\x', '$HOME `id`', 'a\nb'];
        check('sh', run(env.PEW, ['pebble', ...args]), args);
        check('sh, no arguments', run(env.PEW, ['pebble']), []);
        fs.rmSync(path.join(home, '.local', 'bin', 'pebble'));
        // A pebble elsewhere on this computer is found on purpose, so only without one there is a message.
        const missing = run(env.PEW, ['pebble', '--version']);
        if (missing.status !== 0) { assert.match(missing.stderr, /^pew: the Pebble tool is not installed\. Open Runtime Setup/); }
        return;
    }
    const args = [...FREE, 'C:\\a b\\x.pbw', '.\\Zo\u00eb.pbw'];
    const wanted = [...FREE, '/mnt/c/a b/x.pbw', './Zo\u00eb.pbw'];
    // Windows PowerShell adds quotes around spaces only: a quote is written \", and an empty argument "".
    const inPowerShell = (a: string) => `'${(a === '' ? '""' : a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, /\s/.test(a) ? '$1$1' : '$1')).replaceAll('\u2019', '\u2019\u2019')}'`;
    check('PowerShell', run(PS, powershell(`$input | & "$env:PEW.cmd" pebble ${args.map(inPowerShell).join(' ')}`)), wanted);
    check('PowerShell, trailing backslash', run(PS, powershell(`$input | & "$env:PEW.cmd" pebble install 'C:\\My Folder\\' -v`)), ['install', '/mnt/c/My Folder/', '-v']);
    const cmd = (line: string, options = {}) => run(path.join(SYSTEM32, 'cmd.exe'), ['/d', '/v:off', '/s', '/c', `"${line}"`], { windowsVerbatimArguments: true, ...options });
    // Command Prompt does not know \", so & and the like inside such quotes are its own; "" works for both.
    check('Command Prompt', cmd(`"%PEW%.cmd" pebble ${args.map(a => `"${a.replace(/(\\*)"/g, '$1$1""').replace(/(\\+)$/, '$1$1')}"`).join(' ')}`), wanted);
    check('Command Prompt, no arguments', cmd('"%PEW%.cmd" pebble'), []);
    if (fs.existsSync(GIT_BASH)) { check('Git Bash', run(GIT_BASH, ['-c', `"$PEW" pebble ${[...args, '/c/x', '--a=/b'].map(quoteSh).join(' ')}`]), [...wanted, '/mnt/c/x', '--a=/b']); }

    const without = { env: { ...env, PEW_TEST_MISSING: '1' } };
    for (const [name, r] of Object.entries({ 'Command Prompt': cmd('"%PEW%.cmd" pebble build', without), PowerShell: run(PS, powershell('& "$env:PEW.cmd" pebble build'), without), ...fs.existsSync(GIT_BASH) ? { 'Git Bash': run(GIT_BASH, ['-c', '"$PEW" pebble build'], without) } : {} })) {
        assert.equal(r.status, 1, name);
        assert.equal(r.stdout, '', name);
        assert.match(r.stderr, /^pew: the WSL distribution "Pebble-Dev" [^\n]* Open Runtime Setup in Pebble Workbench\.\r?\n$/, name);
    }
    // Only the word pebble is special.
    const folder = cmd('"%PEW%.cmd" "pebble x"', { cwd: app });
    assert.match(folder.stderr, /there is no file or folder "pebble x"/);
});

test('installer: the PATH edit changes only its own entry', { skip: !WINDOWS, timeout: 120_000 }, () => {
    const key = `Software\\PebbleWorkbenchTest\\Path-${randomUUID().slice(0, 8)}`;
    const folder = 'C:\\Zo\u00eb & Co\\Programs\\Pebble Workbench\\bin';
    const long = (length: number) => { let s = 'C:\\first'; while (s.length < length) { s += `;%USERPROFILE%\\tools\\${s.length}`; } return s; };
    // value (null: no PATH), type, value after Add (undefined: unchanged), value after Remove (undefined: the original)
    const cases: [string, string | null, string, string?, (string | null)?][] = [
        ['missing', null, 'ExpandString', folder],
        ['empty', '', 'String', `${folder};`],
        ['REG_SZ', 'C:\\a;C:\\b', 'String', `C:\\a;C:\\b;${folder}`],
        ['REG_EXPAND_SZ', '%USERPROFILE%\\a;%NoSuch%\\b', 'ExpandString', `%USERPROFILE%\\a;%NoSuch%\\b;${folder}`],
        ['separator at the end', '%USERPROFILE%\\a;', 'ExpandString', `%USERPROFILE%\\a;${folder};`],
        ['empty entries', ';;C:\\a;; C:\\b ;;', 'ExpandString', `;;C:\\a;; C:\\b ;;${folder};`],
        ['over 2,048 characters', long(2100), 'ExpandString', `${long(2100)};${folder}`],
        ['over 8,192 characters', long(9000), 'ExpandString', `${long(9000)};${folder}`],
        ['too long for Windows', long(32_740), 'ExpandString'],
        ['present', `C:\\a;${folder};C:\\b`, 'ExpandString', undefined, 'C:\\a;C:\\b'],
        ['present in another case', `C:\\a;${folder.toUpperCase()}`, 'String', undefined, 'C:\\a'],
        ['present with a backslash', `${folder}\\;C:\\b`, 'ExpandString', undefined, 'C:\\b'],
        ['similar folders', `${folder}2;${path.win32.dirname(folder)}`, 'ExpandString', `${folder}2;${path.win32.dirname(folder)};${folder}`],
        ['another type', 'C:\\a', 'MultiString'],
    ];
    // One process makes, changes and reads the key. Add runs twice: the second time it must find its entry.
    const script = `
        $ErrorActionPreference = 'Stop'
        [Console]::OutputEncoding = [Text.Encoding]::UTF8
        $in = [IO.File]::ReadAllText($env:PEW_TEST_CASES) | ConvertFrom-Json
        $k = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($in.key)
        function Read-Path { if ($null -eq $k.GetValue('Path')) { return 'null' }; [string]$k.GetValueKind('Path') + '|' + (@($k.GetValue('Path', '', 'DoNotExpandEnvironmentNames')) -join '|') }
        try {
            $results = foreach ($c in $in.cases) {
                $k.DeleteValue('Path', $false)
                if ($null -ne $c[1]) { $v = if ($c[2] -eq 'MultiString') { ,[string[]]@($c[1]) } else { $c[1] }; $k.SetValue('Path', $v, $c[2]) }
                $k.SetValue('Other', 'stays')
                $r = @(foreach ($action in 'Add', 'Add', 'Remove', 'Remove') { $null = & $in.script -Action $action -Folder $in.folder -Key $in.key; $LASTEXITCODE; Read-Path })
                [pscustomobject]@{ r = $r; other = $k.GetValue('Other') }
            }
        } finally {
            $k.Dispose()
            [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($in.key)
        }
        ConvertTo-Json -Compress -Depth 5 @($results)`;
    const file = path.join(os.tmpdir(), `pebble-pew-path-${randomUUID()}.json`);
    fs.writeFileSync(file, JSON.stringify({ key, folder, script: path.join(DESKTOP, 'resources', 'user-path.ps1'), cases }));
    let results: { r: (string | number)[]; other: string }[];
    try {
        const r = spawnSync(PS, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8', timeout: 100_000, windowsHide: true, maxBuffer: 1 << 24, env: { ...process.env, PEW_TEST_CASES: file } });
        assert.equal(r.status, 0, r.stderr);
        results = JSON.parse(r.stdout);
    } finally {
        fs.rmSync(file, { force: true });
    }
    assert.equal(results.length, cases.length);
    cases.forEach(([name, value, kind, added, removed = value], i) => {
        const text = (v: string | null) => v === null ? 'null' : `${kind}|${v}`;
        const refused = name === 'too long for Windows' || name === 'another type';
        const [add, afterAdd, again, afterAgain, remove, afterRemove, last, afterLast] = results[i].r;
        assert.equal(add, refused ? 1 : added === undefined ? 3 : 0, `${name}: add`);
        assert.equal(afterAdd, text(added ?? value), `${name}: after add`);
        assert.deepEqual([again, afterAgain], [refused ? 1 : 3, afterAdd], `${name}: add again`);
        assert.equal(remove, name === 'another type' ? 1 : name === 'too long for Windows' ? 3 : 0, `${name}: remove`);
        assert.equal(afterRemove, text(removed), `${name}: after remove`);
        assert.deepEqual([last, afterLast], [name === 'another type' ? 1 : 3, afterRemove], `${name}: remove again`);
        assert.equal(results[i].other, 'stays', `${name}: other values`);
    });
});
