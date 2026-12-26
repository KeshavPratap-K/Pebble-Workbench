import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { LOST_RE, WATCH_LINK } from './watch-link.js';
import { WATCH_TIMEOUTS, WatchConnection, WatchDeployment, WatchState, connectionArgs, explainSignInFailure, explainWatchFailure, parseAccountStatus, parsePhoneAddress, redact } from './watch.js';
import { WslProcess, WslResult, WslRunOptions, buildWslArgs } from './wsl.js';

const CLOUD: WatchConnection = { kind: 'cloudpebble' };
const PHONE: WatchConnection = { kind: 'phone', address: '192.168.1.20' };

test('phone addresses and arguments', () => {
    assert.equal(parsePhoneAddress(' 192.168.1.20 '), '192.168.1.20');
    assert.equal(parsePhoneAddress('10.0.0.7:9001'), '10.0.0.7:9001');
    for (const bad of ['', 'phone', '192.168.1', '192.168.1.256', '0.0.0.0', '224.0.0.1', '255.255.255.255', '1.2.3.4:0', '1.2.3.4:70000', '1.2.3.4; rm', '--emulator', '::1', 'http://1.2.3.4']) {
        assert.throws(() => parsePhoneAddress(bad), Error, bad);
    }
    assert.deepEqual(connectionArgs(CLOUD), ['--cloudpebble']);
    assert.deepEqual(connectionArgs(PHONE), ['--phone', '192.168.1.20']);
});

test('what pebble-tool 5.3.0 prints, and what it means', () => {
    const outcome = (text: string, c: WatchConnection = CLOUD) => explainWatchFailure(text, c).outcome;
    assert.equal(outcome("You must be logged in ('pebble login') to use the CloudPebble connection.\n"), 'authRequired');
    assert.equal(outcome('Sending v2 auth frame...\nFailed to authenticate to the CloudPebble proxy.\n'), 'authFailed');
    assert.equal(outcome('This pbw has no emery build (it has basalt). Add "emery" to targetPlatforms in package.json and rebuild.\n', PHONE), 'unsupportedPlatform');
    assert.equal(outcome("[Errno 2] No such file or directory: '/mnt/c/a/build/a.pbw'\n"), 'missingArtifact');
    assert.equal(outcome("No such file or directory: '/tmp/a'\na.pbw\n"), 'failed', 'the name must be on the same line');
    const start = Date.now();
    assert.equal(outcome('No such file or directory: '.repeat(20000)), 'failed');
    assert.ok(Date.now() - start < 1000, 'a repeated phrase takes no noticeable time');
    assert.equal(outcome('Installing app...\nTimed out waiting for install confirmation.\n'), 'timeout');
    assert.equal(outcome('Installing app...\nApp install failed.\n'), 'failed');
    assert.equal(outcome('[Errno 111] Connection refused\n', PHONE), 'connectionFailed');
    assert.equal(outcome("Connected, but the watch didn't answer.\n", PHONE), 'connectionFailed');
    assert.equal(outcome('something else\n'), 'failed');
    assert.deepEqual(parseAccountStatus('Firebase login status: logged out\n'), { state: 'signedOut' });
    assert.deepEqual(parseAccountStatus('Firebase login status: logged in\nEmail: a@example.invalid\nDeveloper link: not linked\n'), { state: 'signedIn', email: 'a@example.invalid' });
    assert.deepEqual(parseAccountStatus('Firebase login status: logged in\nEmail: unknown\nDeveloper link: check failed\nDeveloper link error: Token expired\n'), { state: 'unverified', email: undefined, detail: 'Token expired' });
    assert.equal(parseAccountStatus('Traceback').state, 'unknown');
    assert.match(explainSignInFailure('OSError: [Errno 98] Address already in use'), /Port 60000/);
    assert.match(explainSignInFailure('OAuth provider callback failed (DENIED)'), /DENIED/);
    // pebble-tool ends its output with these when there is something newer.
    const notices = '\n\x1b[1m\x1b[33mA new pebble-tool is available: v5.4.0 (current: v5.3.0)\x1b[0m\n\x1b[33m  Update with: uv tool upgrade pebble-tool\x1b[0m\n\nA new SDK is available: v4.10 (current: v4.9)\n  Update with: pebble sdk install latest\n';
    assert.equal(explainSignInFailure('OAuth provider callback failed (DENIED)' + notices), 'The sign-in did not succeed: OAuth provider callback failed (DENIED)');
    assert.equal(explainSignInFailure(notices), 'The sign-in did not succeed: pebble-tool gave no reason');
    assert.equal(explainWatchFailure('Something new.' + notices, CLOUD).message, 'pebble-tool stopped: Something new.');
    assert.equal(redact('url?key=AIzaSecret&x=1 id_token=abc eyJhbGciOi.eyJzdWIi.sig-1'), 'url?key=<hidden>&x=1 id_token=<hidden> <token>');
});

