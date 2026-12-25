// Type-only imports: this file also runs in the browser, where the node-based modules cannot be loaded.
import type { ArchiveInspection } from './runtime-archive.js';
import type { CleanupReport, RecoveryAction, SetupEvent, SetupFailure, SetupFallback, SetupMode, SetupSnapshot, SetupState, StageState, StageView } from './runtime-setup.js';

/**
 * The Runtime Setup wizard's view state, as pure functions of what the backend reports. The renderer shows
 * these and calls allowlisted operations; it never produces progress and never decides Ready: the stage list,
 * the transfer figures and the final state all come from the backend's snapshot and events.
 */

const TERMINAL: readonly SetupState[] = ['ready', 'failed', 'cancelled', 'cleanup-incomplete', 'interrupted', 'idle'];
const MAX_LOG_LINES = 400;

/** No transaction in flight: nothing is being created or removed. */
export const isSettled = (state: SetupState): boolean => TERMINAL.includes(state);

/**
 * Folds one backend event into the snapshot. Events of another transaction (an old setup, another window's) and
 * events that are not newer than the snapshot are ignored, so a late or repeated delivery cannot rewind the view.
 * Returns the same object when the event changed nothing.
 */
export function applyEvent(snapshot: SetupSnapshot, event: SetupEvent): SetupSnapshot {
    if (!snapshot.transactionId || event.transactionId !== snapshot.transactionId || event.seq <= snapshot.seq) { return snapshot; }
    const next: SetupSnapshot = { ...snapshot, seq: event.seq };
    switch (event.kind) {
        case 'state':
            next.state = event.state;
            if (event.failure) { next.failure = event.failure; } else if (event.state === 'ready') { next.failure = undefined; }
            if (event.cleanup) { next.cleanup = event.cleanup; }
            break;
        case 'stage':
            next.stages = snapshot.stages.some(s => s.id === event.stage.id)
                ? snapshot.stages.map(s => s.id === event.stage.id ? event.stage : s) : [...snapshot.stages, event.stage];
            break;
        case 'log':
            next.log = [...snapshot.log, event.line].slice(-MAX_LOG_LINES);
            break;
    }
    return next;
}

/** Events that arrived before the start call returned its transaction id, replayed on the snapshot that call produced. */
export function replay(snapshot: SetupSnapshot, buffered: readonly SetupEvent[]): SetupSnapshot {
    return [...buffered].sort((a, b) => a.seq - b.seq).reduce(applyEvent, snapshot);
}

// ---- Formatting ----

