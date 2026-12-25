import * as fs from 'node:fs';
import * as path from 'node:path';
import { locateNativeTools } from './native-tools.js';
import { CHECKS, CheckId, CheckReport, CheckRow, checkRuntime } from './runtime-check.js';
import { runtimeConfigPath } from './runtime-config.js';
import { saveValidation } from './runtime-discovery.js';
import { DownloadError, asDownloadError, downloadVerified } from './runtime-download.js';
import * as J from './runtime-setup-journal.js';
import { AptProgress, SdkDownloadProgress } from './runtime-setup-progress.js';
import { Cancelled, FailureCode, GiB, NativePlan, RuntimeSetup, SetupError, SetupHost, SetupOptions, SetupPreflight, SetupResult, setupHost } from './runtime-setup.js';
import { RuntimeVersions, VersionHost, changeVersion, readRuntimeVersions, runtimeKey, versionHost } from './versions.js';
import { compareVersions } from './version-updates.js';
import { WslRunOptions, nativeRuntime } from './wsl.js';

/**
 * Runtime Setup for a native runtime: this computer itself. It installs only what is missing and only for the
 * user's account: uv (the pinned release, checked against its SHA-256), pebble-tool with uv, and the latest SDK with
 * pebble-tool. Then the shared validator builds an app and starts the emulator. System packages need the
 * administrator, so they are never installed here: their rows show the command, and setup waits until they are there.
 *
 * What is already installed is used as it is, however old. The one thing it can remove is an SDK with missing files,
 * and only when the plan that the user saw names it. Every finished step stays: after a cancel or a failure the next
 * setup goes on from there, so there is no journal and no rollback.
 */

/** Everything that reaches outside the process, beside SetupHost. */
export interface NativeSetupHost extends SetupHost {
    /** process.arch */
    arch: string;
    home: string;
    /** Finds the tools again after something was installed. */
    locate(): Promise<void>;
    check(signal?: AbortSignal): Promise<CheckReport>;
    /** The runtime with its current tool paths. */
    versions(): VersionHost;
}

export const nativeSetupHost = (): NativeSetupHost => ({
    ...setupHost(),
    arch: process.arch,
    home: nativeRuntime().home,
    locate: locateNativeTools,
    check: signal => checkRuntime({ mode: 'native' }, undefined, { signal }),
    versions: versionHost,
});

/** The rows that setup itself can turn green, and only when the thing is not there. */
const INSTALLS: Partial<Record<CheckId, readonly string[]>> = { 'pebble-tool': ['missing'], sdk: ['missing', 'broken'], toolchain: ['missing', 'pending'] };
/** pebble-tool's own range. uv takes a Python of the system in it, else downloads one. */
const PYTHON_RANGE = '>=3.10,<3.14';
const TOOL_JSON = 'https://pypi.org/pypi/pebble-tool/json';
const UV_LINK = { label: 'Install uv', url: 'https://docs.astral.sh/uv/getting-started/installation/' };
const SHA256 = /^[0-9a-f]{64}$/i;
const TOOL_TIMEOUT_MS = 1_800_000;

export class NativeSetup extends RuntimeSetup {
    declare readonly host: NativeSetupHost;
    /** The plan the user was shown last. Nothing is downloaded for uv or removed that it does not name. */
    protected shown?: NativePlan;

    constructor(options: SetupOptions & { host?: NativeSetupHost } = {}) {
        super({
            minFreeBytes: 2 * GiB, ...options, host: options.host ?? nativeSetupHost(),
            root: options.root ?? path.join(path.dirname(path.dirname(options.configFile ?? runtimeConfigPath())), 'runtime'),
        });
        this.mode = 'native';
        this.targetName = this.host.versions().runtime.distribution;
        this.snap = this.emptySnapshot('idle');
    }

    protected override redact(text: string): string { return super.redact(text).split(this.host.home).join('~'); }

    // ---- Before anything is started ----

