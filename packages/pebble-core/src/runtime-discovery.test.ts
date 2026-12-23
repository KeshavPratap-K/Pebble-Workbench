import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
    DiscoveryHost, HostRecord, Marker, adoptLegacyRuntime, buildDescriptor, discoverWsl, judgeOwnership, loadValidation, mergeRegistrations, originOf,
    parseDistributionTable, parseHostRecord, parseLxssRegistry, parseMarker, readRegistryKey, samePath, saveValidation, validationFingerprint, hostRecordPaths,
} from './runtime-discovery.js';
import { loadRuntimeChoice, runtimeRoot } from './runtime-config.js';
import { startProcess } from './wsl.js';

// What `wsl -l -v` writes without WSL_UTF8: UTF-16, which arrives here as UTF-8 text with a NUL after each character.
const utf16 = (text: string) => Buffer.from(text, 'utf16le').toString('utf8');
const TABLE = '  NAME            STATE           VERSION\r\n* Ubuntu          Stopped         2\r\n  Pebble-Dev      Running         2\r\n  My Distro       Stopped         2\r\n  Old             Stopped         1\r\n';

test('the distribution table: UTF-16 output, names with spaces, a default marker, a localized header', () => {
    for (const text of [TABLE, utf16(TABLE), '﻿' + TABLE]) {
        assert.deepEqual(parseDistributionTable(text).map(d => [d.name, d.version, d.isDefault]),
            [['Ubuntu', 2, true], ['Pebble-Dev', 2, false], ['My Distro', 2, false], ['Old', 1, false]]);
    }
    const german = '  NAME    STATUS    VERSION\r\n* Ubuntu  Beendet   2\r\n';
    assert.deepEqual(parseDistributionTable(german).map(d => [d.name, d.stateText]), [['Ubuntu', 'Beendet']]);
    assert.deepEqual(parseDistributionTable(''), []);
    assert.deepEqual(parseDistributionTable('Windows Subsystem for Linux has no installed distributions.\r\n'), []);
});

// Captured from `reg query HKCU\Software\Microsoft\Windows\CurrentVersion\Lxss /s` (trimmed).
const REGISTRY = [
    '', 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss',
    '    NatIpAddress    REG_SZ    172.23.126.138',
    '    DefaultDistribution    REG_SZ    {FAFA3A1E-ECD9-48CF-8910-1ED90A10D737}',
    '', 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss\\{f27dafcf-850c-48e4-a0ac-e52a26aeb590}',
    '    State    REG_DWORD    0x1', '    DistributionName    REG_SZ    Pebble-Dev', '    Version    REG_DWORD    0x2',
    '    BasePath    REG_SZ    \\\\?\\C:\\Users\\Name\\AppData\\Local\\PebbleWorkbench\\wsl\\Pebble-Dev', '    DefaultUid    REG_DWORD    0x0',
    '', 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss\\{fafa3a1e-ecd9-48cf-8910-1ed90a10d737}',
    '    DistributionName    REG_SZ    Ubuntu', '    Version    REG_DWORD    0x2', '    BasePath    REG_SZ    C:\\Users\\Name\\AppData\\Local\\wsl\\{fafa3a1e}', '    DefaultUid    REG_DWORD    0x3e8',
    '', 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss\\{11111111-2222-3333-4444-555555555555}',
    '    DistributionName    REG_SZ    My Distro', '    Version    REG_DWORD    0x2', '',
].join('\r\n');

test('the registry gives the install path and the default user without starting anything', () => {
    const registry = parseLxssRegistry(REGISTRY);
    assert.equal(registry.entries.length, 3);
    assert.equal(registry.defaultGuid, '{fafa3a1e-ecd9-48cf-8910-1ed90a10d737}');
    const merged = mergeRegistrations(parseDistributionTable(TABLE), registry);
    const dev = merged.find(d => d.name === 'Pebble-Dev')!;
    assert.deepEqual([dev.basePath, dev.defaultUid, dev.wslVersion, dev.running, dev.isDefault], ['C:\\Users\\Name\\AppData\\Local\\PebbleWorkbench\\wsl\\Pebble-Dev', 0, 2, true, false]);
    assert.equal(merged.find(d => d.name === 'Ubuntu')!.isDefault, true);
    // Names the registry does not know and names only the registry knows are both kept.
    assert.equal(merged.find(d => d.name === 'Old')!.guid, undefined);
    assert.equal(merged.find(d => d.name === 'My Distro')!.guid, '{11111111-2222-3333-4444-555555555555}');
    assert.equal(mergeRegistrations([], parseLxssRegistry('')).length, 0);
});