test('a sign-in that cannot start leaves nothing busy', async () => {
    class Unstartable extends WatchDeployment {
        protected override start(): never { throw new Error('The saved runtime choice is not valid.'); }
    }
    const watch = new Unstartable({ onOutput: () => undefined, onWatchState: () => undefined });
    const r = await watch.startSignIn();
    assert.equal(r.ok, false);
    assert.match(r.diagnostics[0].message, /not valid/);
    assert.equal(watch.state.phase, 'idle');
});

test('a lost connection: what it means in each phase', () => {
    const why = (output: string, c: WatchConnection = CLOUD) => explainWatchFailure(output, c);
    const sending = 'Waiting for the watch to answer...\nInstalling app...\n';
    for (const [output, connection, message] of [
        ['Waiting for phone to connect...\nConnection lost (closed, not sent): Connection gracefully closed by peer.\n', CLOUD, 'The connection to CloudPebble was lost.'],
        ['Waiting for the watch to answer...\nConnection lost (left, not sent): \n', CLOUD, 'The connection to the phone was lost.'],
        ['Waiting for the watch to answer...\nConnection lost (closed, not sent): [Errno 104] Connection reset by peer\n', PHONE, 'The connection to the phone was lost.'],
        [`${sending}Connection lost (silent, not sent): nothing received for 31 s\n`, PHONE, 'The connection to the phone was lost. The app was not sent completely, so it was not installed.'],
        [`${sending}Connection lost (quiet, sent): no message from the phone for 75 s\n`, CLOUD, 'The connection to the phone was lost. The watch may have received the app anyway: look at it.'],
        // Of a log stream after the installation.
        [`${sending}App install succeeded.\nConnection lost (left, sent): \n`, CLOUD, 'The connection to the phone was lost.'],
    ] as const) {
        const { outcome, message: said, action } = why(output, connection);
        assert.deepEqual([outcome, said], ['connectionLost', message]);
        assert.match(action!, /Turn Dev Connection on again/);
    }
    assert.equal(LOST_RE.test('[10:00:00] app.c:1> Connection lost (closed, sent): x'), false, 'a line of an app is not taken for it');
    // The script has to pass wsl.exe as an argument.
    assert.doesNotThrow(() => buildWslArgs({ distribution: 'Pebble-Dev', user: 'pebble', executable: '/usr/bin/env', args: ['-c', WATCH_LINK] }));
});

/** A deployment whose pebble commands are played by the test; `stubborn` ones do not end when they are killed. */
class PlayedWatch extends WatchDeployment {
    static make(stubborn = false) {
        const states: WatchState[] = [], out = { text: '' };
        const watch = new PlayedWatch({ onOutput: (_c, t) => { out.text += t; }, onWatchState: s => states.push(s) }, { ...WATCH_TIMEOUTS, killing: 50, waitingForWatch: 200 });
        watch.stubborn = stubborn;
        return { watch, out, phases: () => states.map(s => s.phase).filter((p, i, a) => p !== a[i - 1]) };
    }
    stubborn = false;
    killed = 0;
    args: string[] = [];
    path: Promise<string> = Promise.resolve('/a.pbw');
    say!: (text: string) => void;
    end!: (exitCode: number | null, cancelled?: boolean) => void;
    protected override linuxPath() { return this.path; }
    protected override start(args: string[], options: WslRunOptions): WslProcess {
        this.args = args;
        this.say = text => options.onOutput?.(text, 'stdout');
        const result = new Promise<WslResult>(resolve => {
            this.end = (exitCode, cancelled = false) => resolve({ commandLine: [], exitCode, stdout: '', stderr: '', timedOut: false, cancelled, truncated: false, durationMs: 0 });
        });
        return { result, kill: () => { this.killed++; if (!this.stubborn) { this.end(null, true); } } };
    }
}
const soon = () => new Promise(resolve => setImmediate(resolve));

