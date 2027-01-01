// The in-app updater's states, settings and busy guard, with electron-updater's autoUpdater replaced by a stub.
// Nothing here touches the network; the real update is checked by hand against a real release.
import { test } from 'node:test';
import * as path from 'node:path';
import * as assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
    CHECK_INTERVAL_MS, FIRST_CHECK_DELAY_MS, UpdateController, UpdateStatus, UpdaterBackend, shortNotes, updateRestartBlocker, updateSummary
} from './app-update.js';

class StubUpdater extends EventEmitter implements UpdaterBackend {
    autoDownload = true;
    allowPrerelease = false;
    autoInstallOnAppQuit = false;
    checks = 0;
    downloads = 0;
    installs: [boolean | undefined, boolean | undefined][] = [];
    checkResult: Promise<unknown> = Promise.resolve({});
    checkForUpdates(): Promise<unknown> { this.checks++; return this.checkResult; }
    downloadUpdate(): Promise<unknown> { this.downloads++; return Promise.resolve([]); }
    quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void { this.installs.push([isSilent, isForceRunAfter]); }
}

class FakeTimers {
    pending: { fn: () => void; ms: number; id: number }[] = [];
    next = 1;
    setTimeout = (fn: () => void, ms: number) => { const id = this.next++; this.pending.push({ fn, ms, id }); return id; };
    clearTimeout = (id: unknown) => { this.pending = this.pending.filter(t => t.id !== id); };
    /** Runs the oldest timer; returns its delay. */
    fire(): number { const t = this.pending.shift(); assert.ok(t, 'a timer is pending'); t.fn(); return t.ms; }
}

const make = (backend?: StubUpdater) => {
    const timers = new FakeTimers();
    const logs: string[] = [];
    const states: string[] = [];
    const controller = new UpdateController({
        backend, currentVersion: '0.1.1', timers, now: () => 1000, log: line => logs.push(line),
        releaseNotesUrl: v => `https://example.invalid/releases${v ? `/tag/v${v}` : ''}`,
    });
    controller.onChange(s => states.push(s.state));
    return { controller, timers, logs, states };
};
const tick = () => new Promise(resolve => setImmediate(resolve));

test('no feed: disabled, never checks, ignores every action', async () => {
    const { controller, timers, states } = make(undefined);
    assert.equal(controller.current.state, 'disabled');
    controller.configure({ mode: 'default', channel: 'alpha' });
    assert.equal(timers.pending.length, 0, 'no automatic check is scheduled');
    assert.equal((await controller.check(true)).state, 'disabled');
    assert.equal(controller.download().state, 'disabled');
    assert.equal(controller.install(), false);
    assert.ok(states.every(s => s === 'disabled'), states.join());
});

test('mode and channel set autoDownload and allowPrerelease; autoInstallOnAppQuit is on', () => {
    const stub = new StubUpdater();
    const { controller } = make(stub);
    assert.equal(stub.autoInstallOnAppQuit, true);
    controller.configure({ mode: 'default', channel: 'alpha' });
    assert.deepEqual([stub.autoDownload, stub.allowPrerelease], [true, true]);
    controller.configure({ mode: 'manual', channel: 'stable' });
    assert.deepEqual([stub.autoDownload, stub.allowPrerelease], [false, false]);
    controller.configure({ mode: 'none', channel: 'alpha' });
    assert.deepEqual([stub.autoDownload, stub.allowPrerelease], [false, true]);
    // Unknown values fall back to the defaults (default, alpha).
    const status = controller.configure({ mode: 'sometimes' as never, channel: 'beta' as never });
    assert.deepEqual([status.mode, status.channel, stub.autoDownload, stub.allowPrerelease], ['default', 'alpha', true, true]);
});

test('default mode: first check after 30 s, then every 4 hours', async () => {
    const stub = new StubUpdater();
    const { controller, timers } = make(stub);
    controller.configure({ mode: 'default', channel: 'alpha' });
    assert.equal(stub.checks, 0, 'nothing at the start');
    assert.equal(timers.fire(), FIRST_CHECK_DELAY_MS);
    assert.equal(stub.checks, 1);
    stub.emit('update-not-available', { version: '0.1.1' });
    assert.equal(timers.fire(), CHECK_INTERVAL_MS);
    assert.equal(stub.checks, 2);
    assert.equal(timers.pending.length, 1, 'the next check is scheduled');
    await tick();
});

