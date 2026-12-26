import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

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

test('pew: help, version and paths', () => {
    assert.match(pew.plan(['--help'], '1.2.3').text ?? '', /^Usage: pew/);
    assert.equal(pew.plan(['.', '-v'], '1.2.3').text, 'Pebble Workbench 1.2.3\n');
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

test('pew: the launchers pass every argument on unchanged', { timeout: 120_000 }, t => {
    const app = fs.mkdtempSync(path.join(os.tmpdir(), 'pebble-pew-Zo\u00eb & (x) '));
    t.after(() => fs.rmSync(app, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
    const scripts = path.join(app, 'resources', 'app.asar', 'scripts');
    fs.mkdirSync(scripts, { recursive: true });
    fs.mkdirSync(path.join(app, 'bin'));
    fs.writeFileSync(path.join(scripts, 'pew.js'), `const { readArguments } = require(${JSON.stringify(path.join(DESKTOP, 'scripts', 'pew.js'))});
        process.stdout.write(JSON.stringify([process.env.ELECTRON_RUN_AS_NODE, ...readArguments(process.argv.slice(2), process.env.PEW_COMMAND_LINE)]));
        process.exitCode = 7;`);
    const exe = path.join(app, WINDOWS ? 'Pebble Workbench.exe' : 'pebble-workbench');
    try { fs.linkSync(process.execPath, exe); } catch { fs.copyFileSync(process.execPath, exe); }
    // As in the repository, whatever the checkout made of the line endings.
    fs.writeFileSync(path.join(app, 'bin', 'pew'), fs.readFileSync(path.join(BIN, 'pew.sh'), 'utf8').replaceAll('\r\n', '\n'), { mode: 0o755 });
    fs.copyFileSync(path.join(BIN, 'pew.cmd'), path.join(app, 'bin', 'pew.cmd'));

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
    // -EncodedCommand: the text does not depend on the code page.
    const powershell = (script: string) => ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(`$ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; ${script}; exit $LASTEXITCODE`, 'utf16le').toString('base64')];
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
