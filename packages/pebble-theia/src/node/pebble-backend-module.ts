import { ContainerModule, inject, injectable } from '@theia/core/shared/inversify';
import { ConnectionHandler, RpcConnectionHandler, RpcProxy } from '@theia/core/lib/common/messaging';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { EnvVariablesServer } from '@theia/core/lib/common/env-variables';
import { PreferenceContribution } from '@theia/core/lib/common/preferences/preference-schema';
import { flushCompileCache } from 'node:module';
import * as path from 'node:path';
import {
    SkillRoots, TARGET_LABEL, installSkills, skillRoots, skillStatus, uninstallSkill, ArtifactChoice, CheckReport, CheckRequest, DistributionList, PEBBLE_INSTALL_URL, RUNTIME, WatchConnection, WatchResult, adoptLegacyRuntime, applyRuntime, checkRuntime, chosenArtifact, ClangdSettings, clangdSettings, detectRuntime, exportAgentRuntime, listDistributions, loadRuntimeChoice, saveRuntimeChoice, ensurePluginFixtures, exportPbw, readProject, resetPluginFixtures, terminalProfiles, addPlugin, inspectPluginFile, PluginPackage, PbwFile, readPbwFile,
    AvailableVersions, VersionRequest, VersionState, VersionUpdates, availableVersions, changeVersion, checkUpdates, runtimeKey, targetChips, versionState, NewProjectOptions, ProjectKind,
    discoveryHost, loadValidation, originOf, readHostRecord, runtimeId, SetupPreflight,
    RecoveryAction, RuntimeSetup, SetupResult, SetupSnapshot, TX_RE, ArchiveInspection, ExistingList, ExistingRequest, ImportRequest, inspectArchive, DeployOptions,
    WorkbenchWindow, WorkbenchWindows, NativeSetup, SetupEvent, setupRunning, SavedRuntimeChoice, defaultRuntime
} from '@pebble-workbench/core';
import {
    EmulatorControl, RECOVERY_ACTIONS, RuntimeSetupInfo, OperationResult, PEBBLE_WORKBENCH_PATH, PebbleWorkbenchClient, PebbleWorkbenchService, Platform,
    PluginDataInfo, SkillId, SkillOverview, SkillRequest, SkillResult, SkillTargetId, WorkflowState
} from '../common/pebble-runtime-protocol.js';
import { pebblePreferenceSchema } from '../common/pebble-preferences.js';
import { bindPebbleExtensions } from './pebble-extensions-backend.js';

// The compiled code of this process is written once it has started: Electron ends the process without its exit handlers.
// Terminals and other programs started from here must not inherit the folder.
delete process.env.NODE_COMPILE_CACHE;
delete process.env.PEBBLE_WORKBENCH_COMPILE_CACHE;
setTimeout(flushCompileCache, 15_000).unref();

// Only the IDE follows the saved choice; core tests and scripts stay on Pebble-Dev. A choice names a WSL distribution, so a native runtime has none.
const savedChoice = (): SavedRuntimeChoice => defaultRuntime().kind === 'native' ? {} : loadRuntimeChoice();
applyRuntime(savedChoice());
// With nothing saved, Pebble-Dev has always been used. Record it once, and only when its ownership is verified; nothing in WSL changes.
if (RUNTIME.kind === 'wsl') { void adoptLegacyRuntime().catch(() => undefined); }
// Terminals and the extension host (agent extensions) are started from this process and inherit what it is told here.
exportAgentRuntime();

/** Only the option the user can set: stopping an emulator this window did not start, also another window's, needs an explicit `true`. */
const deployOptions = (options?: DeployOptions): DeployOptions => ({ replaceForeign: options?.replaceForeign === true });