test('manual and none: no automatic checks; none also refuses an asked check', async () => {
    for (const mode of ['manual', 'none'] as const) {
        const stub = new StubUpdater();
        const { controller, timers } = make(stub);
        controller.configure({ mode, channel: 'alpha' });
        assert.equal(timers.pending.length, 0, mode);
        const asked = controller.check(true);
        if (mode === 'manual') { stub.emit('update-not-available', {}); }
        await asked;
        assert.equal(stub.checks, mode === 'manual' ? 1 : 0, mode);
    }
});

test('a build that cannot replace itself: checks by itself, never downloads or installs', async () => {
    const stub = new StubUpdater();
    const timers = new FakeTimers();
    const controller = new UpdateController({ backend: stub, notifyOnly: true, currentVersion: '0.1.1', timers, log: () => undefined });
    for (const mode of ['manual', 'default'] as const) {
        controller.configure({ mode, channel: 'alpha' });
        assert.deepEqual([stub.autoDownload, stub.autoInstallOnAppQuit, stub.allowPrerelease], [false, false, true], mode);
    }
    timers.fire();
    assert.equal(stub.checks, 1, 'the automatic check');
    stub.emit('update-available', { version: '0.1.2' });
    assert.deepEqual([controller.current.state, controller.current.version, controller.current.notifyOnly], ['available', '0.1.2', true]);
    assert.equal(controller.download().state, 'available');
    stub.emit('update-downloaded', { version: '0.1.2' });
    assert.equal(controller.install(), false);
    assert.deepEqual([stub.downloads, stub.installs.length], [0, 0]);
    await tick();
});

test('switching to none cancels the schedule; back to default schedules again', () => {
    const stub = new StubUpdater();
    const { controller, timers } = make(stub);
    controller.configure({ mode: 'default' });
    assert.equal(timers.pending.length, 1);
    controller.configure({ mode: 'none' });
    assert.equal(timers.pending.length, 0);
    controller.configure({ mode: 'default' });
    assert.equal(timers.pending.length, 1);
    assert.equal(timers.pending[0].ms, CHECK_INTERVAL_MS);
});

test('default mode: checking, downloading with percent, ready, then install with relaunch', async () => {
    const stub = new StubUpdater();
    const { controller, states } = make(stub);
    controller.configure({ mode: 'default', channel: 'alpha' });
    void controller.check();
    stub.emit('checking-for-update');
    stub.emit('update-available', { version: '0.1.2' });
    let s: UpdateStatus = controller.current;
    assert.deepEqual([s.state, s.version, s.percent, s.lastResult, s.lastCheck], ['downloading', '0.1.2', 0, 'found', 1000]);
    assert.equal(s.releaseNotesUrl, 'https://example.invalid/releases/tag/v0.1.2');
    stub.emit('download-progress', { percent: 41.7 });
    assert.equal(controller.current.percent, 41);
    stub.emit('update-downloaded', { version: '0.1.2' });
    s = controller.current;
    assert.deepEqual([s.state, s.version, s.percent], ['ready', '0.1.2', undefined]);
    assert.equal(stub.downloads, 0, 'electron-updater downloads by itself in default mode');
    assert.equal(controller.install(), true);
    assert.deepEqual(stub.installs, [[true, true]], 'silent install, then the new version starts');
    assert.deepEqual([...new Set(states)], ['idle', 'checking', 'downloading', 'ready']);
    await tick();
});

test('manual mode: available, then the download only when asked', async () => {
    const stub = new StubUpdater();
    const { controller } = make(stub);
    controller.configure({ mode: 'manual', channel: 'stable' });
    const asked = controller.check(true);
    stub.emit('update-available', { version: '0.2.0' });
    const result = await asked;
    assert.deepEqual([result.state, result.version], ['available', '0.2.0']);
    assert.equal(controller.install(), false, 'nothing to install yet');
    assert.equal(controller.download().state, 'downloading');
    assert.equal(stub.downloads, 1);
    assert.equal(controller.download().state, 'downloading', 'a second click does not start another download');
    assert.equal(stub.downloads, 1);
});

test('a check while checking, downloading or ready does nothing', async () => {
    const stub = new StubUpdater();
    const { controller } = make(stub);
    controller.configure({ mode: 'default' });
    void controller.check();
    void controller.check();
    assert.equal(stub.checks, 1);
    stub.emit('update-available', { version: '0.1.2' });
    void controller.check();
    stub.emit('update-downloaded', { version: '0.1.2' });
    void controller.check();
    assert.equal(stub.checks, 1);
    await tick();
});

