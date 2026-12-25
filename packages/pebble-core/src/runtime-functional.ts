import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readPbw, findPbw } from './artifact.js';
import { CheckHost, CheckId, CheckOptions, CheckReport, CheckRequest, CheckRow, CheckStatus, FUNCTIONAL_IDS, checkHost, checkRuntime, makeReport, makeRow, rowsReady } from './runtime-check.js';
import { DEFAULT_PLATFORM, PebbleWorkflow, findEmulatorProcesses } from './pebble.js';
import { RuntimeTarget, currentRuntime, managedRuntime, runWithRuntime, runtimeTarget, startPebbleUserProcess } from './wsl.js';

/**
 * The functional part of the validator: a sample app builds, the emulator boots, the app responds, and
 * what the check started is gone afterwards. It runs in the runtime that is being validated (not necessarily
 * the selected one), in a temporary Windows project and with its own pebble-tool data folder, so the user's
 * emulators, their flash images and installed apps are never touched. It refuses to start an emulator while
 * any emulator process exists in the distribution, and stops only processes that its own workflow started.
 */

/** What one step reports. */
export interface StepOutcome {
    ok: boolean;
    detail: string;
    evidence?: string[];
    version?: string;
    /** Not run for a reason that is not a failure (for example the plugin fixture is not installed). */
    skipped?: boolean;
}

/** The part that talks to the runtime. The real one is `workflowSteps`; tests use a stand-in. */
export interface FunctionalSteps {
    /** Where it runs, for messages; by default a distribution. */
    where?: string;
    /** "pid name" of every emulator process of the user in the distribution. */
    emulatorsRunning(): Promise<string[]>;
    /** Makes an owned data folder for pebble-tool; `problem` says why that is not possible. */
    isolate(): Promise<{ problem?: string }>;
    build(): Promise<StepOutcome>;
    boot(): Promise<StepOutcome>;
    respond(): Promise<StepOutcome>;
    plugin(): Promise<StepOutcome>;
    /** Stops what runs now (a build, an emulator start). The running step then returns. */
    abort(): Promise<void>;
    /** Stops what the check started, deletes what it made, and lists emulator processes that are left. */
    finish(): Promise<{ leftovers: string[]; problem?: string }>;
}

export interface ValidateOptions extends CheckOptions {
    host?: CheckHost;
    /** False runs the static checks only; the functional rows then say not-tested and the runtime is not ready. */
    functional?: boolean;
    /** False skips the optional plugin round trip. */
    plugin?: boolean;
    steps?: FunctionalSteps;
    /** Called with every row of the functional part when it is known. */
    onRow?(row: CheckRow): void;
    /** Time limits per step, in ms. */
    limits?: Partial<Record<'build' | 'boot' | 'respond' | 'plugin', number>>;
}

const LIMITS = { build: 300_000, boot: 240_000, respond: 240_000, plugin: 300_000 };