/** What all windows share: the runtime and its setup, the skills, and which windows there are. */
@injectable()
class PebbleSharedBackend implements BackendApplicationContribution {
    @inject(EnvVariablesServer) readonly envVariables!: EnvVariablesServer;
    /** Skill changes run one after another: they share the record file. */
    skillQueue: Promise<unknown> = Promise.resolve();
    readonly windows = new WorkbenchWindows<PebbleWorkbenchClient>();
    /** Runtime Setup. Only its own `ready` (after validation and commit) changes the runtime in use. */
    readonly setup: RuntimeSetup = defaultRuntime().kind === 'native' ? new NativeSetup({ onEvent: e => this.onSetupEvent(e) }) : new RuntimeSetup({ onEvent: e => this.onSetupEvent(e) });

    protected onSetupEvent(event: SetupEvent): void {
        this.windows.clients.forEach(c => c.onSetupEvent(event));
        if (event.kind === 'state' && event.state === 'ready') {
            // A native runtime stays the one in use; its setup has already found the new tools.
            if (RUNTIME.kind === 'wsl') { applyRuntime(savedChoice()); }
            exportAgentRuntime();
            this.windows.shared.activeSdk = undefined;
        }
    }

    constructor() {
        this.windows.shared.blocked = () => setupRunning(this.setup.snapshot()) ? 'A Runtime Setup is running.' : undefined;
        // Off Windows, Theia's backend has a process group of its own and outlives a main process that crashed or was killed.
        if (defaultRuntime().kind === 'native') { process.once('disconnect', () => process.kill(process.pid, 'SIGTERM')); }
    }

    async onStop(): Promise<void> {
        // Fallback for a graceful backend shutdown (5 s budget in 1.77). On Windows the Electron main
        // process terminates the backend on quit without calling this; there the frontend's
        // onWillShutDown listener stops the emulators first (pebble-electron-module).
        // A running setup is asked to stop; whatever it cannot roll back in time is reported by its journal at the next start.
        const running = this.setup.snapshot();
        if (setupRunning(running)) { this.setup.cancel(running.transactionId!); }
        await this.windows.dispose();
    }
}

/** Thin adapter for one window: URI conversion around its own core workflow and watch deployment. */
class PebbleWorkbenchServiceImpl implements Omit<PebbleWorkbenchService, 'attachWindow' | 'setClient' | 'getClient' | 'dispose'> {
    constructor(protected readonly backend: PebbleSharedBackend, protected readonly window: WorkbenchWindow<PebbleWorkbenchClient>) { }
    protected get windows() { return this.backend.windows; }
    protected get workflow() { return this.window.workflow; }
    protected get watch() { return this.window.watch; }
    protected get setup() { return this.backend.setup; }

    async detectRuntime() {
        const status = await detectRuntime();
        this.workflow.activeSdk = status.sdk;
        return status;
    }
    async terminalProfiles() { return terminalProfiles(); }