    override async preflightInfo(): Promise<SetupPreflight> {
        const plan = await this.plan((await this.host.check()).rows);
        this.shown = plan;
        const blocking = this.blocking(plan);
        // What setup installs is on its next page; here is what the user has to see to.
        const native = { ...plan, rows: plan.rows.filter(r => blocking.includes(r) || !['uv', 'pebble-tool', 'sdk', 'toolchain'].includes(r.id)) };
        const free = await this.host.freeBytes(native.sdkFolder).catch(() => undefined);
        const needBytes = this.minFreeBytes;
        const checks: SetupPreflight['checks'] = free !== undefined && free < needBytes && (native.installTool || native.installSdk)
            ? [{ id: 'disk', label: 'Free disk space', state: 'fail', detail: `${(free / GiB).toFixed(1)} GB free; setup needs at least ${(needBytes / GiB).toFixed(1)} GB.` }] : [];
        return {
            checks, native, ready: checks.length === 0 && blocking.length === 0, wsl: 'ok', links: [], distroName: this.targetName,
            storage: native.sdkFolder, freeBytes: free, needBytes, nameInUse: false,
        };
    }

    /** What is required, did not pass, and is not setup's own to install. */
    protected blocking(plan: NativePlan) {
        return plan.rows.filter(r => r.required && r.status !== 'passed' && !INSTALLS[r.id]?.includes(r.status) || r.id === 'uv' && !!plan.uv && this.host.arch !== 'x64');
    }

    protected async plan(rows: CheckRow[]): Promise<NativePlan> {
        const row = (id: CheckId) => rows.find(r => r.id === id);
        const { runtime } = this.host.versions();
        const sdkFolder = path.posix.join(runtime.sdkData ?? '', 'SDKs');
        const base = { rows, sdkFolder };
        // Without python3 nothing can be read; its row says so.
        const v = await readRuntimeVersions([], this.host.versions()).catch((): RuntimeVersions | undefined => undefined);
        if (!v) { return { ...base, installTool: false, incomplete: [], kept: [] }; }
        const installTool = row('pebble-tool')?.status === 'missing';
        const incomplete = v.sdks.filter(s => s.incomplete || !this.hasPackages(path.posix.join(sdkFolder, s.version))).map(s => s.version);
        const complete = v.sdks.filter(s => !incomplete.includes(s.version));
        const active = v.activeSdk;
        const installSdk = active && incomplete.includes(active) ? active : complete.length ? undefined : 'latest';
        const kept = [
            ...v.tool.uv ? ['uv'] : [],
            ...installTool ? [] : [`pebble-tool ${v.tool.version ?? ''}`.trim()],
            ...complete.map(s => `SDK ${s.version}`),
        ];
        let uv: NativePlan['uv'];
        if (!v.tool.uv && (installTool || installSdk)) {
            const { version, url, sha256, sizeBytes } = this.manifest().uv;
            uv = { version, url, sha256, bytes: sizeBytes, folder: `${this.host.home}/.local/bin` };
        }
        return { ...base, uv, installTool, installSdk, incomplete, kept };
    }

    /** The end of an SDK installation: its Python environment and, for an SDK that has them, its npm packages. */
    protected hasPackages(dir: string): boolean {
        return fs.existsSync(path.join(dir, '.venv', 'bin', 'python')) && (!fs.existsSync(path.join(dir, 'sdk-core', 'package.json')) || fs.existsSync(path.join(dir, 'node_modules')));
    }

    // ---- Starting ----

    override async startFresh(): Promise<SetupResult> {
        const { shown } = this;
        if (!shown) { return { ok: false, reason: 'Look at what setup would do first.' }; }
        return this.begin('native', this.targetName, undefined, () => this.runNative(shown));
    }
    override async startImport(): Promise<SetupResult> { return { ok: false, reason: 'There are no distributions on this system.' }; }
    override async startExisting(): Promise<SetupResult> { return this.startImport(); }
    override async listExisting() { return { distributions: [] }; }