test('failures: one log line, no state to show, and an asked check gets the result', async () => {
    const stub = new StubUpdater();
    const { controller, logs } = make(stub);
    controller.configure({ mode: 'default' });
    stub.checkResult = Promise.reject(new Error('net::ERR_INTERNET_DISCONNECTED\nstack'));
    stub.checkResult.catch(() => undefined);
    const asked = controller.check(true);
    stub.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED\nstack'));
    const result = await asked;
    await tick();
    assert.deepEqual([result.state, result.lastResult], ['error', 'failed']);
    assert.deepEqual(logs, ['Update check failed: net::ERR_INTERNET_DISCONNECTED']);

    // A failed download (for example a wrong SHA-512) goes back to `available`, so it can be tried again. The
    // rejected downloadPromise of the check's result is handled (no unhandled rejection: node --test would fail).
    const download = Promise.reject(new Error('sha512 checksum mismatch'));
    stub.checkResult = Promise.resolve({ downloadPromise: download });
    void controller.check();
    stub.emit('update-available', { version: '0.1.2' });
    stub.emit('download-progress', { percent: 99 });
    stub.emit('error', new Error('sha512 checksum mismatch, expected abc, got def'));
    assert.deepEqual([controller.current.state, controller.current.percent], ['available', undefined]);
    assert.equal(logs[1], 'Update download failed: sha512 checksum mismatch, expected abc, got def');
    assert.equal(logs.length, 2);
    await tick();
});

test('busy guard: Runtime Setup, operations and watch installs block; emulators do not', () => {
    const idle = { operation: 'none', setupActive: false, watchPhase: 'idle' };
    assert.equal(updateRestartBlocker(idle), undefined);
    assert.match(updateRestartBlocker({ ...idle, setupActive: true }) ?? '', /Runtime Setup/);
    assert.match(updateRestartBlocker({ ...idle, operation: 'build' }) ?? '', /build/);
    assert.match(updateRestartBlocker({ ...idle, watchPhase: 'installing' }) ?? '', /watch/);
});

// electron-updater decides with semver whether a release is newer; a pre-release sorts below its final version.
test('0.2.0-alpha is newer than the 0.1.1 builds and older than 0.2.0', () => {
    // The copy of semver that electron-updater itself uses.
    const from = path.dirname(require.resolve('electron-updater/package.json', { paths: [path.resolve(__dirname, '../../pebble-theia')] }));
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const semver = require(require.resolve('semver', { paths: [from] })) as { gt(a: string, b: string): boolean; prerelease(v: string): unknown[] | null };
    assert.equal(semver.gt('0.2.0-alpha', '0.1.1'), true);
    assert.equal(semver.gt('0.1.1', '0.2.0-alpha'), false);
    assert.equal(semver.gt('0.2.0', '0.2.0-alpha'), true);
    assert.deepEqual(semver.prerelease('0.2.0-alpha'), ['alpha']);
    assert.equal(semver.gt('0.2.1-alpha', '0.2.0-alpha'), true);
    assert.equal(semver.gt('0.2.2-alpha', '0.2.1-alpha'), true);
    assert.equal(semver.gt('0.2.3-alpha', '0.2.2-alpha'), true);
    assert.equal(semver.gt('0.2.4-alpha', '0.2.3-alpha'), true);
    assert.equal(semver.gt('0.2.5-alpha', '0.2.4-alpha'), true);
    assert.equal(semver.gt('0.2.6-alpha', '0.2.5-alpha'), true);
    assert.equal(semver.gt('0.2.7-alpha', '0.2.6-alpha'), true);
    assert.equal(semver.gt('0.2.8-alpha', '0.2.7-alpha'), true);
    assert.equal(semver.gt('0.3.0-alpha', '0.2.8-alpha'), true);
    assert.equal(semver.gt('0.3.1-alpha', '0.3.0-alpha'), true);
    assert.equal(semver.gt('0.3.2-alpha', '0.3.1-alpha'), true);
    assert.equal(semver.gt('0.3.3-alpha', '0.3.2-alpha'), true);
    assert.equal(semver.gt('0.3.4-alpha', '0.3.3-alpha'), true);
    assert.equal(semver.gt('0.3.5-alpha', '0.3.4-alpha'), true);
    assert.equal(semver.gt('0.3.6-alpha', '0.3.5-alpha'), true);
    assert.equal(semver.gt('0.3.7-alpha', '0.3.6-alpha'), true);
});