    async runtimeSetup(): Promise<RuntimeSetupInfo> {
        const saved = savedChoice();
        const { kind, managed, distribution, user } = RUNTIME;
        const record = kind === 'wsl' ? readHostRecord(distribution, discoveryHost()).record : undefined;
        const stored = loadValidation(runtimeId({ distribution, user }));
        return {
            saved: !!saved.choice, error: saved.error, kind, managed, distribution, user, instructionsUrl: PEBBLE_INSTALL_URL,
            origin: originOf(managed || !!record, record),
            validation: stored ? { state: stored.ready ? 'ready' : 'failed', validatedAt: stored.validatedAt } : { state: 'not-checked' },
        };
    }
    setupPreflight(): Promise<SetupPreflight> { return this.setup.preflightInfo(); }
    listDistributions(): Promise<DistributionList> { return listDistributions(); }
    checkSetup(request: CheckRequest): Promise<CheckReport> { return checkRuntime(request); }
    async clangdSettings(defaults: string[]): Promise<ClangdSettings | undefined> {
        return RUNTIME.managed || RUNTIME.configError ? undefined : clangdSettings(defaults, RUNTIME);
    }
    protected async skillRoots(): Promise<SkillRoots> {
        const configDir = FileUri.fsPath(await this.backend.envVariables.getConfigDirUri());
        // Set by the Electron entry script, for a checkout and for the installed app.
        const bundled = process.env.PEBBLE_WORKBENCH_SKILLS || path.join(process.cwd(), 'resources', 'skills');
        return skillRoots({ configDir, bundled });
    }
    protected skills<T>(body: (roots: SkillRoots) => Promise<T>): Promise<T> {
        const next = this.backend.skillQueue.then(async () => body(await this.skillRoots()));
        this.backend.skillQueue = next.catch(() => undefined);
        return next;
    }
    skillOverview(): Promise<SkillOverview> {
        return this.skills(async roots => ({
            skills: await skillStatus(roots),
            targets: {
                shared: { label: TARGET_LABEL.shared, path: roots.targets.shared },
                claude: { label: TARGET_LABEL.claude, path: roots.targets.claude }
            }
        }));
    }
    installSkills(requests: SkillRequest[]): Promise<SkillResult[]> { return this.skills(roots => installSkills(roots, requests)); }
    uninstallSkill(id: SkillId, target: SkillTargetId, removeModified: boolean): Promise<SkillResult> {
        return this.skills(async roots => {
            if (target !== 'shared' && target !== 'claude') { throw new Error('unknown skill folder'); }
            return uninstallSkill(roots, id, target, removeModified === true);
        });
    }
    /** Checks again here, then saves and applies the choice. The caller reloads the window. */
    async useRuntime(request: CheckRequest): Promise<OperationResult> {
        const inUse = (): OperationResult | undefined => {
            const busy = this.runtimeInUse();
            return busy ? { ok: false, diagnostics: [{ severity: 'error', message: busy }] } : undefined;
        };
        const before = inUse();
        if (before) { return before; }
        const report = await checkRuntime(request);
        if (!report.choice) { return { ok: false, diagnostics: [{ severity: 'error', message: 'The runtime no longer passes the checks.' }] }; }
        // The checks take a while: another window may have started something meanwhile.
        const after = inUse();
        if (after) { return after; }
        return this.result(() => {
            saveRuntimeChoice(report.choice!);
            applyRuntime({ choice: report.choice });
            exportAgentRuntime();
            this.workflow.activeSdk = undefined;
        });
    }
    async setupState(): Promise<SetupSnapshot> { return this.setup.inspect(); }
    /** Why the runtime cannot be replaced now (useRuntime and the setups). A running setup sets the runtime itself when it is ready. */
    protected runtimeInUse(): string | undefined {
        if (setupRunning(this.setup.snapshot())) { return 'A Runtime Setup is running. Wait for it or cancel it first.'; }
        return this.windows.runtimeInUse(this.window);
    }
    async busyElsewhere(): Promise<string | undefined> { return this.windows.busyElsewhere(this.window); }
    async unfinishedElsewhere(): Promise<string | undefined> { return this.windows.unfinishedElsewhere(this.window); }
    async startFreshSetup(): Promise<SetupResult> {
        const busy = this.runtimeInUse();
        return busy ? { ok: false, reason: busy } : this.setup.startFresh();
    }
    async inspectArchive(file: string): Promise<ArchiveInspection> { return inspectArchive(String(file)); }
    async startImportSetup(request: ImportRequest): Promise<SetupResult> {
        const busy = this.runtimeInUse();
        return busy ? { ok: false, reason: busy } : this.setup.startImport(request);
    }
    async listExistingDistros(): Promise<ExistingList> { return this.setup.listExisting(); }
    async startExistingSetup(request: ExistingRequest): Promise<SetupResult> {
        const busy = this.runtimeInUse();
        return busy ? { ok: false, reason: busy } : this.setup.startExisting(request);
    }
    async cancelSetup(transactionId: string): Promise<SetupResult> {
        if (typeof transactionId !== 'string' || !TX_RE.test(transactionId)) { return { ok: false, reason: 'Unknown setup.' }; }
        return this.setup.cancel(transactionId);
    }
    async recoverSetup(action: RecoveryAction, transactionId?: string): Promise<SetupResult> {
        if (!RECOVERY_ACTIONS.includes(action) || (transactionId !== undefined && (typeof transactionId !== 'string' || !TX_RE.test(transactionId)))) { return { ok: false, reason: 'Unknown recovery action.' }; }
        const busy = action === 'clean-up' ? undefined : this.runtimeInUse();
        return busy ? { ok: false, reason: busy } : this.setup.recover(action, transactionId);
    }
    async versionState(projectUri: string | undefined, probe: boolean): Promise<VersionState> {
        const declared = projectUri ? readProject(FileUri.fsPath(projectUri)).project?.targetPlatforms : undefined;
        if (probe && !RUNTIME.configError) { return versionState(declared); }
        const { distribution, managed } = RUNTIME;
        return { runtime: runtimeKey(RUNTIME), distribution, managed, targets: targetChips(declared) };
    }
    availableVersions(): Promise<AvailableVersions> { return availableVersions(); }
    async checkUpdates(): Promise<VersionUpdates> {
        if (RUNTIME.configError) { return {}; }
        const { problems, ...updates } = await checkUpdates();
        // Offline or unreadable: one log line; only the versions dialog says that it was not checked.
        if (problems.length) { console.warn(`Update check in ${runtimeKey(RUNTIME)}: ${problems.join(' ')}`); }
        return updates;
    }
    async changeVersion(request: VersionRequest): Promise<OperationResult> {
        const watchInUse = this.windows.watchInUse(this.window);
        if (watchInUse) { return watchInUse; }
        const { action, version, runtime } = request ?? {} as VersionRequest;
        if (!['activate', 'install', 'remove', 'tool'].includes(action)) { return { ok: false, diagnostics: [{ severity: 'error', message: 'Unknown version change.' }] }; }
        const result = await this.workflow.versionChange((onOutput, signal) => changeVersion({ action, version: String(version), runtime: String(runtime) }, onOutput, signal));
        // Whatever happened, the rest of the backend goes by what is active now.
        await this.detectRuntime().catch(() => undefined);
        return result;
    }
    async cancelVersionChange(): Promise<void> { this.workflow.cancelVersionChange(); }
    async readProject(projectUri: string) { return readProject(FileUri.fsPath(projectUri)); }
    refreshCppContext(projectUri: string, platform: Platform): Promise<OperationResult> { return this.workflow.refreshCppContext(FileUri.fsPath(projectUri), platform); }
    async createProject(parentUri: string, name: string, kind: ProjectKind, options: NewProjectOptions) {
        const r = await this.workflow.createProject(FileUri.fsPath(parentUri), name, kind, options);
        return { ...r, projectUri: r.projectDir ? FileUri.create(r.projectDir).toString() : undefined };
    }
    build(projectUri: string): Promise<OperationResult> { return this.workflow.build(FileUri.fsPath(projectUri)); }
    run(projectUri: string, platform: Platform, options?: DeployOptions): Promise<OperationResult> { return this.workflow.run(FileUri.fsPath(projectUri), platform, deployOptions(options)); }
    clean(projectUri: string): Promise<OperationResult> { return this.workflow.clean(FileUri.fsPath(projectUri)); }
    stop(): Promise<OperationResult> { return this.workflow.stop(); }
    stopAll(): Promise<OperationResult> { return this.workflow.stopAll(); }
    async selectEmulator(id: string): Promise<OperationResult> { return this.workflow.selectEmulator(String(id)); }
    startEmulator(platform: Platform, options?: DeployOptions): Promise<OperationResult> { return this.workflow.startEmulator(platform, deployOptions(options)); }
    stopEmulator(id: string): Promise<OperationResult> { return this.workflow.stopEmulator(String(id)); }
    findLeftoverEmulator(): Promise<string[]> { return this.workflow.findUnattachedEmulator(); }
    async getState(): Promise<WorkflowState> { return this.workflow.state; }