export function formatBytes(n: number): string {
    if (!Number.isFinite(n) || n < 0) { return ''; }
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let v = n, i = 0;
    while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
    return `${i === 0 || v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

export function formatDuration(seconds: number): string {
    const s = Math.max(0, Math.round(seconds));
    if (s < 60) { return `${s} s`; }
    const m = Math.round(s / 60);
    return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** Elapsed time with seconds: "45 s", "2 min 5 s", "1 h 3 min". */
export function formatElapsed(seconds: number): string {
    const s = Math.max(0, Math.floor(seconds));
    if (s < 60) { return `${s} s`; }
    const m = Math.floor(s / 60);
    return m < 60 ? `${m} min ${s % 60} s` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

export interface StageProgress {
    /** 0..1 for a measured transfer or a step that reports its progress; undefined means indeterminate. */
    fraction?: number;
    /** What it is doing, in the step's own words and figures; empty when it reports nothing. */
    text: string;
    /** The time left in this step ("about 3 min left"); only from a measured rate or the backend's own estimate. */
    eta?: string;
    /** Without an estimate: that there is none yet, or none for this step, and the elapsed time. Never set together with `eta`. */
    noEta?: string;
    /** No estimate: the running command's latest output line, so the step never looks stuck. */
    detail?: string;
}

const rateText = (stage: StageView) => stage.bytesPerSecond && stage.bytesPerSecond > 0 ? `${formatBytes(stage.bytesPerSecond)}/s` : undefined;

/**
 * A measured transfer shows bytes, the rate and the time left once a rate is known. A step that reports its own
 * progress (apt, the validator) shows its share done and the backend's estimate. Anything else says that it has no
 * estimate, how long it has been running and the latest output line. `now` is for the elapsed time.
 */
export function progressOf(stage: StageView, now = Date.now()): StageProgress | undefined {
    if (stage.state !== 'running') { return undefined; }
    const started = stage.startedAt ? Date.parse(stage.startedAt) : NaN;
    const elapsed = Number.isFinite(started) ? `${formatElapsed((now - started) / 1000)} elapsed` : undefined;
    const estimating = ['Estimating the time left', elapsed].filter(Boolean).join(' · ');
    const rate = rateText(stage);
    if (stage.bytes !== undefined && stage.total !== undefined && stage.total > 0) {
        const fraction = Math.min(1, stage.bytes / stage.total);
        const left = stage.total - stage.bytes;
        const text = [stage.message, `${formatBytes(stage.bytes)} of ${formatBytes(stage.total)}`, rate].filter(Boolean).join(' · ');
        if (left <= 0) { return { fraction, text }; }
        return rate ? { fraction, text, eta: `about ${formatDuration(left / stage.bytesPerSecond!)} left` } : { fraction, text, noEta: estimating };
    }
    if (stage.fraction !== undefined) {
        const fraction = Math.min(1, Math.max(0, stage.fraction));
        const text = [stage.message, rate].filter(Boolean).join(' · ');
        return stage.etaSeconds !== undefined ? { fraction, text, eta: `about ${formatDuration(stage.etaSeconds)} left` } : { fraction, text, noEta: estimating };
    }
    const noEta = ['No time estimate for this step', elapsed].filter(Boolean).join(' · ');
    if (stage.bytes !== undefined) { return { text: `${formatBytes(stage.bytes)} so far`, noEta, detail: stage.lastLine }; }
    return { text: stage.message ?? '', noEta, detail: stage.lastLine };
}

// ---- Screens ----

export type Phase = 'idle' | 'running' | 'cancelling' | 'cleanup' | 'ready' | 'failed' | 'cancelled' | 'cleanup-incomplete' | 'interrupted';

const PHASE: Partial<Record<SetupState, Phase>> = {
    idle: 'idle', cancelling: 'cancelling', 'rolling-back': 'cleanup', ready: 'ready', failed: 'failed', cancelled: 'cancelled', 'cleanup-incomplete': 'cleanup-incomplete', interrupted: 'interrupted',
};

export type RowState = 'ok' | 'warn' | 'fail' | 'pending' | 'running' | 'skipped';

export interface StageRow {
    id: string;
    label: string;
    state: RowState;
    /** Plain words for the state, for screen readers (the icon is not the only signal). */
    stateText: string;
    message?: string;
    /** What to expect from a step that can take minutes; shown before it starts and while it runs. */
    note?: string;
    progress?: StageProgress;
    /**
     * The step's own bar, 0..1: full when done, empty while waiting or when skipped, the reported share while running,
     * and the share it had reached when it failed or was cancelled. Undefined: it runs without a measured share.
     */
    bar?: number;
    /** The words at the end of the row: "Done", "Waiting", "43%", "Working", "Failed". */
    status: string;
}

/** Where the setup is, counted in steps. The steps differ too much in length for a percentage of the whole. */
export interface OverallProgress { step: number; total: number; label: string }

export interface ValidationRow { id: string; label: string; state: RowState; stateText: string; detail: string; optional: boolean }

const STAGE_ROW: Record<StageState, [RowState, string]> = {
    pending: ['pending', 'waiting'], running: ['running', 'in progress'], succeeded: ['ok', 'done'], failed: ['fail', 'failed'], skipped: ['skipped', 'skipped'], cancelled: ['skipped', 'cancelled'],
};

export interface SetupView {
    phase: Phase;
    mode: SetupMode;
    title: string;
    summary: string;
    stages: StageRow[];
    /** The one running stage, if any. */
    current?: StageRow;
    /** "Step 4 of 10"; undefined while no steps are known (a cleanup of an interrupted setup). */
    overall?: OverallProgress;
    canCancel: boolean;
    /** Closing the window now means Cancel (with the confirmation) and may not simply dismiss it. */
    closeMeansCancel: boolean;
    /** Closing is not possible: a cancel or a cleanup is under way. */
    closeBlocked: boolean;
    validation: ValidationRow[];
    warnings: number;
    failure?: SetupFailure;
    failedCheck?: ValidationRow;
    cleanup?: CleanupReport;
    retry: boolean;
    fallbacks: SetupFallback[];
    recovery: RecoveryAction[];
    busyElsewhere: boolean;
}

const MODE_NAME: Record<SetupMode, string> = { fresh: 'New environment', import: 'Import an archive', existing: 'Existing distribution', native: 'This computer' };

/** The validation checks in the order the backend sent them. An optional check that did not pass is a warning, never a failure. */
export function validationRows(snapshot: SetupSnapshot): ValidationRow[] {
    return (snapshot.validation ?? []).map(v => {
        const optional = !v.required;
        let state: RowState, stateText: string;
        if (v.status === 'passed') { state = 'ok'; stateText = 'passed'; }
        else if (v.status === 'pending' || v.status === 'not-tested' || v.status === 'cancelled') { state = 'pending'; stateText = 'not checked'; }
        else if (optional) { state = 'warn'; stateText = 'warning'; }
        else { state = 'fail'; stateText = 'failed'; }
        return { id: v.id, label: v.label ?? v.id, state, stateText, detail: v.detail, optional };
    });
}

/** The share of a step that its own figures give; undefined when it reports none. */
function shareOf(stage: StageView): number | undefined {
    const share = stage.bytes !== undefined && stage.total ? stage.bytes / stage.total : stage.fraction;
    return share === undefined ? undefined : Math.min(1, Math.max(0, share));
}

function stageRow(s: StageView, warned: boolean, now: number): StageRow {
    const [state, stateText]: [RowState, string] = warned ? ['warn', 'done, with a warning'] : STAGE_ROW[s.state];
    const running = s.state === 'running';
    const share = shareOf(s);
    const bar = s.state === 'succeeded' ? 1 : running ? share : s.state === 'failed' || s.state === 'cancelled' ? share ?? 0 : 0;
    const status = !running ? stateText[0].toUpperCase() + stateText.slice(1) : share === undefined ? 'Working' : `${Math.floor(share * 100)}%`;
    return { id: s.id, label: s.label, state, stateText, message: s.message, note: s.state === 'pending' || running ? s.note : undefined, progress: progressOf(s, now), bar, status };
}

/** The step the setup is at: the running one, else the one it stopped in, else the next one that waits, else the last. */
export function overallOf(stages: readonly StageView[]): OverallProgress | undefined {
    if (!stages.length) { return undefined; }
    const first = (...states: StageState[]) => stages.findIndex(s => states.includes(s.state));
    const index = [first('running'), first('failed', 'cancelled'), first('pending'), stages.length - 1].find(i => i >= 0)!;
    return { step: index + 1, total: stages.length, label: stages[index].label };
}

export function viewOf(snapshot: SetupSnapshot, now = Date.now()): SetupView {
    const phase: Phase = PHASE[snapshot.state] ?? 'running';
    const validation = validationRows(snapshot);
    const warnings = validation.filter(v => v.state === 'warn').length;
    const stages = snapshot.stages.map(s => stageRow(s, s.id === 'validate' && s.state === 'succeeded' && warnings > 0, now));
    const failure = snapshot.failure;
    const modeName = MODE_NAME[snapshot.mode];
    const summaries: Record<Phase, string> = {
        idle: '',
        running: `${modeName}: ${stages.find(s => s.state === 'running')?.label ?? 'starting'}`,
        cancelling: 'Cancelling. Waiting for the current step to stop.',
        cleanup: 'Removing what this setup created.',
        ready: warnings ? 'The environment passed the required checks, with warnings.' : 'The environment passed every check and is now in use.',
        failed: failure?.message ?? 'Setup did not finish.',
        cancelled: 'Setup was cancelled.',
        'cleanup-incomplete': 'Setup was cancelled, but not everything it created could be removed.',
        interrupted: 'A setup did not finish.',
    };
    const running = phase === 'running';
    return {
        phase, mode: snapshot.mode, title: titleOf(phase, snapshot.mode), summary: summaries[phase], stages,
        current: stages.find(s => s.state === 'running'),
        overall: overallOf(snapshot.stages),
        canCancel: running,
        closeMeansCancel: running,
        closeBlocked: phase === 'cancelling' || phase === 'cleanup',
        validation, warnings,
        failure,
        failedCheck: validation.find(v => v.state === 'fail'),
        cleanup: snapshot.cleanup,
        retry: phase === 'failed' && failure?.retryable === true,
        // A mode never offers itself; the backend decided which others apply.
        fallbacks: phase === 'failed' ? failure?.fallbacks ?? [] : [],
        recovery: phase === 'interrupted' ? snapshot.interrupted?.offers ?? [] : [],
        busyElsewhere: snapshot.busyElsewhere === true,
    };
}

function titleOf(phase: Phase, mode: SetupMode): string {
    switch (phase) {
        case 'running': return mode === 'fresh' || mode === 'native' ? 'Setting up your environment' : mode === 'import' ? 'Importing the archive' : 'Checking the distribution';
        case 'cancelling': return 'Cancelling setup';
        case 'cleanup': return 'Cleaning up';
        case 'ready': return 'Environment ready';
        case 'failed': return 'Setup did not finish';
        case 'cancelled': return 'Setup cancelled';
        case 'cleanup-incomplete': return 'Cleanup is not complete';
        case 'interrupted': return 'An earlier setup did not finish';
        default: return 'Pebble Workbench Setup';
    }
}

export const FALLBACK_LABEL: Record<SetupFallback, { title: string; text: string }> = {
    fresh: { title: 'Create a new environment', text: 'Download Ubuntu Base and install the Pebble tools.' },
    'local-archive': { title: 'Import a local archive', text: 'Use a .tar, .tar.gz or .tar.xz you already have.' },
    'existing-distro': { title: 'Use an existing WSL distribution', text: 'Check one of your own distributions, read only.' },
};

export const RECOVERY_LABEL: Record<RecoveryAction, string> = { 'clean-up': 'Clean up', 'clean-up-and-restart': 'Clean up and start again', finish: 'Finish' };

// ---- Wizard rules ----

/** Import is possible only for an archive that was inspected without a problem, with the trust box ticked, and the digest the user saw. */
export function canImport(inspection: ArchiveInspection | undefined, trusted: boolean): boolean {
    return !!inspection && inspection.ok && !!inspection.sha256 && /^[0-9a-f]{64}$/i.test(inspection.sha256) && trusted;
}

/** The text of "Copy diagnostics": state, failure, stages, checks and the (already redacted) log. No archive path, no storage path. */
export function diagnosticsText(snapshot: SetupSnapshot, app: { version?: string } = {}): string {
    const out: string[] = [`Pebble Workbench setup diagnostics${app.version ? ` (${app.version})` : ''}`];
    out.push(`mode: ${snapshot.mode}`, `state: ${snapshot.state}`, `distribution: ${snapshot.distroName}`, `transaction: ${snapshot.transactionId ?? 'none'}`);
    if (snapshot.archive) { out.push(`archive: ${snapshot.archive.name}, ${snapshot.archive.bytes ?? '?'} bytes, sha256 ${snapshot.archive.sha256}, local and unverified`); }
    if (snapshot.failure) {
        const f = snapshot.failure;
        out.push(`failure: ${f.code}${f.stage ? ` at ${f.stage}` : ''}: ${f.message}`, ...(f.detail ?? []).map(d => `  ${d}`));
    }
    if (snapshot.installed) { out.push(`installed: pebble-tool ${snapshot.installed.pebbleTool ?? 'unknown'}, SDK ${snapshot.installed.sdk ?? 'unknown'}`); }
    out.push('stages:', ...snapshot.stages.map(s => `  ${s.state.padEnd(9)} ${s.label}${s.message ? ` - ${s.message}` : ''}`));
    if (snapshot.validation?.length) { out.push('checks:', ...snapshot.validation.map(v => `  ${v.status.padEnd(9)} ${v.id}${v.required ? '' : ' (optional)'}: ${v.detail}`)); }
    if (snapshot.cleanup) { out.push(`cleanup: ${snapshot.cleanup.ok ? 'complete' : 'incomplete'}`, ...snapshot.cleanup.removed.map(r => `  removed: ${r}`), ...snapshot.cleanup.remaining.map(r => `  remaining: ${r}`)); }
    out.push('log:', ...snapshot.log.slice(-200).map(l => `  ${l}`));
    return out.join('\n');
}
