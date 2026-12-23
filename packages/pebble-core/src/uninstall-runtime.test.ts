import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { startProcess } from './wsl.js';

// The uninstaller's runtime check (runtime/scripts/uninstall-runtime.ps1) against registrations in a test key
// under HKCU\Software\PebbleWorkbenchTest and host records in a temporary runtime root. The names used here are
// not registered with WSL, so nothing real is offered or removed.

const REPO = path.resolve(__dirname, '..', '..', '..');
const SCRIPT = path.join(REPO, 'runtime', 'scripts', 'uninstall-runtime.ps1');
const win = { skip: process.platform !== 'win32' };
const SYS = process.env.SystemRoot ?? 'C:\\Windows';
const REG = path.win32.join(SYS, 'System32', 'reg.exe');
const PS = path.win32.join(SYS, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

interface Fixture { key: string; psKey: string; root: string; name: string; installPath: string; guid: string; installId: string }

async function reg(...args: string[]): Promise<void> {
    const r = await startProcess(REG, args, { timeoutMs: 30_000 }).result;
    assert.equal(r.exitCode, 0, `reg ${args.join(' ')}: ${r.stderr}`);
}

async function fixture(t: { after(fn: () => Promise<void> | void): void }): Promise<Fixture> {
    const id = randomUUID().slice(0, 8);
    const name = `Pebble-Uninst-${id}`;
    // Letters outside ASCII, as in the profile folder of a Windows user with such a name.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pebble-uninstall-Zo\u00eb-'));
    const root = path.join(dir, 'runtime');
    const installPath = path.join(root, 'wsl', name);
    fs.mkdirSync(installPath, { recursive: true });
    const sub = `Lxss-${id}`;
    const f: Fixture = { key: `HKCU\\Software\\PebbleWorkbenchTest\\${sub}`, psKey: `HKCU:\\Software\\PebbleWorkbenchTest\\${sub}`, root, name, installPath, guid: `{${randomUUID()}}`, installId: randomUUID() };
    t.after(async () => {
        await startProcess(REG, ['delete', f.key, '/f'], { timeoutMs: 30_000 }).result.catch(() => undefined);
        // The parent key goes too once no other test's key is in it.
        const parent = 'HKCU\\Software\\PebbleWorkbenchTest';
        const rest = await startProcess(REG, ['query', parent], { timeoutMs: 30_000 }).result.catch(() => undefined);
        if (rest?.exitCode === 0 && !rest.stdout.includes(`${parent}\\`)) { await startProcess(REG, ['delete', parent, '/f'], { timeoutMs: 30_000 }).result.catch(() => undefined); }
        fs.rmSync(dir, { recursive: true, force: true });
    });
    await register(f, { name, basePath: installPath, guid: f.guid });
    await reg('add', f.key, '/v', 'DefaultDistribution', '/t', 'REG_SZ', '/d', '{00000000-0000-0000-0000-000000000000}', '/f');
    writeRecord(f, {});
    return f;
}

async function register(f: Fixture, d: { name: string; basePath: string; guid: string; version?: number }): Promise<void> {
    const k = `${f.key}\\${d.guid}`;
    await reg('add', k, '/v', 'DistributionName', '/t', 'REG_SZ', '/d', d.name, '/f');
    await reg('add', k, '/v', 'BasePath', '/t', 'REG_SZ', '/d', d.basePath, '/f');
    await reg('add', k, '/v', 'Version', '/t', 'REG_DWORD', '/d', String(d.version ?? 2), '/f');
}

function writeRecord(f: Fixture, patch: Record<string, unknown> | null): void {
    const file = path.join(f.root, 'state', `${f.name}.json`);
    if (patch === null) { fs.rmSync(file, { force: true }); return; }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ owner: 'pebble-workbench', distro: f.name, installId: f.installId, installPath: f.installPath, status: 'provisioned', ...patch }, undefined, 4));
}

async function run(f: Fixture, action: 'Check' | 'Remove'): Promise<{ code: number | null; out: string }> {
    const env = { ...process.env, PEBBLE_WORKBENCH_DISTRO: f.name, PEBBLE_WORKBENCH_RUNTIME_ROOT: f.root, PEBBLE_WORKBENCH_TEST_LXSS: f.psKey };
    const r = spawnSync(PS, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-Action', action], { timeout: 120_000, env, encoding: 'utf8', windowsHide: true });
    return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
}

test('uninstall: a runtime with a matching host record is offered', win, async t => {
    const f = await fixture(t);
    const r = await run(f, 'Check');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, new RegExp(`^offer: ${f.name} at `));
});

test('uninstall: never offered without a host record (an existing distribution the user selected)', win, async t => {
    const f = await fixture(t);
    writeRecord(f, null);
    const r = await run(f, 'Check');
    assert.equal(r.code, 3, r.out);
    assert.match(r.out, /no Pebble Workbench host record/);
});

