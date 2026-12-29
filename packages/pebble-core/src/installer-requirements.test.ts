import { TestContext, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// The Windows installer's check of the computer (apps/desktop/resources/requirements.nsh), compiled into a small program
// that only writes what it decided to a file. It takes the measured values from its command line, so an old Windows or a
// full disk needs no such computer. It installs nothing. NSIS comes from electron-builder's cache: without a package
// built on this computer before, the tests that need it are skipped.

const RESOURCES = path.resolve(__dirname, '..', '..', '..', 'apps', 'desktop', 'resources');

function makensis(): string | undefined {
    const cache = path.join(process.env.LOCALAPPDATA ?? '', 'electron-builder', 'Cache');
    if (process.platform !== 'win32' || !fs.existsSync(cache)) { return undefined; }
    const found = fs.readdirSync(cache, { recursive: true, encoding: 'utf8' }).find(f => /^nsis-3[^\\]*\\(?:[^\\]+\\)?makensis\.exe$/i.test(f));
    return found && path.join(cache, found);
}
const nsis = makensis();
const needsNsis = { skip: nsis ? false : 'NSIS is not in electron-builder\'s cache' };

const PROGRAM = String.raw`
Unicode true
Name "requirements test"
OutFile "check.exe"
RequestExecutionLevel user
SilentInstall silent
!define APP_64_UNPACKED_SIZE 526336
!include "requirements.nsh"
!macro take NAME VAR
  ClearErrors
  \${GetOptions} $R0 "/\${NAME}=" $R1
  \${IfNot} \${Errors}
    StrCpy \${VAR} $R1
  \${EndIf}
!macroend
Function .onInit
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\a folder that is not there"
  Call pwMeasure
  \${GetParameters} $R0
  !insertmacro take BUILD $pwBuild
  !insertmacro take PROCESSOR $pwProcessor
  !insertmacro take APPDRIVE $pwAppDrive
  !insertmacro take APPFREE $pwAppFree
  !insertmacro take TEMPDRIVE $pwTempDrive
  !insertmacro take TEMPFREE $pwTempFree
  Call pwDecide
  FileOpen $R2 "$EXEDIR\result.txt" w
  FileWrite $R2 "$pwBuild|$pwProcessor|$pwAppDrive|$pwAppFree|$pwTempDrive|$pwTempFree|$pwProblems"
  FileClose $R2
  SetErrorLevel $pwExitCode
  Quit
FunctionEnd
Section
SectionEnd
`.replaceAll('\\$', '$');

function compile(t: TestContext): (...args: string[]) => { code: number | null; measured: string[]; problems: string[] } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pebble-installer-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, 'check.nsi'), PROGRAM);
    fs.copyFileSync(path.join(RESOURCES, 'requirements.nsh'), path.join(dir, 'requirements.nsh'));
    // -WX: a warning is an error, as in electron-builder.
    const built = spawnSync(nsis!, ['-V2', '-WX', 'check.nsi'], { cwd: dir, encoding: 'utf8', windowsHide: true });
    assert.equal(built.status, 0, built.stdout + built.stderr);
    return (...args) => {
        const r = spawnSync(path.join(dir, 'check.exe'), args, { timeout: 30_000, windowsHide: true });
        const [build, processor, appDrive, appFree, tempDrive, tempFree, ...text] = fs.readFileSync(path.join(dir, 'result.txt'), 'latin1').split('|');
        return { code: r.status, measured: [build, processor, appDrive, appFree, tempDrive, tempFree], problems: text.join('|').split('\r\n').filter(Boolean) };
    };
}

test('installer: what is wrong with the computer is listed with what is needed', needsNsis, t => {
    const check = compile(t);
    const good = ['/BUILD=19041', '/PROCESSOR=x64', '/APPDRIVE=C:\\', '/APPFREE=1278', '/TEMPDRIVE=C:\\', '/TEMPFREE=1278'];
    const cases: [string[], number, string[]][] = [
        [[], 0, []],
        [['/BUILD=18363'], 1150, ['Windows version: build 18363', 'Needs Windows 10 version 2004 (build 19041) or newer']],
        [['/PROCESSOR=x86'], 1150, ['Windows type: 32-bit', 'Needs 64-bit Windows']],
        [['/APPFREE=1277'], 112, ['Disk space on C:\\: 1.2 GB free', 'Needs 1.3 GB free']],
        [['/APPFREE=0'], 112, ['Disk space on C:\\: 0.0 GB free', 'Needs 1.3 GB free']],
        // The old Windows decides the exit code.
        [['/BUILD=9600', '/PROCESSOR=x86', '/APPFREE=100'], 1150, ['Windows version: build 9600', 'Needs Windows 10 version 2004 (build 19041) or newer',
            'Windows type: 32-bit', 'Needs 64-bit Windows', 'Disk space on C:\\: 0.0 GB free', 'Needs 1.3 GB free']],
        // Temporary files on another drive: each has its own need.
        [['/APPDRIVE=D:\\', '/APPFREE=564', '/TEMPFREE=714'], 0, []],
        [['/APPDRIVE=D:\\', '/APPFREE=563', '/TEMPFREE=713'], 112, ['Disk space on D:\\: 0.5 GB free', 'Needs 0.6 GB free', 'Disk space on C:\\ (temporary files): 0.6 GB free', 'Needs 0.7 GB free']],
        // Windows on Arm runs x64 programs since Windows 11.
        [['/PROCESSOR=arm64', '/BUILD=22000'], 0, []],
        [['/PROCESSOR=arm64', '/BUILD=19045'], 1150, ['Windows version: build 19045', 'Needs Windows 11 on a computer with an Arm processor']],
        // What could not be measured stops nothing.
        [['/BUILD=', '/APPFREE=', '/TEMPFREE='], 0, []],
    ];
    for (const [change, code, problems] of cases) {
        const names = change.map(c => c.slice(0, c.indexOf('=') + 1));
        const r = check(...good.filter(g => !names.some(n => g.startsWith(n))), ...change);
        assert.deepEqual([r.code, r.problems], [code, problems], change.join(' '));
    }
    const { code, measured, problems } = check();
    assert.equal(measured[0], os.release().split('.')[2], 'the real Windows build');
    assert.match(measured[1], /^(x64|arm64)$/);
    assert.match(measured[2], /^[A-Za-z]:\\$/);
    const free = fs.statfsSync(process.env.LOCALAPPDATA!), mb = free.bavail * free.bsize / 1024 ** 2;
    assert.ok(Math.abs(Number(measured[3]) - mb) < 2048, `${measured[3]} MB, Node.js says ${mb}`);
    if (mb > 5000) { assert.deepEqual([code, problems], [0, []]); }
});