function host(over: Partial<DiscoveryHost> & { files?: Record<string, string>; marker?: string | number } = {}): DiscoveryHost & { calls: string[][] } {
    const calls: string[][] = [];
    const files = over.files ?? {};
    return {
        calls,
        wslInstalled: () => true,
        env: { LOCALAPPDATA: 'C:\\Users\\Name\\AppData\\Local' },
        registry: async () => REGISTRY,
        readText: file => files[file],
        wsl: async args => {
            calls.push(args);
            if (args[0] === '--list') { return { exitCode: 0, stdout: TABLE, stderr: '', timedOut: false }; }
            if (typeof over.marker === 'string') { return { exitCode: 0, stdout: over.marker, stderr: '', timedOut: false }; }
            return { exitCode: over.marker ?? 1, stdout: '', stderr: over.marker === undefined || over.marker === 1 ? 'cat: /etc/pebble-workbench/owner.json: No such file or directory' : '', timedOut: false };
        },
        ...over,
    };
}

const ID = 'f9771870-5600-45ab-ba2e-53891d82c80a';
const RECORD = JSON.stringify({ owner: 'pebble-workbench', distro: 'Pebble-Dev', installId: ID, installPath: 'C:\\Users\\Name\\AppData\\Local\\PebbleWorkbench\\wsl\\Pebble-Dev', baseUrl: 'https://cdimage.ubuntu.com/x.tar.gz', status: 'provisioned' });
const MARKER = JSON.stringify({ owner: 'pebble-workbench', distro: 'Pebble-Dev', installId: ID });
const RECORD_FILE = 'C:\\Users\\Name\\AppData\\Local\\PebbleWorkbench\\state\\Pebble-Dev.json';

test('discovery lists registrations and never runs anything inside a distribution', async () => {
    const h = host();
    const found = await discoverWsl(h);
    assert.deepEqual(found.distributions.map(d => d.name).sort(), ['My Distro', 'Old', 'Pebble-Dev', 'Ubuntu']);
    assert.ok(h.calls.every(c => c[0] === '--list'), JSON.stringify(h.calls));
    assert.equal((await discoverWsl(host({ wslInstalled: () => false }))).wslInstalled, false);
    assert.match((await discoverWsl(host({ wsl: async () => ({ exitCode: null, stdout: '', stderr: '', timedOut: true }) }))).error ?? '', /in time/);
});

test('host records: a BOM is fine, another distribution or a bad id is not', () => {
    assert.equal(parseHostRecord('﻿' + RECORD, 'Pebble-Dev').record?.installId, ID);
    assert.match(parseHostRecord(RECORD, 'Other').problem ?? '', /for "Pebble-Dev"/);
    assert.match(parseHostRecord(JSON.stringify({ owner: 'pebble-workbench', distro: 'X', installId: 'nope' }), 'X').problem ?? '', /installId/);
    assert.match(parseHostRecord(JSON.stringify({ owner: 'someone', distro: 'X', installId: ID }), 'X').problem ?? '', /not from Pebble Workbench/);
    assert.match(parseHostRecord('{', 'X').problem ?? '', /JSON/);
});

const record = parseHostRecord(RECORD, 'Pebble-Dev').record as HostRecord;
const BASE = 'C:\\Users\\Name\\AppData\\Local\\PebbleWorkbench\\wsl\\Pebble-Dev';
const present = (installId?: string): Marker => ({ state: 'present', installId });

test('ownership comes from evidence that agrees, never from a name', () => {
    assert.equal(judgeOwnership({ record, basePath: BASE, marker: present(ID) }).ownership, 'workbench-managed');
    // The registry may write the path with \\?\ and another case.
    assert.equal(judgeOwnership({ record, basePath: '\\\\?\\' + BASE.toUpperCase(), marker: present(ID) }).ownership, 'workbench-managed');
    // Pebble-Dev with no record: its name proves nothing.
    assert.equal(judgeOwnership({ marker: { state: 'absent' } }).ownership, 'external');
    // A marker that travelled inside an imported archive, with no record of this installation.
    assert.equal(judgeOwnership({ marker: present(ID) }).ownership, 'unknown');
    // Disagreement: another installation's marker, another install path, no marker, an unread marker.
    assert.equal(judgeOwnership({ record, basePath: BASE, marker: present('11111111-1111-1111-1111-111111111111') }).ownership, 'unknown');
    assert.match(judgeOwnership({ record, basePath: 'D:\\elsewhere', marker: present(ID) }).reason, /registered at D:\\elsewhere/);
    assert.equal(judgeOwnership({ record, basePath: BASE, marker: { state: 'absent' } }).ownership, 'unknown');
    assert.equal(judgeOwnership({ record, basePath: BASE, marker: { state: 'unchecked' } }).ownership, 'unknown');
    assert.equal(judgeOwnership({ record, basePath: BASE, marker: { state: 'unreadable', reason: 'timed out' } }).ownership, 'unknown');
    assert.equal(judgeOwnership({ recordProblem: 'the host record is not valid JSON', marker: { state: 'absent' } }).ownership, 'unknown');
    assert.deepEqual(parseMarker(MARKER), present(ID));
    assert.equal(parseMarker('{').state, 'unreadable');
});

