import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { AptProgress, EtaEstimator, RateMeter, RowProgress, SdkDownloadProgress } from './runtime-setup-progress.js';

// Progress of Runtime Setup's long steps from the tools' own output (apt's APT::Status-Fd lines, pebble-tool's bar).

test('apt: the bar follows apt status through update, upgrade and install, and only moves forward', () => {
    const t0 = 1_000_000;
    const apt = new AptProgress(t0);
    const a = apt.feed('update dlstatus:1:50.0000:Retrieving file 3 of 9', t0 + 1000)!;
    assert.equal(a.fraction, 0.06);
    assert.equal(a.message, 'Updating the package lists: Retrieving file 3 of 9');
    assert.equal(apt.feed('upgrade size 11200000', t0 + 2000), undefined);
    assert.equal(apt.feed('install size 232000000', t0 + 2000), undefined);
    const p = apt.feed('upgrade pmstatus:libc6:50:Unpacking libc6 (amd64)', t0 + 3000)!;
    assert.ok(Math.abs(p.fraction! - 0.21) < 1e-9);
    assert.equal(p.message, 'Installing updates: Unpacking libc6 (amd64)');
    // Downloading the packages: bytes from apt's percentage and the size from --print-uris, and a rate.
    const d1 = apt.feed('install dlstatus:10:10.0:Retrieving file 10 of 120', t0 + 20_000)!;
    assert.equal(d1.message, 'Downloading packages: 23 MB of 232 MB');
    const d2 = apt.feed('install dlstatus:20:20.0:Retrieving file 20 of 120', t0 + 30_000)!;
    assert.equal(d2.bytesPerSecond, 2_320_000);
    assert.ok(d2.fraction! > d1.fraction! && d2.fraction! < 0.8);
    assert.ok(d2.etaSeconds! > 0, 'an estimate after 15 s');
    // A lower percentage (a new item) never moves the bar back; unknown lines change nothing.
    assert.equal(apt.feed('install dlstatus:21:5.0:x', t0 + 31_000)!.fraction, d2.fraction);
    assert.equal(apt.feed('install something else', t0 + 31_000), undefined);
    assert.equal(apt.feed('garbage', t0 + 31_000), undefined);
    const end = apt.feed('install pmstatus:clangd:100:Installed clangd', t0 + 600_000)!;
    assert.equal(end.fraction, 1);
    assert.equal(end.etaSeconds, 0);
});

test('time left: none until enough has run, then elapsed over the share done, smoothed', () => {
    const eta = new EtaEstimator(0);
    assert.equal(eta.update(0.5, 10_000), undefined, 'not before 15 s');
    assert.equal(eta.update(0.01, 60_000), undefined, 'not before 2%');
    assert.equal(eta.update(0.5, 60_000), 60);
    assert.equal(eta.update(0.75, 90_000), 54, 'moves towards 30 s, smoothed');
    assert.equal(eta.update(1, 95_000), 0);
});

test('rate: bytes per second over the last seconds, reset when the count restarts', () => {
    const r = new RateMeter();
    r.add(0, 0);
    r.add(1000, 1000);
    assert.equal(r.rate(), undefined, 'needs 2 s');
    r.add(4000, 4000);
    assert.equal(r.rate(), 1000);
    r.add(5000, 10);
    assert.equal(r.rate(), undefined);
});

test('SDK download: pebble-tool\'s two bars become one measured transfer, then it ends', () => {
    const sdk = new SdkDownloadProgress();
    assert.equal(sdk.feed(' 10%[==   ] 1.0 MB/s 1', 0), undefined, 'no sizes, no bar');
    sdk.setSizes(50_000_000, 190_000_000);
    assert.equal(sdk.feed('Installing SDK 4.45 (channel default / track production)...', 0), undefined);
    assert.equal(sdk.feed('Downloading...', 0), undefined);
    const a = sdk.feed(' 50%[=====     ] 2.1 MB/s 12', 1000);
    assert.deepEqual(a && 'bytes' in a ? [a.bytes, a.total, a.message] : a, [25_000_000, 240_000_000, 'Downloading the SDK']);
    assert.equal(sdk.feed('Downloading toolchain...', 2000), undefined);
    const b = sdk.feed(' 10%[=         ] 2.0 MB/s 9', 3000);
    assert.deepEqual(b && 'bytes' in b ? [b.bytes, b.message] : b, [69_000_000, 'Downloading the SDK\'s compiler and emulator']);
    assert.deepEqual(sdk.feed('Installing dependencies...', 9000), { ended: true });
    assert.equal(sdk.feed(' 30% of something else', 9500), undefined);
});

test('validation: the quick checks count as one unit and each slow check as one, never 100% before the end', () => {
    const rows = new RowProgress(['sample-build', 'emulator-boot', 'cleanup'], 0);
    assert.equal(rows.feed('wsl', 'pending', 1000).fraction, 0);
    assert.equal(rows.feed('wsl', 'passed', 16_000).fraction, 0.25);
    assert.equal(rows.feed('sdk', 'passed', 16_000).fraction, 0.25);
    const build = rows.feed('sample-build', 'passed', 24_000);
    assert.equal(build.fraction, 0.5);
    assert.ok(build.etaSeconds !== undefined && build.etaSeconds < 60, 'a measured 40 s step does not promise minutes');
    rows.feed('emulator-boot', 'passed', 32_000);
    assert.equal(rows.feed('cleanup', 'passed', 40_000).fraction, 0.99);
});

test('a journal whose distribution name setup would not accept counts as corrupt', async () => {
    const J = await import('./runtime-setup-journal.js');
    const root = 'C:\\Users\\test\\.pebble-workbench\\runtime', tx = '01234567-89ab-cdef-0123-456789abcdef';
    const journal = (distroName: string) => JSON.stringify({
        schemaVersion: J.JOURNAL_SCHEMA, transactionId: tx, mode: 'fresh', state: 'failed', root, tempDir: J.tempDirFor(root, tx),
        runtime: { distroName, installPath: J.installPathFor(root, distroName, tx), installId: tx, preExisting: false },
        completedStages: [], actions: [], committed: false,
    });
    assert.equal(J.parseJournal(journal('Pebble-Dev'), root).kind, 'ok');
    for (const name of ['--shutdown', 'two words', 'a"b']) {
        const read = J.parseJournal(journal(name), root);
        assert.equal(read.kind, 'corrupt', name);
    }
});