    protected async runNative(shown: NativePlan): Promise<void> {
        try {
            const plan = await this.stage('preflight', () => this.preflightNative());
            await this.unless(!plan.uv, 'uv', plan.kept.includes('uv') ? 'Already installed' : 'Not needed: pebble-tool and an SDK are installed', () => this.installUv(plan, shown));
            await this.unless(!plan.installTool, 'pebble-tool', `Already installed: ${plan.kept.find(k => k.startsWith('pebble-tool')) ?? 'pebble-tool'}`, () => this.installTool());
            await this.installSdk(shown);
            await this.stage('validate', () => this.validateNative());
            this.snap.metrics!.elapsedMs = Date.now() - Date.parse(this.snap.metrics!.startedAt);
            this.log('The Pebble tools on this computer are ready.');
            this.setState('ready');
        } catch (e) {
            this.failNative(e);
        } finally {
            fs.rmSync(this.temp(), { recursive: true, force: true });
        }
    }

    protected async unless(skip: boolean, id: 'uv' | 'pebble-tool' | 'sdk', message: string, body: () => Promise<void>): Promise<void> {
        this.checkCancel();
        if (skip) { this.endStage(id, 'skipped', message); } else { await this.stage(id, body); }
    }

    protected temp(): string { return J.tempDirFor(this.root!, this.activeTx!); }

    protected async preflightNative(): Promise<NativePlan> {
        // Left by a setup whose app was ended; the lock says that none runs now.
        for (const name of fs.readdirSync(J.setupDir(this.root!))) {
            if (/^tx-[0-9a-f-]{36}$/.test(name)) { fs.rmSync(path.join(J.setupDir(this.root!), name), { recursive: true, force: true }); }
        }
        const report = await this.host.check(this.signal);
        this.checkCancel();
        const plan = await this.plan(report.rows);
        const missing = this.blocking(plan);
        if (missing.length > 0) {
            throw new SetupError('validation-failed', 'This computer does not have everything that the Pebble tools need. Install what is missing, then check again.',
                missing.map(r => `${r.label}: ${this.redact(r.detail)}`));
        }
        if (plan.installTool || plan.installSdk) {
            const free = await this.host.freeBytes(plan.sdkFolder);
            if (free < this.minFreeBytes) { throw new SetupError('low-disk', `Only ${(free / GiB).toFixed(1)} GB is free; setup needs at least ${(this.minFreeBytes / GiB).toFixed(1)} GB. Free some space, then try again.`); }
        }
        if (plan.kept.length) { this.log(`Already installed and kept: ${plan.kept.join(', ')}.`); }
        return plan;
    }

    // ---- The steps ----

    protected async installUv(plan: NativePlan, shown: NativePlan): Promise<void> {
        const uv = plan.uv!;
        if (shown.uv?.sha256 !== uv.sha256) { throw this.changed(); }
        const dir = this.temp();
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const archive = path.join(dir, 'uv.tar.gz');
        this.log(`Downloading uv ${uv.version} from ${uv.url}`);
        try {
            await downloadVerified({
                url: uv.url, sha256: uv.sha256, dest: archive, signal: this.signal, transport: this.host.transport, sleep: ms => this.host.sleep(ms), maxBytes: 200_000_000,
                onProgress: p => this.progress('uv', { bytes: p.bytes, total: p.total ?? uv.bytes, bytesPerSecond: p.bytesPerSecond }),
                onRetry: (attempt, error) => this.log(`Download attempt ${attempt} failed (${error.message}); trying again.`),
            });
        } catch (e) { throw this.downloadFailure('uv', e, new URL(uv.url).hostname); }
        this.log(`SHA-256 verified: ${uv.sha256}`);
        const unpacked = await this.host.versions().run('/usr/bin/tar', ['-xzf', archive, '-C', dir, '--strip-components=1'], { timeoutMs: 60_000, signal: this.signal });
        this.checkCancel();
        if (unpacked.exitCode !== 0) { throw new SetupError('provision-failed', `The uv archive could not be unpacked (exit ${unpacked.exitCode}).`, this.lines(unpacked).slice(-4)); }
        fs.mkdirSync(uv.folder, { recursive: true });
        for (const name of ['uvx', 'uv']) {
            // Linked into place, which never replaces a file that is there; first a copy, because the folder can be on another drive.
            const copy = path.join(uv.folder, `.${name}-${this.activeTx!.slice(0, 8)}`);
            try {
                fs.copyFileSync(path.join(dir, name), copy);
                fs.chmodSync(copy, 0o755);
                fs.linkSync(copy, path.join(uv.folder, name));
            } catch (e) {
                if (name === 'uvx' && (e as NodeJS.ErrnoException).code === 'EEXIST') { continue; }
                throw new SetupError('provision-failed', `uv could not be put into ${this.redact(uv.folder)}: ${this.redact((e as Error).message)}`);
            } finally { fs.rmSync(copy, { force: true }); }
        }
        await this.host.locate();
    }

