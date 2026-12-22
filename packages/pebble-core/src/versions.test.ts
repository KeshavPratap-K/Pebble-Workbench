// Version management against a simulated runtime: nothing here touches WSL or the network.
// The real commands are checked in versions-live.test.ts.
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { RuntimeVersions, VersionHost, VersionRequest, availableUpdates, availableVersions, changeProblem, changeVersion, checkUpdates, parseReleases, parseSdkList, targetChips, versionState } from './versions.js';

const SEVEN = ['aplite', 'basalt', 'chalk', 'diorite', 'emery', 'flint', 'gabbro'];
const sdk = (ids: string[], extra: Partial<RuntimeVersions> = {}) =>
    ({ activeSdk: '4.44', platforms: ids.map(id => ({ id, emulator: true })), matches: {}, ...extra });
const ids = (list: { id: string }[]) => list.map(c => c.id);

test('targets: every known platform is listed and each declared one is highlighted', () => {
    const chips = targetChips(['emery', 'flint', 'gabbro'], sdk(SEVEN));
    assert.deepEqual(ids(chips), SEVEN);
    assert.deepEqual(ids(chips.filter(c => c.declared)), ['emery', 'flint', 'gabbro']);
    assert.deepEqual(ids(chips.filter(c => c.runnable)), ['emery', 'flint', 'gabbro']);
    assert.equal(chips.find(c => c.id === 'aplite')!.note, 'Not in targetPlatforms in package.json.');
    // One target, then a changed manifest.
    assert.deepEqual(ids(targetChips(['basalt'], sdk(SEVEN)).filter(c => c.runnable)), ['basalt']);
    assert.deepEqual(ids(targetChips(['chalk', 'diorite'], sdk(SEVEN)).filter(c => c.runnable)), ['chalk', 'diorite']);
    // No list (or an empty one) builds everything the SDK has.
    for (const none of [undefined, []]) { assert.equal(targetChips(none, sdk(SEVEN)).filter(c => c.runnable).length, 7); }
});

test('targets: what the SDK lacks stays visible and cannot be run; what it has beyond the known ones appears', () => {
    const old = targetChips(['emery', 'gabbro'], sdk(['aplite', 'basalt', 'emery'], { activeSdk: '4.4' }));
    const gabbro = old.find(c => c.id === 'gabbro')!;
    assert.deepEqual([gabbro.declared, gabbro.supported, gabbro.runnable], [true, false, false]);
    assert.equal(gabbro.note, 'In targetPlatforms, but SDK 4.4 has no gabbro.');
    assert.deepEqual(ids(old.filter(c => c.runnable)), ['emery']);
    assert.equal(targetChips(['gabbro'], sdk(['emery'])).filter(c => c.runnable).length, 0);

    const newer = targetChips(['emery', 'obsidian', 'nonsense'], sdk([...SEVEN, 'obsidian']));
    assert.deepEqual(ids(newer).slice(7), ['obsidian', 'nonsense']);
    assert.equal(newer.find(c => c.id === 'obsidian')!.runnable, false);
    assert.equal(newer.find(c => c.id === 'nonsense')!.supported, false);

    // A capability entry, read by the SDK itself.
    const round = targetChips(['round'], sdk(SEVEN, { matches: { round: ['chalk', 'gabbro'] } }));
    assert.deepEqual(ids(round.filter(c => c.declared)), ['chalk', 'gabbro']);
    assert.deepEqual(ids(round), SEVEN);

    // Without a readable runtime nothing is called unsupported.
    assert.ok(targetChips(['emery']).every(c => c.supported === undefined));
});

test('available versions: parsed from pebble sdk list and PyPI; offline is said, not guessed', () => {
    assert.deepEqual(parseSdkList('Installed SDKs:\n4.44 (active)\n\nAvailable SDKs (default / track production channel):\n4.33.1\n4.45 (beta)\n'), { sdks: ['4.45', '4.33.1'] });
    assert.deepEqual(parseSdkList('Installed SDKs:\n4.44 (active)\n\nAvailable SDKs (default / track production channel):\n'), { sdks: [] });
    assert.equal(parseSdkList('Available SDKs:\nCould not fetch list of available SDKs.\n').error, 'pebble-tool could not fetch the list of available SDKs.');
    assert.deepEqual(parseReleases({ releases: { '5.2.0': [{ yanked: false }], '5.10.0': [{}], '5.1.0': [{ yanked: true }], '5.0': [] } }), ['5.10.0', '5.2.0']);
});

