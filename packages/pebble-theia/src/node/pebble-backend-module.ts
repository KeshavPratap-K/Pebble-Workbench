import { ContainerModule, inject, injectable } from '@theia/core/shared/inversify';
import { ConnectionHandler, RpcConnectionHandler } from '@theia/core/lib/common/messaging';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { EnvVariablesServer } from '@theia/core/lib/common/env-variables';
import { PreferenceContribution } from '@theia/core/lib/common/preferences/preference-schema';
import * as path from 'node:path';
import {
    SkillRoots, TARGET_LABEL, installSkills, skillRoots, skillStatus, uninstallSkill, ArtifactChoice, CheckReport, CheckRequest, DistributionList, PEBBLE_INSTALL_URL, PebbleWorkflow, RUNTIME, WatchConnection, WatchDeployment, WatchResult, adoptLegacyRuntime, applyRuntime, checkRuntime, chosenArtifact, clangdArguments, detectRuntime, exportAgentRuntime, listDistributions, loadRuntimeChoice, managedSetupCommand, saveRuntimeChoice, ensurePluginFixtures, exportPbw, readProject, resetPluginFixtures, terminalProfiles, addPlugin, inspectPluginFile, PluginPackage,
    AvailableVersions, VersionRequest, VersionState, VersionUpdates, availableVersions, changeVersion, checkUpdates, runtimeKey, targetChips, versionState, NewProjectOptions, ProjectKind,
    discoveryHost, loadValidation, originOf, readHostRecord, runtimeId, SetupPreflight,
    RecoveryAction, RuntimeSetup, SetupResult, SetupSnapshot, TX_RE, ArchiveInspection, ExistingList, ExistingRequest, ImportRequest, inspectArchive, DeployOptions, WindowButtons,
    OpenWindows, setupRunning
} from '@pebble-workbench/core';
import {
    EmulatorControl, RECOVERY_ACTIONS, RuntimeSetupInfo, OperationResult, PEBBLE_WORKBENCH_PATH, PebbleWorkbenchClient, PebbleWorkbenchService, Platform,
    PluginDataInfo, SkillId, SkillOverview, SkillRequest, SkillResult, SkillTargetId, WorkflowState
} from '../common/pebble-runtime-protocol.js';
import { pebblePreferenceSchema } from '../common/pebble-preferences.js';
import { bindPebbleExtensions } from './pebble-extensions-backend.js';

// Only the IDE follows the saved choice; core tests and scripts stay on Pebble-Dev.
applyRuntime(loadRuntimeChoice());
// With nothing saved, Pebble-Dev has always been used. Record it once, and only when its ownership is verified; nothing in WSL changes.
void adoptLegacyRuntime().catch(() => undefined);
// Terminals and the extension host (agent extensions) are started from this process and inherit what it is told here.
exportAgentRuntime();

/** Only the option the user can set: stopping an emulator this window did not start needs an explicit `true`. */
const deployOptions = (options?: DeployOptions): DeployOptions => ({ replaceForeign: options?.replaceForeign === true });

/** Thin adapter: URI conversion and client fan-out around the core workflow. */
@injectable()
class PebbleWorkbenchServiceImpl implements PebbleWorkbenchService, BackendApplicationContribution {
    @inject(EnvVariablesServer) protected readonly envVariables!: EnvVariablesServer;
    /** Skill changes run one after another: they share the record file. */
    protected skillQueue: Promise<unknown> = Promise.resolve();
    protected readonly clients = new Set<PebbleWorkbenchClient>();
    protected readonly windows = new OpenWindows<PebbleWorkbenchClient>();
    protected readonly workflow = new PebbleWorkflow({
        onOutput: (channel, text) => this.clients.forEach(c => c.onOutput(channel, text)),
        onState: state => this.clients.forEach(c => c.onState(state)),
    });
    protected readonly watch = new WatchDeployment({
        onOutput: (channel, text) => this.clients.forEach(c => c.onOutput(channel, text)),
        onWatchState: state => this.clients.forEach(c => c.onWatchState(state)),
    });
    /** Fresh runtime setup. Only its own `ready` (after validation and commit) changes the runtime in use. */
    protected readonly setup = new RuntimeSetup({
        onEvent: event => {
            this.clients.forEach(c => c.onSetupEvent(event));
            if (event.kind === 'state' && event.state === 'ready') {
                applyRuntime(loadRuntimeChoice());
                exportAgentRuntime();
                this.workflow.activeSdk = undefined;
            }
        },
    });

    setClient(client: PebbleWorkbenchClient | undefined): void {
        if (client) {
            this.clients.add(client);
            this.windows.add(client);
        }
    }
    getClient(): PebbleWorkbenchClient | undefined { return undefined; }
    removeClient(client: PebbleWorkbenchClient): void {
        this.clients.delete(client);
        this.windows.remove(client);
        // Nobody is left to answer an open settings page.
        const config = this.workflow.state.configSession;
        if (config && this.clients.size === 0) { void this.workflow.closeAppConfig(config); }
    }