    protected async installTool(): Promise<void> {
        const { minimumVersion, version: wanted } = this.manifest().pebbleTool;
        const index = await this.json('PyPI', TOOL_JSON) as { info?: { version?: string }; urls?: { packagetype?: string; digests?: { sha256?: string } }[] };
        const version = wanted === 'latest' ? index.info?.version ?? '' : wanted;
        if (!/^\d+\.\d+\.\d+$/.test(version) || compareVersions(version, minimumVersion) < 0) { throw new SetupError('provision-failed', `PyPI does not name a pebble-tool release that can be used (${JSON.stringify(version)}).`); }
        const sha = index.urls?.find(u => u.packagetype === 'bdist_wheel')?.digests?.sha256 ?? '';
        if (wanted === 'latest') {
            if (!SHA256.test(sha)) { throw new SetupError('checksum', `PyPI publishes no SHA-256 for pebble-tool ${version}.`); }
            this.log(`PyPI: the latest pebble-tool is ${version} (wheel sha256 ${sha}); uv checks every file against PyPI's SHA-256.`);
        }
        const { uv } = (await readRuntimeVersions([], this.host.versions())).tool;
        if (!uv) { throw new SetupError('provision-failed', 'uv was not found.', undefined, [UV_LINK]); }
        this.stageMessage('pebble-tool', `Installing pebble-tool ${version}`);
        const r = await this.host.versions().run('/usr/bin/env', ['UV_NO_PROGRESS=1', uv, 'tool', 'install', '--python', PYTHON_RANGE, `pebble-tool==${version}`],
            { timeoutMs: TOOL_TIMEOUT_MS, signal: this.signal, onOutput: this.output('pebble-tool') });
        await this.host.locate();
        this.checkCancel();
        const now = r.exitCode === 0 ? (await readRuntimeVersions([], this.host.versions())).tool.version : undefined;
        if (now !== version) {
            throw new SetupError('provision-failed', r.timedOut ? 'Installing pebble-tool did not finish in time.' : `pebble-tool ${version} was not installed (exit ${r.exitCode}).`, this.lines({ ...r, stdout: '' }).slice(-12));
        }
        this.stageMessage('pebble-tool', `pebble-tool ${version}`);
    }

