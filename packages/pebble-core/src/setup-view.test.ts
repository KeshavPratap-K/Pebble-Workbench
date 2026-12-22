import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { ArchiveInspection } from './runtime-archive.js';
import { SetupEvent, SetupFailure, SetupSnapshot, StageView } from './runtime-setup.js';
import { FRESH_STAGES, IMPORT_STAGES } from './runtime-setup.js';
import { applyEvent, canImport, diagnosticsText, formatBytes, formatDuration, formatElapsed, overallOf, progressOf, replay, validationRows, viewOf } from './setup-view.js';

// The wizard's view state: pure functions of the backend's snapshot and events (no UI, no WSL).

const TX = '11111111-2222-4333-8444-555555555555';
const OLD = '99999999-2222-4333-8444-555555555555';

function snap(over: Partial<SetupSnapshot> = {}): SetupSnapshot {
    return {
        transactionId: TX, mode: 'fresh', state: 'discovering', distroName: 'Pebble-Dev', seq: 0, log: [],
        stages: FRESH_STAGES.map(s => ({ ...s, state: 'pending' as const })), ...over,
    };
}
const ev = (seq: number, body: Record<string, unknown>, transactionId = TX) => ({ transactionId, seq, at: '2026-12-09T00:00:00Z', ...body }) as SetupEvent;
const stage = (id: string, state: StageView['state'], extra: Partial<StageView> = {}): StageView => ({ id: id as StageView['id'], label: id, state, ...extra });
const failure = (over: Partial<SetupFailure> = {}): SetupFailure => ({ code: 'network', message: 'The download failed.', retryable: true, cleanupNeeded: false, fallbacks: ['local-archive', 'existing-distro'], ...over });

test('events of another transaction are stale and change nothing', () => {
    const s = snap();
    assert.equal(applyEvent(s, ev(1, { kind: 'state', state: 'ready' }, OLD)), s);
    assert.equal(applyEvent(snap({ transactionId: undefined }), ev(1, { kind: 'log', line: 'x' })).log.length, 0);
});

test('repeated, reordered and late events cannot rewind the view', () => {
    let s = snap();
    s = applyEvent(s, ev(2, { kind: 'stage', stage: stage('preflight', 'succeeded') }));
    const again = applyEvent(s, ev(2, { kind: 'stage', stage: stage('preflight', 'running') }));
    const older = applyEvent(s, ev(1, { kind: 'log', line: 'old' }));
    assert.equal(again, s);
    assert.equal(older, s);
    assert.equal(s.stages[0].state, 'succeeded');
    assert.equal(s.seq, 2);
});

test('state, stage and log events fold in; the log keeps its tail only', () => {
    let s = snap();
    s = applyEvent(s, ev(1, { kind: 'state', state: 'acquiring' }));
    s = applyEvent(s, ev(2, { kind: 'stage', stage: stage('download', 'running', { bytes: 5, total: 10 }) }));
    for (let i = 0; i < 500; i++) { s = applyEvent(s, ev(3 + i, { kind: 'log', line: `line ${i}` })); }
    assert.equal(s.state, 'acquiring');
    assert.equal(s.stages.find(x => x.id === 'download')!.bytes, 5);
    assert.equal(s.log.length, 400);
    assert.equal(s.log.at(-1), 'line 499');
});

test('a failed state carries its failure; a later ready clears it; the renderer never produces ready', () => {
    let s = applyEvent(snap(), ev(1, { kind: 'state', state: 'failed', failure: failure() }));
    assert.equal(s.failure?.code, 'network');
    assert.equal(viewOf(s).phase, 'failed');
    s = applyEvent(s, ev(2, { kind: 'state', state: 'ready' }));
    assert.equal(s.failure, undefined);
    // viewOf only reads the state: with the stages all done but no ready event it is still running.
    const done = snap({ stages: FRESH_STAGES.map(x => ({ ...x, state: 'succeeded' as const })), state: 'committing' });
    assert.equal(viewOf(done).phase, 'running');
    assert.equal(viewOf(done).canCancel, true);
});

test('events that arrived before the start call returned are replayed on its snapshot, in order', () => {
    const base = snap({ seq: 1 });
    const out = replay(base, [ev(4, { kind: 'log', line: 'c' }), ev(2, { kind: 'log', line: 'a' }), ev(1, { kind: 'log', line: 'dup' }), ev(3, { kind: 'log', line: 'b' }), ev(9, { kind: 'log', line: 'x' }, OLD)]);
    assert.deepEqual(out.log, ['a', 'b', 'c']);
    assert.equal(out.seq, 4);
});