test('the phases are the real ones, and a lost connection frees the deployment', async () => {
    const { watch, phases } = PlayedWatch.make();
    const cloud = watch.install('C:\\a.pbw', CLOUD, false);
    await soon();
    watch.say('Connected to CloudPebble proxy websocket.\nWaiting for phone to connect...\n');
    watch.say('Connected.\nWaiting for the watch to answer...\n');
    assert.equal(watch.state.phase, 'waitingForWatch', 'not installing yet');
    watch.say('Installing app...\n');
    watch.say('Connection lost (left, sent): \n');
    watch.end(1);
    assert.equal((await cloud).outcome, 'connectionLost');
    assert.deepEqual(phases(), ['connecting', 'waitingForPhone', 'waitingForWatch', 'installing', 'idle']);

    const local = watch.install('C:\\a.pbw', PHONE, false);
    await soon();
    watch.say('Waiting for the watch to answer...\n');
    const { outcome, diagnostics } = await local;
    assert.deepEqual([outcome, diagnostics[0].message], ['timeout', 'The phone is connected, but the watch did not answer.']);
    assert.equal(watch.state.phase, 'idle');
});

test('Cancel and closing the window end every phase, also when the command does not end', async () => {
    const output = ['', 'Waiting for phone to connect...\n', 'Waiting for the watch to answer...\n', 'Installing app...\n'];
    for (const stubborn of [false, true]) {
        for (let steps = 0; steps <= output.length; steps++) {
            const { watch } = PlayedWatch.make(stubborn);
            // Step 0: still preparing, with a path that never arrives.
            if (steps === 0) { watch.path = new Promise(() => undefined); }
            const pending = watch.install('C:\\a.pbw', CLOUD, false);
            await soon();
            for (const text of output.slice(0, steps)) { watch.say(text); }
            if (steps % 2) { watch.cancel(); } else { await watch.dispose(); }
            assert.equal((await pending).outcome, 'cancelled', `${steps} ${stubborn}`);
            assert.deepEqual([watch.state.phase, watch.killed], ['idle', steps === 0 ? 0 : 1]);
        }
    }
    const { watch } = PlayedWatch.make(true);
    void watch.startSignIn();
    const ended = watch.finishSignIn();
    watch.cancel();
    assert.match((await ended).diagnostics[0].message, /cancelled/);
    assert.equal(watch.state.phase, 'idle');
});

test('a log stream says when its connection is lost, whatever the exit code', async () => {
    const { watch, out } = PlayedWatch.make();
    await watch.startLogs(PHONE);
    watch.say('[10:00:00] app.c:1> hello\n');
    assert.equal(watch.state.logs, 'receiving');
    // pebble-tool itself may notice first and end without an error.
    watch.say('Connection lost (closed, not sent): Connection to remote host was lost.\nDisconnected.\n');
    watch.end(0);
    await soon();
    assert.equal(watch.state.logs, 'off');
    assert.match(out.text, /\[The connection to the phone was lost\. Turn Dev Connection on again/);

    out.text = '';
    const installed = watch.install('C:\\a.pbw', CLOUD, true);
    await soon();
    assert.ok(watch.args.includes('--logs'));
    watch.say('Installing app...\nApp install succeeded.\n');
    assert.equal((await installed).outcome, 'installed');
    assert.equal(watch.state.logs, 'waiting');
    watch.say('Connection lost (left, sent): \n');
    watch.end(1);
    await soon();
    assert.deepEqual([watch.state.logs, watch.state.last!.outcome], ['off', 'installed']);
    assert.match(out.text, /\[The connection to the phone was lost\. Turn/);

    await watch.startLogs(PHONE);
    out.text = '';
    watch.stopLogs();
    await soon();
    assert.equal(out.text, '[watch log stream stopped]\n');
});