test('installer: a silent update that cannot be installed ends with the exit code and starts the installed version again', needsNsis, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pebble-installer-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    // The real macro of installer.nsh, with a stand-in for what electron-builder defines and for the app. It never gets to a section.
    const macro = /!macro preInit\r?\n[\s\S]*?\n!macroend/.exec(fs.readFileSync(path.join(RESOURCES, 'installer.nsh'), 'utf8'))![0];
    fs.copyFileSync(path.join(RESOURCES, 'requirements.nsh'), path.join(dir, 'requirements.nsh'));
    const head = (out: string) => `Unicode true\nName "requirements test"\nOutFile "${out}"\nRequestExecutionLevel user\nSilentInstall silent\n`;
    fs.writeFileSync(path.join(dir, 'app.nsi'), `${head('app.exe')}Section\nFileOpen $0 "$EXEDIR\\started.txt" a\nFileClose $0\nSectionEnd\n`);
    fs.writeFileSync(path.join(dir, 'update.nsi'), `${head('update.exe')}!define APP_64_UNPACKED_SIZE 2000000000\n!include "requirements.nsh"
!define PRODUCT_NAME "Test"\n!define APP_EXECUTABLE_FILENAME "app.exe"
!macro _isForceRun _a _b _t _f\n  \${GetParameters} $R0\n  StrCmp $R0 "/S --force-run" \`\${_t}\` \`\${_f}\`\n!macroend\n!define isForceRun \`"" isForceRun ""\`
!macro initMultiUser\n  StrCpy $INSTDIR $EXEDIR\n!macroend\n${macro}\nFunction .onInit\n  !insertmacro preInit\nFunctionEnd
Section\nFileOpen $0 "$EXEDIR\\installed.txt" w\nFileClose $0\nSectionEnd\n`);
    for (const name of ['app', 'update']) {
        const built = spawnSync(nsis!, ['-V2', '-WX', `${name}.nsi`], { cwd: dir, encoding: 'utf8', windowsHide: true });
        assert.equal(built.status, 0, built.stdout + built.stderr);
    }
    // Two million MB are needed, which no drive of a test computer has free.
    const run = (...args: string[]) => spawnSync(path.join(dir, 'update.exe'), args, { timeout: 30_000, windowsHide: true }).status;
    const there = (name: string) => fs.existsSync(path.join(dir, name));
    assert.deepEqual([run('/S'), there('started.txt'), there('installed.txt')], [112, false, false]);
    assert.equal(run('/S', '--force-run'), 112);
    for (let i = 0; i < 100 && !there('started.txt'); i++) { await new Promise(resolve => setTimeout(resolve, 100)); }
    assert.deepEqual([there('started.txt'), there('installed.txt')], [true, false]);
});

test('installer: the check runs before anything is copied, and is quiet in a silent update', () => {
    const nsh = fs.readFileSync(path.join(RESOURCES, 'installer.nsh'), 'utf8').replace(/\r\n/g, '\n');
    const init = /!macro preInit\n([\s\S]*?)\n!macroend/.exec(nsh)?.[1] ?? '';
    assert.match(init, /\$\{If\} \$\{Silent\}[\s\S]*Exec '"\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}"'[\s\S]*\$\{Else\}\n +MessageBox MB_OK\|MB_ICONSTOP [^\n]*\n +\$\{EndIf\}\n +SetErrorLevel \$pwExitCode\n +Quit/);
    assert.equal(init.match(/MessageBox/g)?.length, 1);
    assert.doesNotMatch(fs.readFileSync(path.join(RESOURCES, 'requirements.nsh'), 'utf8'), /^\s*MessageBox/m);
});