interface Sim {
    host: VersionHost;
    state: { sdks: string[]; incomplete: string[]; active?: string; tool: string; runs: boolean; manager: 'uv' | 'pipx'; uv?: string };
    commands: string[];
}

/** A runtime whose commands change `state`; `behave` can make one fail or be cancelled. */
function sim(behave: (command: string, state: Sim['state']) => { exitCode?: number; cancelled?: boolean } | void = () => { }): Sim {
    const state: Sim['state'] = { sdks: ['4.44'], incomplete: [], active: '4.44', tool: '5.3.0', runs: true, manager: 'uv', uv: '/usr/local/bin/uv' };
    const commands: string[] = [];
    const reply = (stdout = '', exitCode = 0, cancelled = false) => ({ exitCode, stdout, stderr: '', cancelled, timedOut: false });
    const host: VersionHost = {
        runtime: { distribution: 'Fake', user: 'pebble', home: '/home/pebble', managed: true },
        fetchReleases: async () => { throw new Error('getaddrinfo ENOTFOUND'); },
        run: async (executable, args) => {
            if (executable === '/usr/bin/python3') {
                return args[3].includes('pebble_sdk_platform') ? reply(JSON.stringify({
                    sdks: state.sdks.map(v => ({ version: v, needsTool: v === '4.44' ? '5.1.0' : null, incomplete: state.incomplete.includes(v) })),
                    activeSdk: state.active, matches: {}, tool: { version: state.tool, manager: state.manager, uv: state.uv, python: '/usr/bin/python3.12', extras: [] },
                })) : reply();
            }
            const command = args.slice(2).map(a => a.replace(/^.*\/(?=[a-z]+$)/, '')).join(' ');
            if (command.startsWith('uv pip freeze')) { return reply('pypkjs==2.0.0\npebble-tool==5.3.0\n'); }
            if (command === 'pebble --version') { return reply('', state.runs ? 0 : 1); }
            if (args.includes('sdk') && args.includes('list')) { return reply('Available SDKs:\nCould not fetch list of available SDKs.\n'); }
            if (executable === '/usr/bin/rm') { return reply(); }
            commands.push(command);
            const outcome = behave(command, state) ?? {};
            if (outcome.exitCode || outcome.cancelled) { return reply('', outcome.exitCode ?? 1, !!outcome.cancelled); }
            const [, verb, ...rest] = command.split(' ').slice(0);
            const version = command.split(' ').pop()!.replace('pebble-tool==', '');
            if (command.startsWith('uv tool install')) { state.tool = version; state.runs = true; return reply(); }
            if (verb === 'sdk' && rest[0] === 'install') { state.sdks.push(version); state.active = version; }
            if (verb === 'sdk' && rest[0] === 'activate') { state.active = version; }
            if (verb === 'sdk' && rest[0] === 'uninstall') { state.sdks = state.sdks.filter(v => v !== version); if (state.active === version) { state.active = state.sdks[0]; } }
            return reply();
        },
    };
    return { host, state, commands };
}

const change = (s: Sim, action: VersionRequest['action'], version: string, runtime = 'pebble@Fake') =>
    changeVersion({ action, version, runtime }, () => { }, new AbortController().signal, s.host);

test('changes: refused ones run nothing', async () => {
    const s = sim();
    for (const [action, version, text] of [
        ['activate', '9.9', 'not installed'], ['remove', '4.44', 'active SDK cannot be removed'], ['install', '4.44', 'installed already'],
        ['install', 'latest; rm -rf /', 'not a version number'], ['install', '../4.4', 'not a version number'],
        ['tool', '5.0.40', 'needs pebble-tool 5.1.0'], ['tool', '5.3.0', 'installed already'],
    ] as const) {
        const r = await change(s, action, version);
        assert.equal(r.ok, false);
        assert.match(r.diagnostics[0].message, new RegExp(text), `${action} ${version}`);
    }
    assert.match((await change(s, 'install', '4.33.1', 'me@MyUbuntu')).diagnostics[0].message, /runtime changed/);
    assert.deepEqual(s.commands, []);

    s.state.manager = 'pipx';
    assert.match((await change(s, 'tool', '5.2.0')).diagnostics[0].message, /pipx install --force pebble-tool==5.2.0/);
    s.state.manager = 'uv';
    s.state.uv = undefined;
    assert.match((await change(s, 'tool', '5.2.0')).diagnostics[0].message, /uv was not found/);
    assert.deepEqual(s.commands, []);

    const versions = { sdks: [{ version: '5.0', needsTool: '6.0', incomplete: false }, { version: '4.9', incomplete: true }], activeSdk: '4.44', matches: {}, tool: { version: '5.3.0', manager: 'uv' as const, extras: [] } };
    assert.match(changeProblem({ action: 'activate', version: '5.0' }, versions)!, /needs pebble-tool 6.0/);
    assert.match(changeProblem({ action: 'activate', version: '4.9' }, versions)!, /incomplete/);
});