test('uninstall: never offered when the record, the path, the version or the default say otherwise', win, async t => {
    const f = await fixture(t);
    const cases: [string, () => Promise<void>, RegExp][] = [
        ['another owner', async () => writeRecord(f, { owner: 'someone-else' }), /not Pebble Workbench's record/],
        ['another name in the record', async () => writeRecord(f, { distro: 'Ubuntu' }), /not Pebble Workbench's record/],
        ['no installation id', async () => writeRecord(f, { installId: 'x' }), /no valid installation id/],
        ['another install folder', async () => writeRecord(f, { installPath: path.join(f.root, 'elsewhere') }), /not at the folder that setup recorded/],
        ['WSL 1', async () => { writeRecord(f, {}); await reg('add', `${f.key}\\${f.guid}`, '/v', 'Version', '/t', 'REG_DWORD', '/d', '1', '/f'); }, /not a WSL 2 distribution/],
        ['the default distribution', async () => {
            await reg('add', `${f.key}\\${f.guid}`, '/v', 'Version', '/t', 'REG_DWORD', '/d', '2', '/f');
            await reg('add', f.key, '/v', 'DefaultDistribution', '/t', 'REG_SZ', '/d', f.guid, '/f');
        }, /default WSL distribution/],
    ];
    for (const [label, arrange, reason] of cases) {
        await arrange();
        const r = await run(f, 'Check');
        assert.equal(r.code, 3, `${label}: ${r.out}`);
        assert.match(r.out, reason, label);
    }
});

test('uninstall: a name that is not registered is not offered, and another distribution is never considered', win, async t => {
    const f = await fixture(t);
    await reg('delete', `${f.key}\\${f.guid}`, '/f');
    await register(f, { name: 'Ubuntu', basePath: f.installPath, guid: `{${randomUUID()}}` });
    const r = await run(f, 'Check');
    assert.equal(r.code, 3, r.out);
    assert.match(r.out, /is not registered with WSL/);
});

test('uninstall: removal stops when the marker cannot be read, and leaves the record and folder', win, async t => {
    // The name is not a real WSL distribution, so the marker read fails before any terminate or unregister.
    const f = await fixture(t);
    const r = await run(f, 'Remove');
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /^not removed: .*ownership marker/);
    assert.ok(fs.existsSync(path.join(f.root, 'state', `${f.name}.json`)));
    assert.ok(fs.existsSync(f.installPath));
});

test('uninstall: the installer asks only in an interactive, non-update uninstall, with No as the default', () => {
    const nsh = fs.readFileSync(path.join(REPO, 'apps', 'desktop', 'resources', 'installer.nsh'), 'utf8').replace(/\r\n/g, '\n');
    const init = /!macro customUnInit\n([\s\S]*?)\n!macroend/.exec(nsh)?.[1] ?? '';
    assert.match(init, /\$\{GetOptions\} \$1 "\/S" \$2\n {2}\$\{If\} \$\{Errors\}\n {2}\$\{AndIfNot\} \$\{isUpdated\}/);
    assert.match(init, /-Action Check'/);
    assert.match(init, /MessageBox MB_YESNO\|MB_ICONQUESTION\|MB_DEFBUTTON2 "Also remove the \$pwRuntime environment\?[^"]*deletes the distribution and every file in it/);
    assert.doesNotMatch(nsh, /--shutdown|RunAs|UAC/);
    const uninstall = /!macro customUnInstall\n([\s\S]*?)\n!macroend/.exec(nsh)?.[1] ?? '';
    assert.match(uninstall, /\$\{If\} \$pwRemoveRuntime == "1"/);
    assert.match(uninstall, /-Action Remove'/);
    const builder = fs.readFileSync(path.join(REPO, 'apps', 'desktop', 'electron-builder.yml'), 'utf8').replace(/\r\n/g, '\n');
    assert.match(builder, /\n {6}- uninstall-runtime\.ps1\n/);
    const script = fs.readFileSync(SCRIPT, 'utf8');
    assert.doesNotMatch(script, /'--shutdown'|Start-Process|RunAs/);
});

test('scripts: Invoke-Wsl refuses arguments that Windows PowerShell 5.1 would pass wrongly, before starting wsl.exe', win, () => {
    // Each call throws in the argument check, so wsl.exe is never started.
    const common = path.join(REPO, 'runtime', 'scripts', 'common.ps1');
    const cases = [
        "@('--export', 'x', 'C:\\My Folder\\')", // a space and a final backslash
        "@('--export', '', 'y')",                     // an empty argument
        "@('--export', ('a' + [char]34 + 'b'))",      // a double quote
    ];
    const script = [`. '${common.replace(/'/g, "''")}'`,
        ...cases.map(c => `try { $null = Invoke-Wsl -Capture -Arguments ${c}; 'ran' } catch { 'refused' }`)].join('\n');
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const r = spawnSync(PS, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { timeout: 60_000, encoding: 'utf8', windowsHide: true });
    assert.deepEqual(r.stdout.trim().split(/\r?\n/), ['refused', 'refused', 'refused'], r.stderr);
});
