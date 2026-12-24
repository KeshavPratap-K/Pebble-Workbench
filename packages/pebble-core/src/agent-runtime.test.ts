import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { skillFrontmatter } from './skills.js';
import { AGENT_RUNTIME_VARIABLES, RUNTIME, applyRuntime, buildWslArgs, defaultRuntime, exportAgentRuntime, managedRuntime } from './wsl.js';

// No distribution is started here: custom runtimes are mocks, and wsl.exe is replaced in the shells.

const REPO = path.resolve(__dirname, '..', '..', '..');
const SKILL = fs.readFileSync(path.join(REPO, 'apps', 'desktop', 'resources', 'skills', 'pebble-workbench-runtime', 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
const CUSTOM = { mode: 'custom', distribution: 'Mock-Distro', user: 'someone', home: '/srv/some one' } as const;
const exported = (env: NodeJS.ProcessEnv) => Object.fromEntries(AGENT_RUNTIME_VARIABLES.filter(n => env[n] !== undefined).map(n => [n, env[n]]));

test('agents are told about Pebble-Dev by default', () => {
    const env: NodeJS.ProcessEnv = { OTHER: 'kept' };
    exportAgentRuntime(env, managedRuntime());
    assert.deepEqual(exported(env), {
        PEBBLE_WORKBENCH: '1', PEBBLE_WORKBENCH_RUNTIME: 'wsl', PEBBLE_WSL_DISTRO: managedRuntime().distribution, PEBBLE_WSL_USER: 'pebble',
        PEBBLE_WSL_PEBBLE_TOOL: '/home/pebble/.local/bin/pebble', PEBBLE_WSL_PYTHON: '/home/pebble/.local/share/uv/tools/pebble-tool/bin/python'
    });
    assert.deepEqual(Object.keys(env).sort(), [...AGENT_RUNTIME_VARIABLES, 'OTHER'].sort());
});

test('a selected distribution replaces every value; an unusable choice leaves only the marker', t => {
    t.after(() => applyRuntime({}));
    const env: NodeJS.ProcessEnv = {};
    exportAgentRuntime(env, managedRuntime());
    applyRuntime({ choice: CUSTOM });
    exportAgentRuntime(env);
    assert.equal(env.PEBBLE_WSL_DISTRO, 'Mock-Distro');
    assert.equal(env.PEBBLE_WSL_USER, 'someone');
    assert.equal(env.PEBBLE_WSL_PEBBLE_TOOL, '/srv/some one/.local/bin/pebble');
    assert.equal(env.PEBBLE_WSL_PYTHON, '/srv/some one/.local/share/uv/tools/pebble-tool/bin/python');
    applyRuntime({ error: 'runtime.json is not valid' });
    exportAgentRuntime(env);
    assert.deepEqual(exported(env), { PEBBLE_WORKBENCH: '1' });
});

test('the runtime of a core process is not exported by itself', () => {
    // Only the IDE backend calls exportAgentRuntime; applying a runtime changes no environment.
    const before = exported(process.env);
    applyRuntime({ choice: CUSTOM });
    assert.deepEqual(exported(process.env), before);
    applyRuntime({});
    assert.equal(RUNTIME.managed, defaultRuntime().managed);
});

test('the runtime skill names variables, not a distribution, user or home', () => {
    const meta = skillFrontmatter(SKILL)!;
    assert.equal(meta.name, 'pebble-workbench-runtime');
    assert.match(meta.description!, /^Use before executing Pebble SDK/);
    assert.ok(meta.description!.length <= 1024);
    assert.ok(SKILL.length < 4500, `${SKILL.length} characters`);
    assert.doesNotMatch(SKILL, /Pebble-Dev|\/home\/|--user pebble/);
    for (const name of AGENT_RUNTIME_VARIABLES) {
        assert.ok(SKILL.includes(name), name);
    }
});

/** The arguments the skill's examples hand to wsl.exe, with a stand-in for it in the shell. */
function example(shell: 'powershell' | 'bash', block: number, program: string, cwd: string): string[] {
    const code = [...SKILL.matchAll(new RegExp('```' + shell + '\\n([\\s\\S]*?)```', 'g'))][block][1];
    const env: NodeJS.ProcessEnv = { ...process.env };
    exportAgentRuntime(env, { ...managedRuntime(), distribution: 'Mock-Distro', user: 'someone', pebbleTool: '/srv/some one/.local/bin/pebble', pebbleToolPython: '/srv/some one/python' });
    const script = shell === 'powershell'
        ? `function wsl.exe { $args | ForEach-Object { $_ } }\n${code}`
        : `wsl.exe() { printf '%s\\n' "$@"; }\n${code}`;
    const result = spawnSync(program, shell === 'powershell' ? ['-NoProfile', '-NonInteractive', '-Command', script] : ['-c', script], { cwd, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.replace(/\r/g, '').split('\n').filter(Boolean);
}

function projectWithSpaces(t: test.TestContext): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pebble skill '));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return fs.realpathSync.native(dir);
}

test('the PowerShell examples pass the configured runtime and a folder with spaces as single arguments', { skip: process.platform !== 'win32' }, t => {
    const cwd = projectWithSpaces(t);
    const program = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const build = example('powershell', 0, program, cwd);
    assert.deepEqual(build, buildWslArgs({ distribution: 'Mock-Distro', user: 'someone', executable: '/srv/some one/.local/bin/pebble', args: ['build'], cwd: build[5] }));
    assert.equal(build[5].toLowerCase(), cwd.toLowerCase());
    assert.deepEqual(example('powershell', 1, program, cwd).slice(6),
        ['--exec', '/usr/bin/env', 'PATH=/srv/some one/.local/bin:/usr/local/bin:/usr/bin:/bin', '/srv/some one/python', 'scripts/example.py']);
});

const GIT_BASH = path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe');

test('the Git Bash example does the same', { skip: !fs.existsSync(GIT_BASH) }, t => {
    const cwd = projectWithSpaces(t);
    const build = example('bash', 0, GIT_BASH, cwd);
    assert.deepEqual(build, buildWslArgs({ distribution: 'Mock-Distro', user: 'someone', executable: '/srv/some one/.local/bin/pebble', args: ['build'], cwd: build[5] }));
    assert.equal(build[5].toLowerCase(), cwd.toLowerCase());
});

test('the skill is part of the packaged resources and found there', () => {
    const builder = fs.readFileSync(path.join(REPO, 'apps', 'desktop', 'electron-builder.yml'), 'utf8').replace(/\r\n/g, '\n');
    assert.match(builder, /\n {2}- from: resources\/skills\n {4}to: skills\n/);
    const main = fs.readFileSync(path.join(REPO, 'apps', 'desktop', 'scripts', 'pebble-electron-main.js'), 'utf8');
    assert.match(main, /path\.join\(process\.resourcesPath, 'skills'\)/);
    assert.match(main, /path\.resolve\(__dirname, '\.\.', 'resources', 'skills'\)/);
});