test('changes: install, activate and remove are verified by reading back', async () => {
    const s = sim();
    assert.equal((await change(s, 'install', '4.33.1')).ok, true);
    assert.equal(s.state.active, '4.33.1');
    assert.equal((await change(s, 'activate', '4.44')).ok, true);
    assert.equal((await change(s, 'remove', '4.33.1')).ok, true);
    assert.deepEqual(s.commands, ['pebble sdk install 4.33.1', 'pebble sdk activate 4.44', 'pebble sdk uninstall --keep-data 4.33.1']);
    // Exit 0 that changed nothing is not success.
    const ignored = sim(() => ({ exitCode: 0 }));
    ignored.state.sdks.push('4.4');
    const quiet: VersionHost = { ...ignored.host, run: (e, a, o) => a.includes('activate') ? Promise.resolve({ exitCode: 0, stdout: '', stderr: '', cancelled: false, timedOut: false }) : ignored.host.run(e, a, o) };
    const r = await changeVersion({ action: 'activate', version: '4.4', runtime: 'pebble@Fake' }, () => { }, new AbortController().signal, quiet);
    assert.equal(r.ok, false);
    assert.match(r.diagnostics[0].message, /active SDK is 4.44/);
});

test('a failed or cancelled SDK install is removed and the previous SDK activated again', async () => {
    for (const outcome of [{ exitCode: 1 }, { cancelled: true }]) {
        const s = sim((command, state) => {
            if (command !== 'pebble sdk install 4.33.1') { return; }
            // As pebble-tool leaves it when killed during the toolchain download.
            state.sdks.push('4.33.1');
            state.incomplete.push('4.33.1');
            state.active = '4.33.1';
            return outcome;
        });
        const r = await change(s, 'install', '4.33.1');
        assert.equal(r.ok, false);
        assert.match(r.diagnostics[0].message, outcome.cancelled ? /was cancelled\. Nothing of it is left; the active SDK is 4.44\./ : /failed \(exit 1\).*active SDK is 4.44/);
        assert.deepEqual([s.state.sdks, s.state.active], [['4.44'], '4.44']);
    }
    // When even the clean-up fails, what is there is reported with a way out.
    const stuck = sim((command, state) => {
        if (command.includes('install 4.33.1') && !command.includes('uninstall')) { state.sdks.push('4.33.1'); state.active = '4.33.1'; }
        return { exitCode: 1 };
    });
    const r = await change(stuck, 'install', '4.33.1');
    assert.match(r.diagnostics[0].message, /Now installed: 4.44, 4.33.1; active: 4.33.1/);
    assert.match(r.diagnostics[0].action!, /pebble sdk activate 4.44/);
});

test('pebble-tool: a replacement is verified, and a failed one goes back to the previous version', async () => {
    const good = sim();
    assert.equal((await change(good, 'tool', '5.2.0')).ok, true);
    assert.deepEqual(good.commands, ['uv tool install --python /usr/bin/python3.12 pebble-tool==5.2.0']);

    // Resolution fails: uv leaves the old environment; nothing else is done.
    const missing = sim(command => command.endsWith('==5.9.9') ? { exitCode: 2 } : undefined);
    const r = await change(missing, 'tool', '5.9.9');
    assert.match(r.diagnostics[0].message, /failed \(exit 2\).*pebble-tool 5.3.0 is installed and runs/);
    assert.equal(missing.commands.length, 1);

    // Cancelled half-way, leaving a broken environment: the previous version is installed again with its packages.
    const broken = sim((command, state) => {
        if (command.endsWith('==5.2.0')) { state.runs = false; return { cancelled: true }; }
        return undefined;
    });
    const c = await change(broken, 'tool', '5.2.0');
    assert.match(c.diagnostics[0].message, /was cancelled\. pebble-tool 5.3.0 is installed and runs/);
    assert.match(broken.commands[1], /^uv tool install .*--reinstall --constraints \S+ pebble-tool==5.3.0$/);
});