    async detectRuntime() {
        const status = await detectRuntime();
        this.workflow.activeSdk = status.sdk;
        return status;
    }
    async terminalProfiles() { return terminalProfiles(); }

    async runtimeSetup(): Promise<RuntimeSetupInfo> {
        const saved = loadRuntimeChoice();
        const { managed, distribution, user } = RUNTIME;
        const record = readHostRecord(distribution, discoveryHost()).record;
        const stored = loadValidation(runtimeId({ distribution, user }));
        return {
            saved: !!saved.choice, error: saved.error, managed, distribution, user, managedCommand: managedSetupCommand().command, managedGuide: managedSetupCommand().guide, instructionsUrl: PEBBLE_INSTALL_URL,
            origin: originOf(managed || !!record, record),
            validation: stored ? { state: stored.ready ? 'ready' : 'failed', validatedAt: stored.validatedAt } : { state: 'not-checked' },
        };
    }
    setupPreflight(): Promise<SetupPreflight> { return this.setup.preflightInfo(); }
    listDistributions(): Promise<DistributionList> { return listDistributions(); }
    checkSetup(request: CheckRequest): Promise<CheckReport> { return checkRuntime(request); }
    async clangdArguments(defaults: string[]): Promise<string[] | undefined> {
        return RUNTIME.managed || RUNTIME.configError ? undefined : clangdArguments(defaults, RUNTIME);
    }
    protected async skillRoots(): Promise<SkillRoots> {
        const configDir = FileUri.fsPath(await this.envVariables.getConfigDirUri());
        // Set by the Electron entry script, for a checkout and for the installed app.
        const bundled = process.env.PEBBLE_WORKBENCH_SKILLS || path.join(process.cwd(), 'resources', 'skills');
        return skillRoots({ configDir, bundled });
    }
    protected skills<T>(body: (roots: SkillRoots) => Promise<T>): Promise<T> {
        const next = this.skillQueue.then(async () => body(await this.skillRoots()));
        this.skillQueue = next.catch(() => undefined);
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
        return this.workflow.state.operation !== 'none' || (this.workflow.state.emulators?.length ?? 0) > 0 || this.watch.state.phase !== 'idle' || this.watch.state.logs !== 'off'
            ? 'Stop the emulators and any running operation or watch log first.' : undefined;
    }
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
        const { sdk, tool, problems } = await checkUpdates();
        // Offline or unreadable: one log line, nothing shown.
        if (problems.length) { console.warn(`Update check in ${runtimeKey(RUNTIME)}: ${problems.join(' ')}`); }
        return { sdk, tool };
    }
    async changeVersion(request: VersionRequest): Promise<OperationResult> {
        if (this.watch.state.phase !== 'idle' || this.watch.state.logs !== 'off') {
            return { ok: false, diagnostics: [{ severity: 'error', message: 'A watch operation or watch log is running, so nothing was changed.', action: 'Stop it first.' }] };
        }
        const { action, version, runtime } = request ?? {} as VersionRequest;
        if (!['activate', 'install', 'remove', 'tool'].includes(action)) { return { ok: false, diagnostics: [{ severity: 'error', message: 'Unknown version change.' }] }; }
        const result = await this.workflow.versionChange((onOutput, signal) => changeVersion({ action, version: String(version), runtime: String(runtime) }, onOutput, signal));
        // Whatever happened, the rest of the backend goes by what is active now.
        await this.detectRuntime().catch(() => undefined);
        return result;
    }
    async cancelVersionChange(): Promise<void> { this.workflow.cancelVersionChange(); }
    /** The tool and the account they use are being replaced then. */
    protected changingVersions(): OperationResult | undefined {
        return this.workflow.state.operation === 'versions' ? { ok: false, diagnostics: [{ severity: 'error', message: 'Wait until the version change has finished.' }] } : undefined;
    }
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

    emulatorControl(control: EmulatorControl, emulator?: string, buttons?: WindowButtons): Promise<OperationResult> {
        const id = typeof emulator === 'string' ? emulator : undefined;
        return buttons ? buttons.command(control, id) : this.workflow.emulatorCommand(control, id);
    }
    /** Tracks the buttons one window holds down (see the connection handler). */
    windowButtons(): WindowButtons { return new WindowButtons(this.workflow); }
    async screenshot(projectUri: string, emulator?: string) {
        const r = await this.workflow.emulatorCommand({ kind: 'screenshot', dir: path.win32.join(FileUri.fsPath(projectUri), 'screenshots') },
            typeof emulator === 'string' ? emulator : undefined);
        return { ...r, screenshotUri: r.screenshot ? FileUri.create(r.screenshot).toString() : undefined };
    }
    async screenshotAllPlatforms(projectUri: string) {
        const r = await this.workflow.screenshotAllPlatforms(FileUri.fsPath(projectUri));
        return { ...r, fileUris: r.files?.map(f => FileUri.create(f).toString()) };
    }
    async downloadDataLog(projectUri: string, sessionId: number, emulator?: string) {
        const r = await this.workflow.emulatorCommand({ kind: 'dataLogDownload', sessionId: Number(sessionId), dir: path.win32.join(FileUri.fsPath(projectUri), 'data-logging') },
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

    async artifactStatus(projectUri: string) { return this.workflow.artifactStatus(FileUri.fsPath(projectUri)); }
    async exportPbw(projectUri: string, destinationUri: string, choice: ArtifactChoice): Promise<OperationResult> {
        const { project, diagnostic } = readProject(FileUri.fsPath(projectUri));
        return project ? exportPbw(project, FileUri.fsPath(destinationUri), choice, this.workflow.activeSdk) : { ok: false, diagnostics: [diagnostic!] };
    }
    async cancelBuild(): Promise<void> { this.workflow.cancelBuild(); }

    async getWatchState() { return this.watch.state; }
    checkWatchAccount() { return this.watch.checkAccount(); }
    async startWatchSignIn() { return this.changingVersions() ?? this.watch.startSignIn(); }
    finishWatchSignIn() { return this.watch.finishSignIn(); }
    async installOnWatch(projectUri: string, connection: WatchConnection, choice: ArtifactChoice, logs: boolean): Promise<WatchResult> {
        const changing = this.changingVersions();
        if (changing) { return { ...changing, outcome: 'failed' }; }
        const { project, diagnostic } = readProject(FileUri.fsPath(projectUri));
        const { pbw, error } = project ? chosenArtifact(project, choice, this.workflow.activeSdk) : { error: diagnostic!.message };
        return pbw ? this.watch.install(pbw, connection, logs)
            : { ok: false, outcome: 'missingArtifact', diagnostics: [{ severity: 'error', message: `Nothing was installed. ${error}`, action: 'Build the project, then install again.' }] };
    }
    async cancelWatch(): Promise<void> { this.watch.cancel(); }
    async startWatchLogs(connection: WatchConnection) { return this.changingVersions() ?? this.watch.startLogs(connection); }
    async stopWatchLogs(): Promise<void> { this.watch.stopLogs(); }
    /** `client` is the closing window (see the connection handler); without one, every window is taken as closing. */
    async closeWindow(client?: PebbleWorkbenchClient): Promise<void> {
        if (client && !this.windows.closing(client)) { return; }
        await Promise.all([this.workflow.stopAll().catch(() => undefined), this.watch.dispose()]);
    }

    protected async result(body: () => unknown): Promise<OperationResult> {
        try {
            await body();
            return { ok: true, diagnostics: [] };
        } catch (e) {
            return { ok: false, diagnostics: [{ severity: 'error', message: (e as Error).message }] };
        }
    }

    async onStop(): Promise<void> {
        // Fallback for a graceful backend shutdown (5 s budget in 1.77). On Windows the Electron main
        // process terminates the backend on quit without calling this; there the frontend's
        // onWillShutDown listener stops the emulator first (pebble-electron-module).
        // A running setup is asked to stop; whatever it cannot roll back in time is reported by its journal at the next start.
        const running = this.setup.snapshot();
        if (setupRunning(running)) { this.setup.cancel(running.transactionId!); }
        await Promise.all([this.workflow.dispose(), this.watch.dispose()]);
    }

    /** Required by RpcServer. The shared workflow outlives connections and is ended in onStop. */
    dispose(): void { }
}

export default new ContainerModule((bind, _unbind, _isBound, rebind) => {
    bindPebbleExtensions(bind, rebind);
    bind(PebbleWorkbenchServiceImpl).toSelf().inSingletonScope();
    bind(PebbleWorkbenchService).toService(PebbleWorkbenchServiceImpl);
    bind(BackendApplicationContribution).toService(PebbleWorkbenchServiceImpl);
    bind(PreferenceContribution).toConstantValue({ schema: pebblePreferenceSchema });
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler<PebbleWorkbenchClient>(PEBBLE_WORKBENCH_PATH, client => {
            const server = ctx.container.get(PebbleWorkbenchServiceImpl);
            server.setClient(client);
            // The watch buttons this window holds are let go when it disconnects: a closed window sends no release.
            const buttons = server.windowButtons();
            client.onDidCloseConnection(() => {
                server.removeClient(client);
                void buttons.releaseAll();
            });
            // The shared service, with this window's button presses and its closing known.
            return new Proxy(server, {
                get: (target, key) => key === 'emulatorControl' ? (control: EmulatorControl, emulator?: string) => target.emulatorControl(control, emulator, buttons)
                    : key === 'closeWindow' ? () => target.closeWindow(client)
                        : Reflect.get(target, key, target),
            });
        })
    ).inSingletonScope();
});
