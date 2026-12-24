import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { terminalProfiles } from './terminals.js';
import { applyRuntime } from './wsl.js';

// The profiles on Windows, also when this runs elsewhere; native-runtime.test.ts has the others.
applyRuntime({ choice: { mode: 'managed' } });

const env = { SYSTEMROOT: 'C:\\Windows', ProgramFiles: 'C:\\Program Files', Path: 'C:\\Windows;relative;D:\\tools' };

test('terminal profiles: managed runtime as its own user, Windows shells, no PowerShell 7 unless installed', () => {
    const profiles = terminalProfiles(env, () => false);
    assert.deepEqual(profiles.map(p => p.id), ['Pebble-Dev', 'PowerShell', 'Command Prompt']);
    assert.deepEqual(profiles[0].shellArgs, ['--distribution', 'Pebble-Dev', '--user', 'pebble', '--exec', '/bin/bash', '--login']);
    assert.deepEqual(profiles.filter(p => p.managedRuntime).map(p => p.id), ['Pebble-Dev']);
    assert.equal(profiles[2].shellPath, 'C:\\Windows\\System32\\cmd.exe');
});

test('terminal profiles: PowerShell 7 from Program Files or PATH, never from a relative PATH entry', () => {
    const find = (...files: string[]) => terminalProfiles(env, f => files.includes(f)).find(p => p.id === 'PowerShell 7')?.shellPath;
    assert.equal(find('C:\\Program Files\\PowerShell\\7\\pwsh.exe'), 'C:\\Program Files\\PowerShell\\7\\pwsh.exe');
    assert.equal(find('D:\\tools\\pwsh.exe'), 'D:\\tools\\pwsh.exe');
    assert.equal(find('relative\\pwsh.exe'), undefined);
});

test('terminal profiles: a root-relative PATH entry is not searched, a UNC one is', () => {
    const find = (file: string, Path: string) => terminalProfiles({ ...env, Path }, f => f === file).find(p => p.id === 'PowerShell 7')?.shellPath;
    assert.equal(find('\\tools\\pwsh.exe', '\\tools'), undefined);
    assert.equal(find('\\\\server\\share\\pwsh.exe', '\\\\server\\share'), '\\\\server\\share\\pwsh.exe');
});