test('the origin comes from where the root file system came from', () => {
    assert.equal(originOf(true, record), 'fresh');
    assert.equal(originOf(true, { ...record, baseUrl: 'D:\\runtime\\pebble-dev.tar.xz' }), 'local-archive');
    assert.equal(originOf(true, { ...record, baseUrl: undefined }), 'unknown');
    assert.equal(originOf(true, undefined), 'unknown');
    assert.equal(originOf(false, undefined), 'existing');
});

test('the descriptor of the existing Pebble-Dev: managed, fresh, root default noted, stale after a tool change', async () => {
    const h = host({ files: { [RECORD_FILE]: RECORD }, marker: MARKER });
    const discovery = await discoverWsl(h);
    const target = { distribution: 'Pebble-Dev', user: 'pebble', home: '/home/pebble', managed: true };
    const input = { target, selection: 'legacy-default' as const, discovery, record: parseHostRecord(RECORD, 'Pebble-Dev'), marker: present(ID) };
    const d = buildDescriptor(input);
    assert.deepEqual([d.id, d.ownership, d.origin, d.selection, d.registered, d.wslVersion, d.installId, d.validation], ['pebble@Pebble-Dev', 'workbench-managed', 'fresh', 'legacy-default', true, 2, ID, 'not-checked']);
    assert.equal(d.defaultUserIsRoot, true);
    assert.equal(d.installPath, BASE);

    const versions = { 'pebble-tool': '5.3.0', sdk: '4.44' };
    const fingerprint = validationFingerprint({ guid: '{f27dafcf-850c-48e4-a0ac-e52a26aeb590}', installId: ID, versions, validatorVersion: 1 });
    const saved = { runtimeId: d.id, validatedAt: '2026-12-09T10:00:00.000Z', validatorVersion: 1, fingerprint, ready: true, checks: [] };
    assert.equal(buildDescriptor({ ...input, validation: saved, fingerprint }).validation, 'ready');
    assert.equal(buildDescriptor({ ...input, validation: { ...saved, ready: false }, fingerprint }).validation, 'failed');
    assert.equal(buildDescriptor({ ...input, validation: saved, fingerprint: fingerprint.replace('5.3.0', '5.4.0') }).validation, 'stale');

    // Not Ours: no record, nothing in the distribution.
    const other = buildDescriptor({ ...input, record: {}, marker: { state: 'absent' } });
    assert.deepEqual([other.ownership, other.origin === 'unknown'], ['external', true]);
    // A selected distribution is `existing`, whatever it is called.
    const own = buildDescriptor({ ...input, target: { ...target, distribution: 'Ubuntu', user: 'alex', home: '/home/alex', managed: false }, record: {}, marker: { state: 'absent' } });
    assert.deepEqual([own.origin, own.ownership, own.defaultUserIsRoot], ['existing', 'external', false]);
    // An imported archive selected under another name and user is still ours: record, path and marker agree, so its origin is the record's.
    const imported = buildDescriptor({ ...input, target: { ...target, user: 'sam', home: '/home/sam', managed: false }, record: parseHostRecord(RECORD.replace(/"baseUrl":\s*"[^"]*"/, '"baseUrl": "D:\\\\runtime\\\\pebble-dev.tar.xz"'), 'Pebble-Dev') });
    assert.deepEqual([imported.ownership, imported.origin], ['workbench-managed', 'local-archive']);
});

test('a stored validation result is kept per runtime and a damaged file counts as none', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pebble-validation-'));
    const file = path.join(dir, 'ide', 'runtime-validation.json');
    try {
        assert.equal(loadValidation('pebble@Pebble-Dev', file), undefined);
        const record = { runtimeId: 'pebble@Pebble-Dev', validatedAt: 'now', validatorVersion: 1, fingerprint: 'f', ready: true, checks: [{ id: 'node', status: 'passed', required: true, version: '18.19.1' }] };
        saveValidation(record, file);
        assert.deepEqual(loadValidation('pebble@Pebble-Dev', file), record);
        assert.equal(loadValidation('alex@Ubuntu', file), undefined);
        fs.writeFileSync(file, '{ not json');
        assert.equal(loadValidation('pebble@Pebble-Dev', file), undefined);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('migration: Pebble-Dev is recorded only when the host record, the install path and the marker agree', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pebble-adopt-'));
    const file = path.join(dir, 'ide', 'runtime.json');
    try {
        // An archive's marker alone, or a record without a marker: nothing is saved.
        assert.equal((await adoptLegacyRuntime(host({ marker: MARKER }), file)).adopted, false);
        assert.equal((await adoptLegacyRuntime(host({ files: { [RECORD_FILE]: RECORD } }), file)).adopted, false);
        assert.equal((await adoptLegacyRuntime(host({ files: { [RECORD_FILE]: RECORD }, marker: MARKER.replace(ID, '11111111-1111-1111-1111-111111111111') }), file)).adopted, false);
        assert.equal(fs.existsSync(file), false);
        // A record for another path (the distribution was moved or replaced).
        const moved = RECORD.replace('PebbleWorkbench', 'Elsewhere');
        assert.equal((await adoptLegacyRuntime(host({ files: { [RECORD_FILE]: moved }, marker: MARKER }), file)).adopted, false);

        const result = await adoptLegacyRuntime(host({ files: { [RECORD_FILE]: RECORD }, marker: MARKER }), file);
        assert.equal(result.adopted, true, result.reason);
        assert.deepEqual(loadRuntimeChoice(file), { choice: { mode: 'managed' } });
        // An existing file is never touched, valid or not.
        fs.writeFileSync(file, '{ broken');
        assert.equal((await adoptLegacyRuntime(host({ files: { [RECORD_FILE]: RECORD }, marker: MARKER }), file)).adopted, false);
        assert.equal(fs.readFileSync(file, 'utf8'), '{ broken');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('migration reads WSL only: it lists and reads the marker, nothing else', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pebble-adopt-'));
    try {
        const h = host({ files: { [RECORD_FILE]: RECORD }, marker: MARKER });
        await adoptLegacyRuntime(h, path.join(dir, 'runtime.json'));
        const commands = h.calls.map(c => c[0] === '--list' ? 'list' : c.slice(c.indexOf('--exec') + 1).join(' '));
        assert.deepEqual(commands, ['list', '/usr/bin/cat /etc/pebble-workbench/owner.json']);
        assert.ok(h.calls.every(c => !c.includes('--shutdown') && !c.includes('--terminate') && !c.includes('--unregister')));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('host records: the runtime root first, then the legacy AppData folder', () => {
    const env = { USERPROFILE: 'C:\\Users\\Name', LOCALAPPDATA: 'C:\\Users\\Name\\AppData\\Local' };
    assert.equal(runtimeRoot(env), 'C:\\Users\\Name\\.pebble-workbench\\runtime');
    assert.deepEqual(hostRecordPaths('Pebble-Dev', env), ['C:\\Users\\Name\\.pebble-workbench\\runtime\\state\\Pebble-Dev.json', 'C:\\Users\\Name\\AppData\\Local\\PebbleWorkbench\\state\\Pebble-Dev.json']);
    assert.deepEqual(hostRecordPaths('Pebble-Dev', { ...env, PEBBLE_WORKBENCH_RUNTIME_ROOT: 'D:\\Test\\root\\' })[0], 'D:\\Test\\root\\state\\Pebble-Dev.json');
    assert.deepEqual(hostRecordPaths('bad name', env), []);
    assert.equal(runtimeRoot({ PEBBLE_WORKBENCH_RUNTIME_ROOT: 'relative\\x' }), undefined);
});

test('an install folder with letters outside ASCII is read as it is in the registry', { skip: process.platform !== 'win32' }, async t => {
    const reg = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe');
    const run = (...args: string[]) => startProcess(reg, args, { timeoutMs: 30_000 }).result;
    const parent = 'HKCU\\Software\\PebbleWorkbenchTest', key = `${parent}\\Lxss-${randomUUID().slice(0, 8)}`;
    const folder = ['C:', 'Users', 'Zo\u00eb \u0416\u4e2d', '.pebble-workbench', 'runtime', 'wsl', 'Pebble-Dev'].join('\\');
    t.after(async () => {
        await run('delete', key, '/f');
        // The parent key goes too once no other test's key is in it.
        const rest = await run('query', parent);
        if (rest.exitCode === 0 && !rest.stdout.includes(`${parent}\\`)) { await run('delete', parent, '/f'); }
    });
    assert.equal((await run('add', key, '/v', 'BasePath', '/d', folder, '/f')).exitCode, 0);
    const read = await readRegistryKey(key);
    assert.equal(read.exitCode, 0, read.stderr);
    const value = /BasePath\s+REG_SZ\s+(.*?)\s*$/m.exec(read.stdout)?.[1] ?? '';
    assert.ok(samePath(value, folder), value);
    await assert.rejects(readRegistryKey('HKCU\\Software & calc'), /Refusing/);
});
