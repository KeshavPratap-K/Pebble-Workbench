// Where the tools of a native runtime are found, in throw-away home folders; the user's own files are never read.
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { findNativeTools, locateNativeTools, parseShellFacts } from './native-tools.js';
import { knownPath, nativeRuntime, runWithRuntime, runtimeEnv } from './wsl.js';

const posix = { skip: process.platform === 'win32' };

/** A home folder; `program` puts an executable there. */
function homeFolder(t: { after(body: () => void): void }) {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pw-tools-')));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const program = (file: string, text = '#!/bin/sh\n') => {
        const full = path.join(home, file);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, text, { mode: 0o755 });
        return full;
    };
    return { home, program };
}

test('the answer of the shell is read past what its profile files print', () => {
    const facts = parseShellFacts('Welcome!\nPATH=/old\nHOME=/home/alex\nPATH=/home/alex/.nvm/versions/node/v24/bin:relative:/usr/bin/\nXDG_DATA_HOME=/data//alex///\n@@node=/home/alex/.nvm/versions/node/v24/bin/node\n@@end\n');
    assert.deepEqual(facts, { path: ['/home/alex/.nvm/versions/node/v24/bin', '/usr/bin'], dataHome: '/data/alex', node: '/home/alex/.nvm/versions/node/v24/bin/node' });
    assert.deepEqual(parseShellFacts('XDG_DATA_HOME=relative\nsh: node: not found\n@@end\n'), { path: [], dataHome: undefined, node: undefined });
});

test('with nothing installed the tools are expected where uv puts them', posix, t => {
    const { home } = homeFolder(t);
    const tools = findNativeTools(home, {});
    assert.equal(tools.missing, true);
    assert.equal(tools.pebbleTool, `${home}/.local/bin/pebble`);
    assert.equal(tools.pebbleToolPython, `${home}/.local/share/uv/tools/pebble-tool/bin/python`);
    assert.equal(tools.sdkData, `${home}/.local/share/pebble-sdk`);
});

test('the data folder follows XDG_DATA_HOME of the app or of the shell, but an existing ~/.pebble-sdk wins', posix, t => {
    const { home } = homeFolder(t);
    const app = findNativeTools(home, { XDG_DATA_HOME: `${home}/data/share` });
    assert.deepEqual([app.sdkData, app.pebbleTool, app.extraEnv], [`${home}/data/share/pebble-sdk`, `${home}/data/bin/pebble`, {}]);
    // The app did not inherit it, so its commands are told.
    const shell = findNativeTools(home, {}, { path: [], dataHome: `${home}/data/share` });
    assert.deepEqual([shell.sdkData, shell.extraEnv], [`${home}/data/share/pebble-sdk`, { XDG_DATA_HOME: `${home}/data/share` }]);
    assert.equal(findNativeTools(home, { XDG_DATA_HOME: 'relative' }).sdkData, `${home}/.local/share/pebble-sdk`);
    fs.mkdirSync(`${home}/.pebble-sdk`);
    assert.equal(findNativeTools(home, { XDG_DATA_HOME: `${home}/data/share` }).sdkData, `${home}/.pebble-sdk`);
});

test('pebble-tool from pipx or from another folder is found with its own Python', posix, t => {
    const { home, program } = homeFolder(t);
    const python = program('.local/share/pipx/venvs/pebble-tool/bin/python');
    const real = program('.local/share/pipx/venvs/pebble-tool/bin/pebble');
    fs.mkdirSync(`${home}/.local/bin`, { recursive: true });
    fs.symlinkSync(real, `${home}/.local/bin/pebble`);
    const pipx = findNativeTools(home, {});
    assert.deepEqual([pipx.pebbleTool, pipx.pebbleToolPython], [`${home}/.local/bin/pebble`, python]);
    fs.rmSync(`${home}/.local/bin/pebble`);
    const other = program('opt/env/python3.12');
    program('opt/bin/pebble', `#!${other} -E\nimport pebble_tool\n`);
    const shell = findNativeTools(home, {}, { path: [`${home}/opt/bin`] });
    assert.deepEqual([shell.pebbleTool, shell.pebbleToolPython, shell.toolDirs.includes(`${home}/opt/bin`)], [`${home}/opt/bin/pebble`, other, true]);
});

test('a Node.js that only the user\'s shell knows is added behind the usual folders', posix, async t => {
    const { home, program } = homeFolder(t);
    const bin = `${home}/.nvm/versions/node/v24.0.0/bin`;
    program('.nvm/versions/node/v24.0.0/bin/npm');
    // It answers `node -p` as Node.js does; the shell itself is a stand-in with the user's profile in it.
    program('.nvm/versions/node/v24.0.0/bin/node', `#!/bin/sh\necho "@@node=${bin}/node"\n`);
    const shell = program('shell', `#!/bin/bash\nexport PATH="${bin}:$PATH"\necho noise\nshift 2\nexec /bin/bash --noprofile --norc "$@"\n`);
    const facts = parseShellFacts(`PATH=${bin}:/usr/bin\n@@node=${bin}/node\n`);
    // The system's own Node.js is preferred where there is one.
    const system = knownPath(home).split(':').some(dir => fs.existsSync(`${dir}/node`));
    assert.equal(findNativeTools(home, {}, facts).toolDirs.includes(bin), !system);
    const before = process.env.SHELL;
    process.env.SHELL = shell;
    t.after(() => { if (before === undefined) { delete process.env.SHELL; } else { process.env.SHELL = before; } });
    const target = nativeRuntime('alex', home);
    await runWithRuntime(target, () => locateNativeTools());
    const { PATH } = runtimeEnv(target);
    assert.ok(PATH.startsWith(knownPath(home)), PATH);
    assert.equal(target.toolDirs.includes(bin), !system);
});

test('a shell that never answers does not stop the check', posix, async t => {
    const { home, program } = homeFolder(t);
    const before = process.env.SHELL;
    process.env.SHELL = program('shell', '#!/bin/sh\necho PATH=/from/it\nsleep 60\n');
    t.after(() => { if (before === undefined) { delete process.env.SHELL; } else { process.env.SHELL = before; } });
    const target = nativeRuntime('alex', home);
    const started = Date.now();
    await runWithRuntime(target, () => locateNativeTools());
    assert.ok(Date.now() - started < 15_000);
    assert.equal(target.pebbleTool, `${home}/.local/bin/pebble`);
});