    emulatorControl(control: EmulatorControl, emulator?: string): Promise<OperationResult> {
        return this.window.buttons.command(control, typeof emulator === 'string' ? emulator : undefined);
    }
    async screenshot(projectUri: string, emulator?: string) {
        const r = await this.workflow.emulatorCommand({ kind: 'screenshot', dir: path.join(FileUri.fsPath(projectUri), 'screenshots') },
            typeof emulator === 'string' ? emulator : undefined);
        return { ...r, screenshotUri: r.screenshot ? FileUri.create(r.screenshot).toString() : undefined };
    }
    async screenshotAllPlatforms(projectUri: string) {
        const r = await this.workflow.screenshotAllPlatforms(FileUri.fsPath(projectUri));
        return { ...r, fileUris: r.files?.map(f => FileUri.create(f).toString()) };
    }
    async downloadDataLog(projectUri: string, sessionId: number, emulator?: string) {
        const r = await this.workflow.emulatorCommand({ kind: 'dataLogDownload', sessionId: Number(sessionId), dir: path.join(FileUri.fsPath(projectUri), 'data-logging') },
            typeof emulator === 'string' ? emulator : undefined);
        return { ...r, fileUris: r.files?.map(f => FileUri.create(f).toString()) };
    }
    async pluginData(emulator?: string): Promise<PluginDataInfo> {
        const file = await ensurePluginFixtures();
        return { uri: FileUri.create(file).toString(), ...await this.workflow.pluginState(typeof emulator === 'string' ? emulator : undefined) };
    }
    setPluginReading(form: string, values: Record<string, string> | null, emulator?: string): Promise<OperationResult> {
        return this.workflow.setPluginReading(String(form), values && typeof values === 'object' ? values : null, typeof emulator === 'string' ? emulator : undefined);
    }
    resetPluginData(): Promise<OperationResult> { return this.result(() => resetPluginFixtures()); }
    async inspectPlugin(fileUri: string) {
        let plugin: PluginPackage | undefined;
        const r = await this.result(() => { plugin = inspectPluginFile(FileUri.fsPath(String(fileUri))); });
        return { ...r, plugin };
    }
    addPlugin(fileUri: string, sha256: string): Promise<OperationResult> { return this.result(() => addPlugin(FileUri.fsPath(String(fileUri)), String(sha256))); }
    installPlugin(uuid: string, emulator?: string): Promise<OperationResult> { return this.workflow.installPlugin(String(uuid), typeof emulator === 'string' ? emulator : undefined); }
    removeEmulatorPlugin(uuid: string, emulator?: string): Promise<OperationResult> { return this.workflow.removePluginFromEmulator(String(uuid), typeof emulator === 'string' ? emulator : undefined); }
    removePlugin(uuid: string): Promise<OperationResult> { return this.workflow.removeLoadedPlugin(String(uuid)); }
    restartEmulator(options?: DeployOptions): Promise<OperationResult> { return this.workflow.restart(deployOptions(options)); }
    resetEmulator(): Promise<OperationResult> { return this.workflow.resetEmulator(); }
    openAppConfig() { return this.workflow.openAppConfig(); }
    closeAppConfig(id: string, response?: string): Promise<OperationResult> { return this.workflow.closeAppConfig(id, response); }