    protected async installSdk(shown: NativePlan): Promise<void> {
        this.checkCancel();
        // Read again: the plan was made before pebble-tool was there.
        const plan = await this.plan([]);
        const host = this.host.versions();
        const before = await readRuntimeVersions([], host);
        if (!plan.installSdk) {
            const usable = before.sdks.map(s => s.version).filter(v => !plan.incomplete.includes(v));
            if (before.activeSdk && usable.includes(before.activeSdk)) { this.endStage('sdk', 'skipped', `Already installed: SDK ${before.activeSdk}`); return; }
            await this.stage('sdk', async () => {
                await this.change('activate', usable[0]);
                this.stageMessage('sdk', `Already installed: SDK ${usable[0]}; it is active now`);
            });
            return;
        }
        await this.stage('sdk', async () => {
            const release = await this.sdkRelease(plan.installSdk!);
            const { version } = release;
            if (before.sdks.some(s => s.version === version)) {
                if (!shown.incomplete.includes(version)) { throw this.changed(); }
                this.log(`SDK ${version} is incomplete: removing it before it is installed again. Emulator data is kept.`);
                const r = await host.run('/usr/bin/env', ['PYTHONUNBUFFERED=1', host.runtime.pebbleTool!, 'sdk', 'uninstall', '--keep-data', version], { timeoutMs: 300_000, onOutput: this.output('sdk') });
                if (r.exitCode !== 0) { throw new SetupError('provision-failed', `The incomplete SDK ${version} could not be removed (exit ${r.exitCode}).`, this.lines(r).slice(-8)); }
                this.checkCancel();
            }
            // pebble-tool's first run on an empty data folder races itself to create this one (FileExistsError); empty, no sign-in.
            fs.mkdirSync(path.join(host.runtime.sdkData!, 'oauth_firebase'), { recursive: true, mode: 0o700 });
            this.stageMessage('sdk', `Installing SDK ${version}`);
            const output = await this.change('install', version, release);
            // Only pebble-tool's registry path checks the SHA-256 of its downloads; its other server is not used.
            if (!output.includes(`Installing SDK ${version} (channel`) || /falling back/i.test(output)) {
                await host.run('/usr/bin/env', [host.runtime.pebbleTool!, 'sdk', 'uninstall', '--keep-data', version], { timeoutMs: 300_000 });
                throw new SetupError('checksum', `pebble-tool did not check the SHA-256 of SDK ${version}, so the SDK was removed again.`);
            }
            this.stageMessage('sdk', `SDK ${version}`);
        });
    }

    /** One change with the versions view's own code, which also undoes an installation that failed or was cancelled. */
    protected async change(action: 'install' | 'activate', version: string, sizes?: { core: number; toolchain: number }): Promise<string> {
        const progress = new SdkDownloadProgress();
        if (sizes) { progress.setSizes(sizes.core, sizes.toolchain); }
        let output = '';
        const feed = this.output('sdk', progress);
        const host = this.host.versions();
        const result = await changeVersion({ action, version, runtime: runtimeKey(host.runtime) }, text => { output = (output + text).slice(-262_144); feed(text); }, this.signal, host);
        this.checkCancel();
        if (!result.ok) {
            const problem = result.diagnostics[0];
            throw new SetupError('provision-failed', this.redact(problem?.message ?? `SDK ${version} could not be changed.`), problem?.action ? [this.redact(problem.action)] : undefined);
        }
        return output;
    }

    /** The registry's release: it must publish the SHA-256 that pebble-tool then checks. */
    protected async sdkRelease(wanted: string): Promise<{ version: string; core: number; toolchain: number }> {
        const { registry, minimumVersion, version: pinned } = this.manifest().sdk;
        const ask = wanted === 'latest' ? pinned : wanted;
        type Part = { sha256?: string; size?: number };
        const release = await this.json('The SDK server', `${registry}/api/sdk/${ask === 'latest' ? 'latest' : `releases/${encodeURIComponent(ask)}`}`) as { version?: string; sdk_core?: Part; toolchains?: Record<string, Part> };
        const version = release.version ?? '';
        const toolchain = release.toolchains?.[this.host.arch === 'arm64' ? 'linux-aarch64' : 'linux-x86_64'];
        if (!/^\d+\.\d+(\.\d+)?$/.test(version) || ask !== 'latest' && version !== ask) { throw new SetupError('provision-failed', `The SDK server does not name a usable release (${JSON.stringify(version)}).`); }
        if (wanted === 'latest' && compareVersions(version, minimumVersion) < 0) { throw new SetupError('provision-failed', `SDK ${version} is older than ${minimumVersion}, the oldest that Pebble Workbench installs.`); }
        if (!SHA256.test(release.sdk_core?.sha256 ?? '') || !SHA256.test(toolchain?.sha256 ?? '')) { throw new SetupError('checksum', `The SDK server publishes no SHA-256 for SDK ${version} on this kind of computer, so it is not installed.`); }
        this.log(`SDK ${version}: sdk-core sha256 ${release.sdk_core!.sha256}, toolchain sha256 ${toolchain!.sha256}`);
        return { version, core: release.sdk_core!.size ?? 0, toolchain: toolchain!.size ?? 0 };
    }