test('the installer size and the notes of the feed reach the status; a feed without them leaves them out', async () => {
    const stub = new StubUpdater();
    const { controller } = make(stub);
    controller.configure({ mode: 'manual' });
    void controller.check();
    stub.emit('update-available', { version: '0.1.2', files: [{ url: 'a.zip', size: 5 }, { url: 'Setup-0.1.2.exe', size: 193_000_000 }], releaseNotes: '<ul><li>One.</li></ul>' });
    assert.deepEqual([controller.current.downloadSize, controller.current.notes], [193_000_000, ['One']]);
    void controller.check();
    stub.emit('update-available', { version: '0.1.3', files: [{ url: 'Setup.exe' }], releaseNotes: null });
    assert.deepEqual([controller.current.downloadSize, controller.current.notes], [undefined, undefined]);
    void controller.check();
    stub.emit('update-available', { version: '0.1.3' });
    assert.equal(controller.current.downloadSize, undefined);
});

test('a failed download is marked until it is started again', async () => {
    const stub = new StubUpdater();
    const { controller } = make(stub);
    controller.configure({ mode: 'manual' });
    void controller.check();
    stub.emit('update-available', { version: '0.1.2' });
    assert.equal(controller.current.downloadFailed, undefined);
    controller.download();
    stub.emit('error', new Error('net'));
    assert.deepEqual([controller.current.state, controller.current.downloadFailed], ['available', true]);
    assert.equal(controller.download().downloadFailed, undefined);
});

test('release notes: broken or nested markup leaves no tag behind', () => {
    const one = (html: string) => shortNotes(`<ul><li>${html}</li></ul>`);
    assert.deepEqual(one('Fixed <<b>script>alert</b>'), ['Fixed script>alert']);
    assert.deepEqual(one('Fixed <scr<script>ipt>it'), ['Fixed ipt>it']);
    assert.deepEqual(one('Fixed<br/>it <script'), ['Fixed it']);
    assert.deepEqual(one('Size &lt; 5 MB'), ['Size < 5 MB']);
});

test('release notes: the first points as short plain text', () => {
    assert.deepEqual(shortNotes('<ul>\n<li>Panel: <strong>Record</strong> (a &lt;b&gt; &amp; c) saves<br>\na GIF in <code>a.b</code>. More text.</li><li>It&#39;s &#x41; test</li></ul><p>Not a point</p>'),
        ['Panel: Record (a <b> & c) saves a GIF in a.b', "It's A test"]);
    assert.equal(shortNotes('<ul>' + '<li>x</li>'.repeat(9) + '</ul>')!.length, 4);
    const long = shortNotes('<li>' + 'word, '.repeat(60) + '</li>')![0];
    assert.ok(long.length <= 111 && long.endsWith('word…'), long);
    assert.deepEqual(shortNotes('<ul><li>Outer<ul><li>Inner</li></ul></li></ul>'), ['Outer', 'Inner']);
    for (const none of [undefined, null, '', '<p>Text</p>', [{ version: '1', note: 'x' }], '<ul><li> </li></ul>']) { assert.equal(shortNotes(none), undefined); }
    assert.deepEqual(shortNotes('<li>&#9999999; &unknown;</li>'), ['&#9999999; &unknown;'], 'invalid entities stay as they are');
});

test('About: one line for every state, nothing in a build without updates', () => {
    const now = new Date(2026, 11, 22, 12), today = new Date(2026, 11, 22, 9).getTime();
    const say = (s: Partial<UpdateStatus>) => updateSummary({ state: 'idle', mode: 'default', channel: 'alpha', currentVersion: '0.1.1', ...s }, now)?.text;
    assert.equal(updateSummary(undefined), undefined);
    assert.equal(say({ state: 'disabled' }), undefined);
    assert.equal(say({}), 'Not checked for updates yet');
    assert.equal(say({ mode: 'none', lastCheck: today, lastResult: 'up-to-date' }), 'Updates are off');
    assert.equal(say({ lastCheck: today, lastResult: 'up-to-date' }), 'Up to date · checked today');
    assert.match(say({ lastCheck: new Date(2026, 11, 20).getTime(), lastResult: 'up-to-date' })!, /^Up to date · checked .*20/);
    assert.equal(say({ state: 'error', lastCheck: today, lastResult: 'failed' }), 'Could not check for updates · tried today');
    assert.equal(say({ state: 'checking' }), 'Checking for updates…');
    assert.equal(say({ state: 'available', version: '0.1.2' }), '0.1.2 is available');
    assert.equal(say({ state: 'downloading', version: '0.1.2', percent: 42 }), 'Downloading 0.1.2 · 42%');
    assert.equal(say({ state: 'ready', version: '0.1.2', mode: 'none' }), '0.1.2 is ready: restart to update');
});