    appSize(projectUri: string, justBuilt: boolean) { return this.workflow.appSize(FileUri.fsPath(projectUri), justBuilt === true); }
    async artifactStatus(projectUri: string) { return this.workflow.artifactStatus(FileUri.fsPath(projectUri)); }
    async exportPbw(projectUri: string, destinationUri: string, choice: ArtifactChoice): Promise<OperationResult> {
        const { project, diagnostic } = readProject(FileUri.fsPath(projectUri));
        return project ? exportPbw(project, FileUri.fsPath(destinationUri), choice, this.workflow.activeSdk) : { ok: false, diagnostics: [diagnostic!] };
    }
    async cancelBuild(): Promise<void> { this.workflow.cancelBuild(); }

    async getWatchState() { return this.watch.state; }
    checkWatchAccount() { return this.watch.checkAccount(); }
    async startWatchSignIn() { return this.windows.watchRefusal(this.window, 'signIn') ?? this.watch.startSignIn(); }
    finishWatchSignIn() { return this.watch.finishSignIn(); }
    async installOnWatch(projectUri: string, connection: WatchConnection, choice: ArtifactChoice, logs: boolean): Promise<WatchResult> {
        const refused = this.windows.watchRefusal(this.window, connection);
        if (refused) { return { ...refused, outcome: 'failed' }; }
        const { project, diagnostic } = readProject(FileUri.fsPath(projectUri));
        const { pbw, error } = project ? chosenArtifact(project, choice, this.workflow.activeSdk) : { error: diagnostic!.message };
        return pbw ? this.watch.install(pbw, connection, logs)
            : { ok: false, outcome: 'missingArtifact', diagnostics: [{ severity: 'error', message: `Nothing was installed. ${error}`, action: 'Build the project, then install again.' }] };
    }
    async readPbwFile(fileUri: string) {
        let file: PbwFile | undefined;
        const r = await this.result(async () => { file = await readPbwFile(FileUri.fsPath(String(fileUri))); });
        return { ...r, file };
    }
    async installPbwFile(fileUri: string, sha256: string, connection: WatchConnection, logs: boolean): Promise<WatchResult> {
        const refused = this.windows.watchRefusal(this.window, connection);
        return refused ? { ...refused, outcome: 'failed' } : this.watch.installFile(FileUri.fsPath(String(fileUri)), String(sha256), connection, logs === true);
    }
    async cancelWatch(): Promise<void> { this.watch.cancel(); }
    async startWatchLogs(connection: WatchConnection) { return this.windows.watchRefusal(this.window, connection) ?? this.watch.startLogs(connection); }
    async stopWatchLogs(): Promise<void> { this.watch.stopLogs(); }
    closeWindow(): Promise<void> { return this.windows.close(this.window); }

