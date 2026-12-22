import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { WatchConnection, WatchDeployment, connectionArgs, explainSignInFailure, explainWatchFailure, parseAccountStatus, parsePhoneAddress, redact } from './watch.js';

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