test('progress: bytes, rate and time left when measured; the share and estimate a step reports; otherwise elapsed time and the latest line', () => {
    const at = '2026-12-10T10:00:00.000Z';
    const now = Date.parse(at) + 125_000;
    assert.deepEqual(progressOf(stage('download', 'running', { bytes: 30_000_000, total: 120_000_000, bytesPerSecond: 3_000_000 }), now),
        { fraction: 0.25, text: '30.0 MB of 120 MB · 3.0 MB/s', eta: 'about 30 s left' });
    // A total but no rate yet: bytes, and the estimate is still coming.
    assert.deepEqual(progressOf(stage('download', 'running', { bytes: 1000, total: 4000, startedAt: at }), now),
        { fraction: 0.25, text: '1.0 KB of 4.0 KB', noEta: 'Estimating the time left · 2 min 5 s elapsed' });
    // Bytes without a total: a counter, no fraction.
    assert.equal(progressOf(stage('archive', 'running', { bytes: 2_000_000 }), now)!.fraction, undefined);
    // A step that reports its share (apt): a real bar, its message and rate, and the backend's estimate.
    assert.deepEqual(progressOf(stage('system-packages', 'running', { fraction: 0.4321, etaSeconds: 540, bytesPerSecond: 1_200_000, message: 'Downloading packages: 80 MB of 232 MB', startedAt: at }), now),
        { fraction: 0.4321, text: 'Downloading packages: 80 MB of 232 MB · 1.2 MB/s', eta: 'about 9 min left' });
    assert.equal(progressOf(stage('system-packages', 'running', { fraction: 0.01, startedAt: at }), now)!.noEta, 'Estimating the time left · 2 min 5 s elapsed');
    // Nothing measurable: it says so, with the elapsed time and the latest output line, so it never looks stuck.
    assert.deepEqual(progressOf(stage('pebble-tools', 'running', { message: 'pebble-tool (latest)', lastLine: 'Resolved 55 packages in 1.2s', startedAt: at }), now),
        { text: 'pebble-tool (latest)', noEta: 'No time estimate for this step · 2 min 5 s elapsed', detail: 'Resolved 55 packages in 1.2s' });
    assert.equal(progressOf(stage('system-packages', 'running'), now)!.fraction, undefined);
    // Only the running stage has progress; a finished one never does, and the fraction never passes 1.
    assert.equal(progressOf(stage('download', 'succeeded', { bytes: 5, total: 5 }), now), undefined);
    assert.equal(progressOf(stage('download', 'running', { bytes: 9, total: 5 }), now)!.fraction, 1);
    assert.equal(progressOf(stage('download', 'running', { bytes: 5, total: 5, bytesPerSecond: 9 }), now)!.eta, undefined);
});

test('each step has its own state, bar and words; a running step without figures has no share and no percentage', () => {
    const row = (state: StageView['state'], extra: Partial<StageView> = {}, over: Partial<SetupSnapshot> = {}) => {
        const { state: shown, bar, status } = viewOf(snap({ state: 'provisioning', stages: [stage('validate', state, extra)], ...over })).stages[0];
        return [shown, bar, status];
    };
    assert.deepEqual(row('pending'), ['pending', 0, 'Waiting']);
    assert.deepEqual(row('running'), ['running', undefined, 'Working']);
    assert.deepEqual(row('running', { bytes: 2_000_000 }), ['running', undefined, 'Working'], 'bytes without a total are no share');
    assert.deepEqual(row('running', { bytes: 38, total: 61 }), ['running', 38 / 61, '62%']);
    assert.deepEqual(row('running', { fraction: 0.999 }), ['running', 0.999, '99%'], 'rounded down: never 100% before it is done');
    assert.deepEqual(row('succeeded', { fraction: 0.8 }), ['ok', 1, 'Done']);
    assert.deepEqual(row('failed', { bytes: 1, total: 4 }), ['fail', 0.25, 'Failed']);
    assert.deepEqual(row('failed'), ['fail', 0, 'Failed']);
    assert.deepEqual(row('cancelled', { fraction: 0.5 }), ['skipped', 0.5, 'Cancelled']);
    assert.deepEqual(row('skipped'), ['skipped', 0, 'Skipped']);
    const validation = [{ id: 'plugin-roundtrip', label: 'Plugin', required: false, status: 'broken', detail: 'no answer' }] as SetupSnapshot['validation'];
    assert.deepEqual(row('succeeded', {}, { validation }), ['warn', 1, 'Done, with a warning']);
    assert.deepEqual(row('running', {}, { validation }), ['running', undefined, 'Working']);
});

test('the overall value counts steps: the running one, else where it stopped, else the next; none without steps', () => {
    const at = (...states: StageView['state'][]) => overallOf(states.map((s, i) => stage(`s${i + 1}`, s)));
    assert.equal(at(), undefined);
    assert.deepEqual(at('pending', 'pending'), { step: 1, total: 2, label: 's1' });
    assert.deepEqual(at('succeeded', 'running', 'pending'), { step: 2, total: 3, label: 's2' });
    assert.equal(at('succeeded', 'skipped', 'pending', 'pending')!.step, 3, 'between two steps: the next one');
    assert.equal(at('succeeded', 'failed', 'pending')!.step, 2);
    assert.equal(at('succeeded', 'cancelled', 'pending')!.step, 2);
    assert.equal(at('succeeded', 'succeeded')!.step, 2, 'never past the last step');
});