    protected async result(body: () => unknown): Promise<OperationResult> {
        try {
            await body();
            return { ok: true, diagnostics: [] };
        } catch (e) {
            return { ok: false, diagnostics: [{ severity: 'error', message: (e as Error).message }] };
        }
    }
}

/**
 * The RPC target of one connection. Every call waits for the window's id, which the window sends first on each
 * connection, so that a window whose connection dropped gets its own work back (WorkbenchWindows).
 */
function connectWindow(backend: PebbleSharedBackend, client: RpcProxy<PebbleWorkbenchClient>): object {
    let window: WorkbenchWindow<PebbleWorkbenchClient> | undefined;
    let closed = false;
    let ready!: (service: PebbleWorkbenchServiceImpl) => void;
    const service = new Promise<PebbleWorkbenchServiceImpl>(resolve => { ready = resolve; });
    client.onDidCloseConnection(() => {
        closed = true;
        if (window) { backend.windows.detach(window, client); }
    });
    const attachWindow = async (id: string): Promise<void> => {
        if (window || closed) { return; }
        if (typeof id !== 'string' || !/^[\w-]{8,64}$/.test(id)) { throw new Error('Unknown window.'); }
        window = backend.windows.attach(id, client);
        ready(new PebbleWorkbenchServiceImpl(backend, window));
    };
    return new Proxy({}, {
        get: (_target, key) => key === 'attachWindow' ? attachWindow : key === 'then' ? undefined : async (...args: unknown[]) => {
            const target = await service;
            return (Reflect.get(target, key, target) as (...a: unknown[]) => unknown).apply(target, args);
        },
    });
}

export default new ContainerModule((bind, _unbind, _isBound, rebind) => {
    bindPebbleExtensions(bind, rebind);
    bind(PebbleSharedBackend).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(PebbleSharedBackend);
    bind(PreferenceContribution).toConstantValue({ schema: pebblePreferenceSchema });
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler<PebbleWorkbenchClient>(PEBBLE_WORKBENCH_PATH, client => connectWindow(ctx.container.get(PebbleSharedBackend), client))
    ).inSingletonScope();
});