test('offline: installed versions are still read; the available ones are reported as unreadable', async () => {
    const s = sim();
    const state = await versionState(['emery'], s.host);
    assert.deepEqual(state.versions!.sdks.map(v => v.version), ['4.44']);
    const available = await availableVersions(s.host);
    assert.deepEqual([available.sdks, available.tools], [[], []]);
    assert.match(available.sdkError!, /could not fetch/);
    assert.match(available.toolError!, /PyPI could not be read: getaddrinfo/);

    // A runtime that cannot be read: the manifest's targets are still shown.
    const dead = await versionState(['emery'], { ...s.host, run: async () => ({ exitCode: 1, stdout: '', stderr: 'no such distribution', cancelled: false, timedOut: false }) });
    assert.match(dead.error!, /could not be read/);
    assert.equal(dead.targets.filter(t => t.declared).length, 1);
});

test('updates: the newest stable release above what is installed; betas, older and unchangeable tools are not offered', () => {
    const installed = (sdks: string[], tool: Partial<RuntimeVersions['tool']> = {}): RuntimeVersions =>
        ({ sdks: sdks.map(version => ({ version, incomplete: false })), activeSdk: sdks[0], matches: {}, tool: { version: '5.3.2', manager: 'uv', uv: '/usr/local/bin/uv', extras: [], ...tool } });
    const offer = (sdks: string[], tools: string[]) => ({ sdks, tools });
    assert.deepEqual(availableUpdates(installed(['4.44']), offer(['4.33.1', '4.45', '4.46-beta1'], ['5.3.3', '5.3.10', '5.4.0rc1', '5.3.2'])), { sdk: '4.45', tool: '5.3.10' });
    // Up to date, or only older and pre-release versions offered.
    assert.deepEqual(availableUpdates(installed(['4.44']), offer(['4.33.1'], ['5.3.2', '5.3.1', '5.4.0b2'])), { sdk: undefined, tool: undefined });
    // An older SDK kept active beside a newer one: the newest installed counts.
    assert.equal(availableUpdates({ ...installed(['4.45', '4.33.1']), activeSdk: '4.33.1' }, offer(['4.45'], [])).sdk, undefined);
    // Nothing installed is setup's job; a tool installed some other way is changed where it was installed.
    assert.deepEqual(availableUpdates(installed([], { version: undefined, manager: 'missing' }), offer(['4.45'], ['5.4.0'])), { sdk: undefined, tool: undefined });
    assert.equal(availableUpdates(installed(['4.44'], { manager: 'pipx' }), offer([], ['5.4.0'])).tool, undefined);
    assert.equal(availableUpdates(installed(['4.44'], { extras: ['requests'] }), offer([], ['5.4.0'])).tool, undefined);
});

test('updates: the startup check never throws; offline and unreadable runtimes are problems for the log', async () => {
    const s = sim();
    const offline = await checkUpdates(s.host);
    assert.deepEqual([offline.sdk, offline.tool], [undefined, undefined]);
    assert.equal(offline.problems.length, 2);

    const online: VersionHost = { ...s.host, fetchReleases: async () => ({ releases: { '5.3.0': [{}], '5.4.0': [{}] } }) };
    const unread = 'pebble-tool could not fetch the list of available SDKs.';
    assert.deepEqual(await checkUpdates(online), { sdk: undefined, tool: '5.4.0', sdkError: unread, toolError: undefined, problems: [unread] });

    const dead = await checkUpdates({ ...online, run: async () => ({ exitCode: 1, stdout: '', stderr: 'no such distribution', cancelled: false, timedOut: false }) });
    assert.equal(dead.tool, undefined);
    assert.match(dead.problems[0], /could not be read/);
});

test('updates: a distribution the user selected is never checked at startup; nothing runs there', async () => {
    const s = sim();
    let runs = 0, fetches = 0;
    const own: VersionHost = {
        ...s.host, runtime: { ...s.host.runtime, distribution: 'Ubuntu', managed: false },
        run: async (...args) => { runs++; return s.host.run(...args); },
        fetchReleases: async () => { fetches++; return { releases: { '5.4.0': [{}] } }; },
    };
    const result = await checkUpdates(own);
    assert.deepEqual([result.sdk, result.tool, runs, fetches], [undefined, undefined, 0, 0]);
    assert.equal(result.problems.length, 1);
    assert.match(result.problems[0], /Ubuntu is not the managed runtime/);
});