    protected async validateNative(): Promise<void> {
        const { user, distribution } = this.host.versions().runtime;
        const { report, record, ready } = await this.runValidator({ mode: 'native' }, { distro: distribution, user });
        try { saveValidation(record, this.validationFile); } catch (e) { this.log(`The result could not be saved: ${(e as Error).message}`); }
        if (!ready) {
            throw new SetupError('validation-failed', 'The Pebble tools on this computer did not pass the required checks.',
                report.rows.filter(r => r.required && r.status !== 'passed').map(r => `${CHECKS[r.id].label}: ${r.status} - ${this.redact(r.detail).slice(0, 200)}`));
        }
    }

    // ---- Helpers ----

    protected failNative(e: unknown): void {
        if (e instanceof Cancelled || this.cancelRequested) {
            this.snap.cleanup = { ok: true, removed: [], remaining: [], notes: ['What was already installed stays. Start setup again to go on from there.'] };
            this.log('Cancelled.');
            this.setState('cancelled');
            return;
        }
        const failure = this.failureOf(e);
        this.log(`Failed: ${failure.message}`);
        this.snap.failure = { ...failure, rescan: failure.stage === 'preflight' || undefined };
        this.setState('failed');
    }

    protected changed(): SetupError { return new SetupError('invalid-request', 'What is installed on this computer changed since setup was started. Look at the steps again, then start setup.'); }

    /** A command's output as the stage's last line and in the log. */
    protected output(stage: 'pebble-tool' | 'sdk', sdk = new SdkDownloadProgress()): NonNullable<WslRunOptions['onOutput']> & ((text: string) => void) {
        const apt = new AptProgress(Date.now());
        let rest = '';
        return (text: string) => {
            const lines = (rest + text).split(/[\r\n]+/);
            rest = lines.pop()!;
            for (const line of lines) { this.provisionProgress(stage, `@@out ${this.redact(line)}`, apt, sdk); }
        };
    }

    protected async json(server: string, url: string): Promise<unknown> {
        const dest: Buffer[] = [];
        try {
            const res = await this.host.transport.get(url, this.signal);
            if (res.status !== 200) { throw new DownloadError('http', `the server answered HTTP ${res.status}`); }
            let size = 0;
            for await (const chunk of res.body) {
                size += chunk.length;
                if (size > 20_000_000) { throw new DownloadError('too-large', 'the answer is too large'); }
                dest.push(chunk);
            }
            return JSON.parse(Buffer.concat(dest).toString('utf8')) ?? {};
        } catch (e) { throw this.downloadFailure(server, e); }
    }

    protected downloadFailure(what: string, e: unknown, server = what): Error {
        const error = asDownloadError(e, this.signal);
        if (error.code === 'cancelled' || this.cancelRequested) { return new Cancelled(); }
        const code: FailureCode = error.code === 'checksum' ? 'checksum' : error.code === 'network' ? 'network' : 'download';
        const message = error.code === 'checksum' ? `The download of ${what} is not the published file. ${error.message}`
            : error.code === 'network' ? `${server} could not be reached: ${error.message}. Check the internet connection, then try again.` : `${what}: ${error.message}.`;
        return new SetupError(code, message);
    }
}