test('notes up front: the long steps say what to expect while pending or running, not once done', () => {
    const v = viewOf(snap({ state: 'provisioning', stages: FRESH_STAGES.map(s => ({ ...s, state: s.id === 'system-packages' ? 'running' as const : s.id === 'download' ? 'succeeded' as const : 'pending' as const })) }));
    const note = (id: string) => v.stages.find(s => s.id === id)!.note;
    assert.match(note('system-packages')!, /10–20 minutes on a slow connection/);
    assert.match(note('pebble-tools')!, /minutes/);
    assert.match(note('validate')!, /about a minute/);
    assert.equal(note('download'), undefined);
    const done = viewOf(snap({ stages: FRESH_STAGES.map(s => ({ ...s, state: 'succeeded' as const })) }));
    assert.ok(done.stages.every(s => s.note === undefined));
    assert.equal(formatElapsed(5.9), '5 s');
    assert.equal(formatElapsed(125), '2 min 5 s');
    assert.equal(formatElapsed(3 * 3600 + 120), '3 h 2 min');
});

test('formatting of sizes and durations', () => {
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(620_300_000), '620 MB');
    assert.equal(formatBytes(3_535_798_272), '3.5 GB');
    assert.equal(formatBytes(-1), '');
    assert.equal(formatDuration(5), '5 s');
    assert.equal(formatDuration(90), '2 min');
    assert.equal(formatDuration(3 * 3600 + 120), '3 h 2 min');
});

test('the stage list follows the mode the backend chose', () => {
    const imp = viewOf(snap({ mode: 'import', stages: IMPORT_STAGES.map(s => ({ ...s, state: 'pending' as const })) }));
    assert.deepEqual(imp.stages.map(s => s.id), IMPORT_STAGES.map(s => s.id));
    assert.equal(imp.stages.some(s => s.id === 'download'), false);
    assert.equal(viewOf(snap()).stages.length, FRESH_STAGES.length);
});

test('running: Cancel is possible and closing the window means Cancel; during cancel and cleanup nothing can be dismissed', () => {
    const running = viewOf(snap({ state: 'provisioning', stages: [stage('preflight', 'succeeded'), stage('system-packages', 'running')] }));
    assert.equal(running.phase, 'running');
    assert.ok(running.canCancel && running.closeMeansCancel && !running.closeBlocked);
    assert.equal(running.current?.id, 'system-packages');
    assert.deepEqual(running.overall, { step: 2, total: 2, label: 'system-packages' });
    for (const state of ['cancelling', 'rolling-back'] as const) {
        const v = viewOf(snap({ state }));
        assert.ok(!v.canCancel && !v.closeMeansCancel && v.closeBlocked, state);
    }
    for (const state of ['ready', 'failed', 'cancelled', 'cleanup-incomplete', 'interrupted'] as const) {
        const v = viewOf(snap({ state }));
        assert.ok(!v.canCancel && !v.closeBlocked, state);
    }
});

test('cleanup: leftovers are reported as remaining, never as removed', () => {
    const v = viewOf(snap({ state: 'cleanup-incomplete', cleanup: { ok: false, removed: ['the registration'], remaining: ['C:\\runtime\\install: it is in use'], notes: [] } }));
    assert.equal(v.phase, 'cleanup-incomplete');
    assert.deepEqual(v.cleanup?.remaining, ['C:\\runtime\\install: it is in use']);
    assert.match(v.summary, /not everything/);
    assert.match(diagnosticsText(snap({ state: 'cleanup-incomplete', cleanup: v.cleanup })), /remaining: C:\\runtime\\install/);
});

test('interrupted setup offers what the backend offers: clean up, clean up and start again; never a resume', () => {
    const v = viewOf(snap({ state: 'interrupted', interrupted: { transactionId: TX, offers: ['clean-up', 'clean-up-and-restart'] } }));
    assert.deepEqual(v.recovery, ['clean-up', 'clean-up-and-restart']);
    assert.ok(!v.recovery.includes('resume' as never));
    // An import offers only Clean up.
    assert.deepEqual(viewOf(snap({ state: 'interrupted', mode: 'import', interrupted: { offers: ['clean-up'] } })).recovery, ['clean-up']);
    // A corrupt journal: clean up only, the reason is the summary source.
    assert.deepEqual(viewOf(snap({ state: 'interrupted', interrupted: { corrupt: 'bad json', offers: ['clean-up'] } })).recovery, ['clean-up']);
});