/** Home folders and Windows user names out of text that may be shown or stored. */
export const redactEvidence = (text: string) => text.replace(/([A-Za-z]:\\Users\\)[^\\\s"']+/gi, '$1<user>').replace(/(\/mnt\/[a-z]\/Users\/)[^/\s"']+/gi, '$1<user>');
const evidenceLines = (lines: string[] | undefined) => lines?.slice(0, 8).map(l => redactEvidence(l).slice(0, 240));

/** Runs `step` with a time limit and the caller's signal: either one calls `abort`, then the step ends and says so. */
async function limited(step: () => Promise<StepOutcome>, ms: number, signal: AbortSignal | undefined, abort: () => Promise<void>): Promise<{ outcome?: StepOutcome; timedOut: boolean; cancelled: boolean }> {
    let timedOut = false, cancelled = false;
    const stop = () => { void abort().catch(() => undefined); };
    const timer = setTimeout(() => { timedOut = true; stop(); }, ms);
    const onAbort = () => { cancelled = true; stop(); };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) { onAbort(); }
    try {
        return { outcome: await step().catch((e: Error) => ({ ok: false, detail: `failed: ${e.message}` })), timedOut, cancelled };
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
    }
}

/** The functional rows. The steps run in order; a failure makes the ones that need it not-tested, never passed. */
export async function runFunctionalChecks(steps: FunctionalSteps, options: ValidateOptions = {}): Promise<Map<CheckId, CheckRow>> {
    const rows = new Map<CheckId, CheckRow>();
    const limits = { ...LIMITS, ...options.limits };
    let lap = Date.now();
    const put = (id: CheckId, status: CheckStatus, detail: string, extra: { evidence?: string[]; version?: string } = {}) => {
        const now = Date.now();
        const row = makeRow(id, status, detail, undefined, undefined, { elapsedMs: now - lap, ...extra, evidence: evidenceLines(extra.evidence) });
        lap = now;
        rows.set(id, row);
        options.onRow?.(row);
    };
    const skip = (ids: CheckId[], reason: string) => { for (const id of ids) { put(id, 'not-tested', reason); } };
    const { signal } = options;

    let started = false;
    try {
        if (signal?.aborted) { for (const id of FUNCTIONAL_IDS) { put(id, 'cancelled', 'cancelled'); } return rows; }
        const emulators = await steps.emulatorsRunning();
        const isolation = emulators.length > 0 ? undefined : await steps.isolate();
        const refusal = emulators.length > 0 ? `an emulator is already running ${steps.where ?? 'in this distribution'} (${emulators.join(', ')}); validation never touches it. Stop it, then validate again.`
            : isolation?.problem ? `the emulator cannot be isolated: ${isolation.problem}` : undefined;
        started = true;

        // One step: its row, and whether it passed.
        const stage = async (id: CheckId, limit: keyof typeof LIMITS, run: () => Promise<StepOutcome>): Promise<boolean> => {
            const { outcome, timedOut, cancelled } = await limited(run, limits[limit], signal, () => steps.abort());
            if (cancelled) { put(id, 'cancelled', 'cancelled'); return false; }
            if (timedOut) { put(id, 'broken', `did not finish within ${Math.round(limits[limit] / 1000)} s`, { evidence: outcome?.evidence }); return false; }
            if (outcome?.skipped) { put(id, 'not-tested', outcome.detail, { evidence: outcome.evidence }); return false; }
            put(id, outcome?.ok ? 'passed' : 'broken', outcome?.detail ?? 'no result', { evidence: outcome?.evidence, version: outcome?.version });
            return !!outcome?.ok;
        };

        const built = await stage('sample-build', 'build', () => steps.build());
        let booted = false, responded = false;
        if (!built) { skip(['emulator-boot', 'app-response'], 'needs the sample build'); } else if (refusal) { skip(['emulator-boot', 'app-response'], refusal); } else {
            booted = await stage('emulator-boot', 'boot', () => steps.boot());
            if (!booted) { skip(['app-response'], 'needs the emulator'); } else { responded = await stage('app-response', 'respond', () => steps.respond()); }
        }
        if (responded && options.plugin !== false) { await stage('plugin-roundtrip', 'plugin', () => steps.plugin()); } else {
            skip(['plugin-roundtrip'], options.plugin === false ? 'skipped by request' : 'needs the app on the emulator');
        }
    } finally {
        // Cleanup always runs, also after a failure or a cancel.
        if (started || rows.size === 0) {
            const end = await steps.finish().catch((e: Error) => ({ leftovers: [] as string[], problem: e.message }));
            if (end.problem || end.leftovers.length > 0) {
                put('cleanup', 'broken', end.problem ?? `emulator processes are left: ${end.leftovers.join(', ')}. They were not started by this check or could not be stopped; nothing else was touched.`);
            } else {
                put('cleanup', 'passed', 'what the check started was stopped and its files were removed');
            }
        }
    }
    for (const id of FUNCTIONAL_IDS) { if (!rows.has(id)) { put(id, 'not-tested', 'not run'); } }
    return rows;
}

/**
 * The static checks, then the functional ones when the static required checks passed. The result is
 * ready only when every required row, functional ones included, passed: skipped or blocked required
 * checks keep the runtime blocked.
 */
export async function validateRuntime(request: CheckRequest, options: ValidateOptions = {}): Promise<CheckReport> {
    const started = Date.now();
    const base = await checkRuntime(request, options.host ?? checkHost(), options);
    const rows = new Map<CheckId, CheckRow>(base.rows.map(r => [r.id, r]));
    const cancelled = options.signal?.aborted || base.rows.some(r => r.status === 'cancelled');
    let functional = false;
    if (cancelled) {
        for (const id of FUNCTIONAL_IDS) { rows.set(id, makeRow(id, 'cancelled', 'cancelled')); }
    } else if (options.functional === false) {
        for (const id of FUNCTIONAL_IDS) { rows.set(id, makeRow(id, 'not-tested', 'skipped by request')); }
    } else if (!rowsReady(base.rows)) {
        for (const id of FUNCTIONAL_IDS) { rows.set(id, makeRow(id, 'not-tested', 'not run: a required check above did not pass')); }
    } else {
        const choice = base.choice;
        const target = request.mode === 'native' ? currentRuntime() : !choice || choice.mode === 'managed' ? managedRuntime() : runtimeTarget(choice.distribution, choice.user, choice.home);
        const steps = options.steps ?? workflowSteps(target);
        for (const [id, row] of await runFunctionalChecks(steps, options)) { rows.set(id, row); }
        functional = true;
    }
    const report = makeReport(rows, started, { functional, command: base.command });
    return { ...report, choice: report.ready ? base.choice : undefined };
}

// ---- The real steps ----

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

/** The diagnostic app of the repository or the installed app, for the plugin round trip; undefined when it is not there. */
function diagnosticFixture(): string | undefined {
    const roots = [process.env.PEBBLE_WORKBENCH_RESOURCES, path.resolve(__dirname, '..', '..', '..')].filter((r): r is string => !!r);
    return roots.map(r => path.join(r, 'runtime', 'fixtures', 'diagnostic')).find(d => fs.existsSync(path.join(d, 'package.json')));
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** The steps against a real runtime, through PebbleWorkflow (the same build, emulator and install code the IDE uses). */
export function workflowSteps(target: RuntimeTarget): FunctionalSteps {
    let scope: RuntimeTarget = target;
    let dataHome: string | undefined;
    let work: string | undefined;
    let project: string | undefined;
    let logs = '';
    let workflow: PebbleWorkflow | undefined;
    const inScope = <T>(body: () => Promise<T>) => runWithRuntime(scope, body);
    const wf = () => workflow ??= new PebbleWorkflow({ onOutput: (_channel, text) => { logs = (logs + text).slice(-65_536); }, onState: () => undefined });
    const tool = (executable: string, ...args: string[]) => startPebbleUserProcess(executable, args, undefined, { timeoutMs: 30_000 }).result;
    const tail = (text: string) => text.trim().split('\n').slice(-3).map(l => l.trim());
    const failure = (what: string, r: { diagnostics: { message: string }[] }): StepOutcome => ({ ok: false, detail: `${what}: ${r.diagnostics[0]?.message ?? 'no message'}`, evidence: tail(logs) });
    const playground = () => work ??= fs.mkdtempSync(path.join(os.tmpdir(), 'pebble validation '));

    const native = target.kind === 'native';
    return {
        where: native ? target.where : undefined,
        emulatorsRunning: () => inScope(() => findEmulatorProcesses()),

        isolate: () => inScope(async () => {
            const sdks = `${target.sdkData}/SDKs`;
            // pebble-tool uses ~/.pebble-sdk when it exists, and then XDG_DATA_HOME has no effect. A native runtime gets a HOME without it.
            const legacy = native && target.sdkData === `${target.home}/.pebble-sdk`;
            if (!legacy && (await tool('/usr/bin/test', '-e', `${target.home}/.pebble-sdk`)).exitCode === 0) { return { problem: `${target.home}/.pebble-sdk exists, so pebble-tool ignores a separate data folder` }; }
            if ((await tool('/usr/bin/test', '-d', sdks)).exitCode !== 0) { return { problem: `${sdks} does not exist` }; }
            const dir = `/tmp/pebble-workbench-validate-${randomBytes(4).toString('hex')}`;
            // pebble-tool's first run on an empty data folder races itself to create oauth_firebase (FileExistsError), so it exists already: empty, no sign-in.
            const made = await tool('/usr/bin/mkdir', '-m', '700', '-p', `${dir}/pebble-sdk/oauth_firebase`);
            if (made.exitCode !== 0) { return { problem: `${dir} could not be created (exit ${made.exitCode})` }; }
            dataHome = dir;
            // The SDKs are shared (a link); emulator flash images, installed apps and settings are the check's own.
            const link = await tool('/usr/bin/ln', '-s', sdks, `${dir}/pebble-sdk/SDKs`);
            if (link.exitCode !== 0) { return { problem: `the SDK folder could not be linked (exit ${link.exitCode})` }; }
            scope = { ...target, extraEnv: { ...target.extraEnv, XDG_DATA_HOME: dir }, ...legacy ? { home: dir, toolDirs: [`${target.home}/.local/bin`, ...target.toolDirs] } : {} };
            return {};
        }),

        build: () => inScope(async () => {
            const parent = playground();
            const created = await wf().createProject(parent, 'validation-sample');
            if (!created.ok) { return failure('new project', created); }
            project = created.projectDir;
            const buildStarted = Date.now();
            const built = await wf().build(project!);
            if (!built.ok) { return failure('build', built); }
            const pbw = findPbw(project!);
            if (!pbw) { return { ok: false, detail: 'the build reported success but wrote no .pbw', evidence: tail(logs) }; }
            const info = readPbw(fs.readFileSync(pbw));
            if (fs.statSync(pbw).size === 0 || !info.platforms.includes(DEFAULT_PLATFORM)) {
                return { ok: false, detail: `the .pbw has no build for ${DEFAULT_PLATFORM} (platforms: ${info.platforms.join(', ') || 'none'})` };
            }
            return { ok: true, detail: `built a sample app in ${((Date.now() - buildStarted) / 1000).toFixed(1)} s; ${path.basename(pbw)} is a valid bundle for ${info.platforms.join(', ')}`, evidence: [`${fs.statSync(pbw).size} bytes`, `project in ${parent}`] };
        }),

        boot: () => inScope(async () => {
            const started = await wf().startEmulator(DEFAULT_PLATFORM);
            if (!started.ok) { return failure('emulator start', started); }
            const processes = await findEmulatorProcesses();
            const state = wf().state;
            if (!state.emulatorRunning || !processes.some(p => p.endsWith(' qemu-pebble')) || !processes.some(p => p.endsWith(' pypkjs'))) {
                return { ok: false, detail: `no live emulator after the start (processes: ${processes.join(', ') || 'none'})`, evidence: tail(logs) };
            }
            return { ok: true, detail: `the ${DEFAULT_PLATFORM} emulator runs and its display answers`, evidence: [`processes: ${processes.join(', ')}`, `display ${state.display ?? 'unknown'}`] };
        }),

        respond: () => inScope(async () => {
            const run = await wf().run(project!, DEFAULT_PLATFORM);
            if (!run.ok) { return failure('install', run); }
            // The app's own log line proves that it started on the watch; the screen must also change when a button is pressed.
            const logged = async () => { for (let i = 0; i < 60; i++) { if (/Done initializing/.test(logs)) { return true; } await sleep(500); } return false; };
            if (!await logged()) { return { ok: false, detail: 'the install succeeded but the app did not log that it started', evidence: tail(logs) }; }
            const shot = async () => {
                const r = await wf().emulatorCommand({ kind: 'screenshot', dir: path.join(playground(), 'shots') });
                const file = r.screenshot;
                return r.ok && file && fs.existsSync(file) ? fs.readFileSync(file) : undefined;
            };
            const before = await shot();
            const pressed = await wf().emulatorCommand({ kind: 'button', button: 'select' });
            await sleep(1500);
            const after = await shot();
            if (!before || !after || !before.subarray(0, 4).equals(PNG) || !after.subarray(0, 4).equals(PNG)) {
                return { ok: false, detail: 'no screenshot of the watch could be taken', evidence: tail(logs) };
            }
            if (!pressed.ok) { return failure('button press', pressed); }
            if (before.equals(after)) { return { ok: false, detail: 'the screen did not change after the Select button was pressed', evidence: [`${before.length} bytes before and after`] }; }
            return { ok: true, detail: 'the app started and the screen changed after a Select press', evidence: ['log: Done initializing', `screenshots ${before.length} and ${after.length} bytes, different`] };
        }),

        plugin: () => inScope(async () => {
            const fixture = diagnosticFixture();
            if (!fixture) { return { ok: false, skipped: true, detail: 'the diagnostic app is not installed with this build' }; }
            const parent = playground();
            const dir = path.join(parent, 'diagnostic');
            const created = await startPebbleUserProcess(scope.pebbleTool, ['new-project', '--javascript', 'diagnostic'], parent, { timeoutMs: 120_000 }).result;
            if (created.exitCode !== 0) { return { ok: false, detail: `new JavaScript project failed (exit ${created.exitCode})`, evidence: tail(created.stderr || created.stdout) }; }
            // The same diagnostic app that the live plugin tests use: it logs every reading that reaches it.
            fs.rmSync(path.join(dir, 'src'), { recursive: true });
            fs.cpSync(fixture, dir, { recursive: true });
            const run = await wf().run(dir, DEFAULT_PLATFORM);
            if (!run.ok) { return failure('install of the diagnostic app', run); }
            const emulator = wf().state.activeEmulator;
            const set = await wf().setPluginReading('weather', { place: 'Validation Town', temperature: '-7', condition: 'heavy_snow', high: '1', low: '-12' }, emulator);
            if (!set.ok) { return failure('plugin reading', set); }
            for (let i = 0; i < 80; i++) {
                const line = /DIAGJS plugin weather\/location 2 \{"name":"Validation Town","temperature":-7,[^\n]*/.exec(logs);
                if (line) { return { ok: true, detail: 'a weather reading set on the phone side reached the app on the watch', evidence: [line[0]] }; }
                await sleep(500);
            }
            return { ok: false, detail: 'the app did not log the weather reading that was set', evidence: tail(logs) };
        }),

        abort: () => inScope(async () => { await workflow?.stop(); }),

        finish: () => inScope(async () => {
            let problem: string | undefined;
            try {
                await workflow?.stopAll();
                await workflow?.dispose(10_000);
            } catch (e) { problem = (e as Error).message; }
            const leftovers = await findEmulatorProcesses().catch(() => []);
            if (work) { try { fs.rmSync(work, { recursive: true, force: true }); } catch (e) { problem ??= `the temporary project could not be removed: ${(e as Error).message}`; } }
            if (dataHome && /^\/tmp\/pebble-workbench-validate-[0-9a-f]{8}$/.test(dataHome)) {
                // The link first, so that nothing can follow it into the shared SDKs.
                await tool('/usr/bin/rm', '-f', `${dataHome}/pebble-sdk/SDKs`);
                const removed = await tool('/usr/bin/rm', '-rf', dataHome);
                if (removed.exitCode !== 0) { problem ??= `${dataHome} could not be removed (exit ${removed.exitCode})`; }
            }
            return { leftovers, problem };
        }),
    };
}