test('failure: retry only when retryable; fallbacks as the backend listed them, none for the mode itself', () => {
    const retry = viewOf(snap({ state: 'failed', failure: failure() }));
    assert.ok(retry.retry);
    assert.deepEqual(retry.fallbacks, ['local-archive', 'existing-distro']);
    const noRetry = viewOf(snap({ state: 'failed', mode: 'import', failure: failure({ code: 'archive-corrupt', retryable: false, fallbacks: ['fresh', 'existing-distro'] }) }));
    assert.ok(!noRetry.retry);
    assert.ok(!noRetry.fallbacks.includes('local-archive'));
    // Not failed: no fallbacks are shown.
    assert.deepEqual(viewOf(snap({ state: 'ready', failure: failure() })).fallbacks, []);
});

test('validation: the plugin check is a warning only; a required failure is a failure', () => {
    const rows = validationRows(snap({
        state: 'failed', validation: [
            { id: 'sample-build', status: 'passed', required: true, detail: 'a valid PBW' },
            { id: 'emulator-boot', status: 'broken', required: true, detail: 'did not boot' },
            { id: 'plugin-roundtrip', label: 'Plugin round trip (optional)', status: 'broken', required: false, detail: 'no answer' },
            { id: 'app-response', status: 'not-tested', required: true, detail: 'not run' },
        ]
    }));
    assert.deepEqual(rows.map(r => r.state), ['ok', 'fail', 'warn', 'pending']);
    assert.equal(rows[2].label, 'Plugin round trip (optional)');
    assert.equal(rows[2].stateText, 'warning');
    const failed = viewOf(snap({ state: 'failed', validation: [{ id: 'emulator-boot', status: 'broken', required: true, detail: 'did not boot' }] }));
    assert.equal(failed.failedCheck?.id, 'emulator-boot');
    // Ready with only the plugin warning: ready, with a warning, no failed check.
    const ready = viewOf(snap({ state: 'ready', validation: [{ id: 'plugin-roundtrip', status: 'broken', required: false, detail: 'x' }, { id: 'sample-build', status: 'passed', required: true, detail: 'ok' }] }));
    assert.equal(ready.phase, 'ready');
    assert.equal(ready.warnings, 1);
    assert.equal(ready.failedCheck, undefined);
    assert.match(ready.summary, /with warnings/);
});

test('every state has a phase with a title, and a busy-elsewhere snapshot is flagged', () => {
    for (const state of ['idle', 'discovering', 'prerequisites', 'acquiring', 'importing', 'provisioning', 'validating', 'committing', 'ready', 'failed', 'cancelling', 'rolling-back', 'cancelled', 'cleanup-incomplete', 'interrupted'] as const) {
        assert.ok(viewOf(snap({ state })).title.length > 0, state);
    }
    assert.ok(viewOf(snap({ state: 'idle', busyElsewhere: true })).busyElsewhere);
});

test('importing needs a clean inspection, the digest, and the trust box', () => {
    const sha = 'a'.repeat(64);
    const ok: ArchiveInspection = { ok: true, file: 'C:\\a.tar.xz', name: 'a.tar.xz', bytes: 10, sha256: sha, format: 'tar.xz', origin: 'local-unverified', notes: [] };
    assert.equal(canImport(ok, true), true);
    assert.equal(canImport(ok, false), false);
    assert.equal(canImport(undefined, true), false);
    assert.equal(canImport({ ...ok, ok: false, problem: { code: 'corrupt', message: 'x' } }, true), false);
    assert.equal(canImport({ ...ok, sha256: undefined }, true), false);
    assert.equal(canImport({ ...ok, sha256: 'xyz' }, true), false);
});

test('diagnostics: state, failure, stages, checks and the log; no archive path', () => {
    const text = diagnosticsText(snap({
        mode: 'import', state: 'failed', failure: failure({ code: 'archive-corrupt', stage: 'archive', message: 'The archive is damaged.', detail: ['xz: bad block'] }),
        archive: { file: 'C:\\Users\\Name\\secret\\a.tar.xz', name: 'a.tar.xz', bytes: 42, sha256: 'b'.repeat(64), origin: 'local-unverified', warnings: [] },
        stages: [stage('archive', 'failed', { message: 'bad block' })], log: ['line one', 'line two'],
        validation: [{ id: 'plugin-roundtrip', status: 'broken', required: false, detail: 'no answer' }],
    }), { version: '0.1.0' });
    assert.match(text, /mode: import/);
    assert.match(text, /failure: archive-corrupt at archive: The archive is damaged\./);
    assert.match(text, /xz: bad block/);
    assert.match(text, /plugin-roundtrip \(optional\)/);
    assert.match(text, /line two/);
    assert.match(text, /a\.tar\.xz, 42 bytes, sha256 b{64}/);
    assert.doesNotMatch(text, /secret|Sam/);
});
