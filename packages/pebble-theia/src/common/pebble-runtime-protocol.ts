import type { RpcServer } from '@theia/core/lib/common/messaging';
import type {
    AppConfigPage, CrashReport, SkillId, SkillRequest, SkillResult, SkillStatus, SkillTargetId, ArtifactChoice, ArtifactStatus, PbwFile, PlatformSize, CheckFix, CheckReport, CheckRequest, CheckRow, DistributionList, DeployOptions, Diagnostic, EmulatorCommand, OperationResult, PebbleProject, Platform, RuntimeStatus, TerminalProfileSpec,
    WatchAccount, WatchButton, WatchConnection, WatchResult, WatchState, WorkflowState, EmulatorPlugin, LoadedPlugin, PluginField, PluginForm, PluginPackage, PluginState,
    AvailableVersions, TargetChip, VersionRequest, VersionState, VersionUpdates, NewProjectOptions, ProjectKind,
    CleanupReport, InterruptedSetup, RecoveryAction, SetupEvent, SetupFailure, SetupFallback, SetupResult, SetupSnapshot, SetupState, StageView,
    ArchiveInspection, ArchiveSummary, ExistingList, ExistingRequest, ExistingSummary, ImportRequest, SetupMode, SetupNeeds, SetupPreflight, PreflightCheck, RuntimeOrigin, ClangdSettings, RuntimeKind
} from '@pebble-workbench/core';

export type { CleanupReport, InterruptedSetup, RecoveryAction, SetupEvent, SetupFailure, SetupFallback, SetupResult, SetupSnapshot, SetupState, StageView,
    ArchiveInspection, ArchiveSummary, ExistingList, ExistingRequest, ExistingSummary, ImportRequest, SetupMode, SetupNeeds, SetupPreflight, PreflightCheck, RuntimeOrigin };
/** The recovery actions the backend accepts (also checked there). */
export const RECOVERY_ACTIONS: readonly RecoveryAction[] = ['clean-up', 'clean-up-and-restart', 'finish'];

export type { EmulatorPlugin, LoadedPlugin, PluginField, PluginForm, PluginPackage };
export type { AvailableVersions, TargetChip, VersionRequest, VersionState, VersionUpdates };
export type { NewProjectOptions, ProjectKind };

export interface RuntimeSetupInfo {
    /** A valid choice is saved. */
    saved: boolean;
    /** Why the saved file cannot be used. */
    error?: string;
    /** The runtime in use: in a WSL distribution, or this computer itself (native). */
    kind: RuntimeKind;
    managed: boolean;
    distribution: string;
    user: string;
    instructionsUrl: string;
    /** Where the runtime came from, from its host record (existing: a distribution that is not Workbench's). */
    origin: RuntimeOrigin;
    /** The result stored by the last setup that validated it; the read-only checks of Revalidate do not change it. */
    validation: { state: 'ready' | 'failed' | 'not-checked'; validatedAt?: string };
}

export type { CheckFix, CheckReport, CheckRequest, CheckRow, DistributionList };

export const PEBBLE_WORKBENCH_PATH = '/services/pebble-workbench';
export const PebbleWorkbenchService = Symbol('PebbleWorkbenchService');

export type OutputChannelId = 'build' | 'logs' | 'watch';

/** Platforms in pebble-tool's order (duplicated here so the frontend bundle does not import core). */
export const PLATFORM_IDS: readonly Platform[] = ['aplite', 'basalt', 'chalk', 'diorite', 'emery', 'flint', 'gabbro'];
/** Emulators that run the old 4.3 firmware (also in core's device.ts, for the same reason). */
export const FROZEN_PLATFORMS: readonly Platform[] = ['aplite', 'basalt', 'chalk', 'diorite'];

/** Sensor limits (also in core's device.ts, which checks them again; for the same reason). */
export const ACCEL_LIMIT = 1000;
/** A watch lying flat, face up: what a new emulator reports. */
export const ACCEL_REST = { x: 0, y: 0, z: -1000 };
export const HEART_RATE_RANGE = { min: 40, max: 200 };
export const HEART_RATE_PLATFORMS: readonly Platform[] = ['emery'];
export const HEALTH_PLATFORMS: readonly Platform[] = ['emery', 'flint', 'gabbro'];
export const STEPS_MAX = 100_000;
export const SLEEP_MAX_MINUTES = 24 * 60;
export const DISTANCE_MAX_METERS = 1_000_000;
export const CALORIES_MAX = 100_000;
/** Text sizes, with the labels the watch's Settings uses. Only emery and gabbro have Extra large, and neither has Small. */
export const CONTENT_SIZES = [['small', 'Small'], ['medium', 'Medium'], ['large', 'Large'], ['x-large', 'Extra large']] as const;
export const contentSizeOffered = (size: typeof CONTENT_SIZES[number][0], platform: Platform): boolean =>
    platform === 'emery' || platform === 'gabbro' ? size !== 'small' : size !== 'x-large';
/** Phone tab (phone.ts): pin layouts that pypkjs knows, with the panel's names; limits of the forms. */
export const PIN_LAYOUTS = [['genericPin', 'Generic'], ['calendarPin', 'Calendar'], ['sportsPin', 'Sports'], ['weatherPin', 'Weather']] as const;
export const PIN_REMINDERS_MAX = 3;
export const NOTIFICATION_ACTIONS_MAX = 3;
export const APP_MESSAGE_TYPES = ['int', 'uint', 'string', 'bytes'] as const;
/** Sensors tab, Voice (voice.ts): dictation errors with the panel's names, limits of the microphone input; the emulators with a microphone for apps (device.ts). */
export const DICTATION_ERRORS = [['connectivity', 'No connection'], ['disabled', 'Dictation disabled'], ['no-speech-detected', 'No speech']] as const;
export const DICTATION_TEXT_MAX = 256;
export const MIC_TONE_RANGE = { min: 20, max: 8000 } as const;
export const MIC_DURATION_MAX = 3600;
export const MIC_PLATFORMS: readonly Platform[] = ['emery', 'flint', 'gabbro'];

/** Backend-to-frontend notifications. */
export interface PebbleWorkbenchClient {
    onOutput(channel: OutputChannelId, text: string): void;
    onState(state: WorkflowState): void;
    onWatchState(state: WatchState): void;
    /** An app crashed (core's crash.ts); its lines are in the output already. */
    onCrash(report: CrashReport): void;
    /** Runtime Setup progress (fresh mode): ordered by `seq`; events of another transaction id are stale. */
    onSetupEvent(event: SetupEvent): void;
}

/** Emulator controls the frontend can send (the screenshot folder is chosen by the backend). */
export type EmulatorControl = Exclude<EmulatorCommand, { kind: 'screenshot' | 'dataLogDownload' }>;

export interface PluginDataInfo extends PluginState {
    /** File URI of the plugin data (pypkjs fixtures) file. */
    uri: string;
}

/**
 * Frontend-to-backend RPC surface. The backend only converts URIs to Windows paths and delegates to
 * @pebble-workbench/core. Project arguments are file URIs (workspace roots). Builds, emulators, logs and the
 * watch deployment are this window's own; what another window does is only seen in a refusal.
 */
export interface PebbleWorkbenchService extends RpcServer<PebbleWorkbenchClient> {
    /** The first call on every connection: the id of this page load. The other calls wait for it. */
    attachWindow(id: string): Promise<void>;
    detectRuntime(): Promise<RuntimeStatus>;
    terminalProfiles(): Promise<TerminalProfileSpec[]>;
    // Runtime Setup (core's runtime-check.ts and runtime-config.ts).
    runtimeSetup(): Promise<RuntimeSetupInfo>;
    listDistributions(): Promise<DistributionList>;
    checkSetup(request: CheckRequest): Promise<CheckReport>;
    useRuntime(request: CheckRequest): Promise<OperationResult>;
    // Runtime Setup, fresh provisioning (core's runtime-setup.ts). The backend owns the state and decides Ready;
    // these take no names or paths: the distribution is the managed one, the folders are the runtime root's.
    /** Windows and WSL status, the free space and the estimates for a fresh setup; reads only, safe to repeat. */
    setupPreflight(): Promise<SetupPreflight>;
    /** The running, interrupted or last setup; changes nothing. */
    setupState(): Promise<SetupSnapshot>;
    /** Starts a new fresh setup; progress arrives through onSetupEvent. Refused while anything of the runtime is running. */
    startFreshSetup(): Promise<SetupResult>;
    /** Local archive import, step 1: size, SHA-256, format and whether the file can be used. Reads the file only; runs nothing. */
    inspectArchive(file: string): Promise<ArchiveInspection>;
    /** Local archive import, step 2: needs the digest the user was shown and the trust consent; a distribution that exists is never replaced. */
    startImportSetup(request: ImportRequest): Promise<SetupResult>;
    /** Existing distribution mode, step 1: every distribution with whether it can be chosen, and why not. Reads the registry only. */
    listExistingDistros(): Promise<ExistingList>;
    /** Existing distribution mode, step 2: checks it read only; installs, configures or stops nothing in it. */
    startExistingSetup(request: ExistingRequest): Promise<SetupResult>;
    /** Cancels that transaction; what it created is rolled back after its identity is verified. */
    cancelSetup(transactionId: string): Promise<SetupResult>;
    /** Cleans up an interrupted or failed setup (optionally starting again), or finishes one that passed validation. */
    recoverSetup(action: RecoveryAction, transactionId?: string): Promise<SetupResult>;
    /** clangd's settings for the runtime in use, from the app's default clangd.arguments; undefined for Pebble-Dev. */
    clangdSettings(defaults: string[]): Promise<ClangdSettings | undefined>;
    // Pebble skills for agents (core's skills.ts), shown in the AI panel. Only installing the pinned watchface skill downloads.
    skillOverview(): Promise<SkillOverview>;
    /** Writes exactly what is asked for; call it only after the user confirmed. */
    installSkills(requests: SkillRequest[]): Promise<SkillResult[]>;
    uninstallSkill(id: SkillId, target: SkillTargetId, removeModified: boolean): Promise<SkillResult>;
    readProject(projectUri: string): Promise<{ project?: PebbleProject; diagnostic?: Diagnostic }>;
    // SDK and pebble-tool versions (core's versions.ts).
    /** The project's targets and, with `probe` (the runtime passed its check), the installed versions. Reads only. */
    versionState(projectUri: string | undefined, probe: boolean): Promise<VersionState>;
    /** Asks `pebble sdk list` and PyPI; only on the user's request. */
    availableVersions(): Promise<AvailableVersions>;
    /** The startup check (once per window, in the background): a newer stable SDK or pebble-tool. Reads only; offline is logged, not reported. */
    checkUpdates(): Promise<VersionUpdates>;
    /** Call only after the user confirmed. Refused while anything of the runtime is running. */
    changeVersion(request: VersionRequest): Promise<OperationResult>;
    cancelVersionChange(): Promise<void>;
    /** compile_commands.json for clangd, for this platform. Runs the project's wscript: call only for a trusted folder. */
    refreshCppContext(projectUri: string, platform: Platform): Promise<OperationResult>;
    /** Creates a project, package or plugin with pebble-tool's template; core validates every argument. */
    createProject(parentUri: string, name: string, kind: ProjectKind, options: NewProjectOptions): Promise<OperationResult & { projectUri?: string }>;
    build(projectUri: string): Promise<OperationResult>;
    /**
     * Builds and installs into the emulator of `platform`. One of that platform that this window did not start is
     * stopped only with `replaceForeign`; without it the result has `foreignEmulator` (ask, then call again).
     */
    run(projectUri: string, platform: Platform, options?: DeployOptions): Promise<OperationResult>;
    clean(projectUri: string): Promise<OperationResult>;
    /** Cancels the foreground operation and stops the emulator it was starting, else the one the panel shows. */
    stop(): Promise<OperationResult>;
    /** Stops every emulator of this window (before a runtime or version change). */
    stopAll(): Promise<OperationResult>;
    /**
     * This window is closing or reloading: stops its operation and emulators and ends its watch session
     * (sign-in, installation, logs). Other windows are not touched.
     */
    closeWindow(): Promise<void>;
    /** What another window does or runs, as a sentence, before a change that needs all of them idle. */
    busyElsewhere(): Promise<string | undefined>;
    /** The work of another window (not its emulators or logs) that quitting the app would interrupt, as a sentence. */
    unfinishedElsewhere(): Promise<string | undefined>;
    /** Shows this running emulator in the panel; nothing restarts. */
    selectEmulator(id: string): Promise<OperationResult>;
    /** Starts an emulator of `platform` beside the running ones, without an app, and shows it. */
    startEmulator(platform: Platform, options?: DeployOptions): Promise<OperationResult>;
    /** Stops only this emulator. */
    stopEmulator(id: string): Promise<OperationResult>;
    getState(): Promise<WorkflowState>;
    /** Emulator processes that no window started ("pid name"), e.g. left by an earlier session. */
    findLeftoverEmulator(): Promise<string[]>;
    /** To the emulator with id `emulator` (WorkflowState.activeEmulator when it was sent), else the one shown now. */
    emulatorControl(control: EmulatorControl, emulator?: string): Promise<OperationResult>;
    /** Saves a PNG of that emulator (else the one shown) into <project>/screenshots; returns its file URI in `screenshotUri`. */
    screenshot(projectUri: string, emulator?: string): Promise<OperationResult & { screenshotUri?: string }>;
    /** Screenshots of the built app on every platform it targets, into <project>/screenshots, while no emulator runs (pebble-tool starts and stops one of each). */
    screenshotAllPlatforms(projectUri: string): Promise<OperationResult & { fileUris?: string[] }>;
    /** Downloads one data logging session of that emulator into a new file in <project>/data-logging; its file URI in `fileUris`. */
    downloadDataLog(projectUri: string, sessionId: number, emulator?: string): Promise<OperationResult & { fileUris?: string[] }>;
    // Plugins (core's plugin-forms.ts and plugin-library.ts). `emulator` is the one the panel shows when the user acts.
    pluginData(emulator?: string): Promise<PluginDataInfo>;
    /** Replaces a built-in plugin's test readings (null: none at all) on that emulator, or in the file when none runs. */
    setPluginReading(form: string, values: Record<string, string> | null, emulator?: string): Promise<OperationResult>;
    resetPluginData(): Promise<OperationResult>;
    /** Reads a third-party plugin bundle for the user to review; nothing is kept or run. */
    inspectPlugin(fileUri: string): Promise<OperationResult & { plugin?: PluginPackage }>;
    /** Keeps a copy of the reviewed bundle (same SHA-256). Call only after the user agreed. */
    addPlugin(fileUri: string, sha256: string): Promise<OperationResult>;
    installPlugin(uuid: string, emulator?: string): Promise<OperationResult>;
    removeEmulatorPlugin(uuid: string, emulator?: string): Promise<OperationResult>;
    /** Off every emulator and out of Workbench. */
    removePlugin(uuid: string): Promise<OperationResult>;
    /** A new emulator of the running platform, with the last installed app and without a build. */
    restartEmulator(options?: DeployOptions): Promise<OperationResult>;
    resetEmulator(): Promise<OperationResult>;
    /** Asks the running app for its phone-side settings page; its answer goes to closeAppConfig. */
    openAppConfig(): Promise<OperationResult & { config?: AppConfigPage }>;
    /** Delivers what the page returned, or a cancel when there is no response. */
    closeAppConfig(id: string, response?: string): Promise<OperationResult>;

    /** The project's .pbw and whether it matches the sources on disk (unsaved editors are the frontend's business). */
    artifactStatus(projectUri: string): Promise<ArtifactStatus>;
    /** How much of each watch the last build takes; empty when not known. `justBuilt`: a build of this window has just ended. */
    appSize(projectUri: string, justBuilt: boolean): Promise<PlatformSize[]>;
    exportPbw(projectUri: string, destinationUri: string, choice: ArtifactChoice): Promise<OperationResult>;
    /** Cancels a build and nothing else; the emulator keeps running. */
    cancelBuild(): Promise<void>;

    // A physical watch through the phone's Developer Connection (core's watch.ts).
    getWatchState(): Promise<WatchState>;
    checkWatchAccount(): Promise<WatchAccount>;
    /** Starts `pebble login`; the caller opens `url` in the system browser. finishWatchSignIn tells the result. */
    startWatchSignIn(): Promise<OperationResult & { url?: string }>;
    finishWatchSignIn(): Promise<OperationResult>;
    installOnWatch(projectUri: string, connection: WatchConnection, choice: ArtifactChoice, logs: boolean): Promise<WatchResult>;
    /** Reads and checks a .pbw that the user chose, anywhere on the computer; `file` only when it can be installed on a watch. */
    readPbwFile(fileUri: string): Promise<OperationResult & { file?: PbwFile }>;
    /** Installs that file if it is still the one with this SHA-256. It needs no project. */
    installPbwFile(fileUri: string, sha256: string, connection: WatchConnection, logs: boolean): Promise<WatchResult>;
    /** Cancels a sign-in or an installation. */
    cancelWatch(): Promise<void>;
    startWatchLogs(connection: WatchConnection): Promise<OperationResult>;
    stopWatchLogs(): Promise<void>;
}

export type {
    ArtifactChoice, ArtifactStatus, PbwFile, PlatformSize, WatchAccount, WatchConnection, WatchResult, WatchState
};
export type { SkillId, SkillRequest, SkillResult, SkillStatus, SkillTargetId };
export interface SkillOverview {
    skills: SkillStatus[];
    targets: Record<SkillTargetId, { label: string; path: string }>;
}
export type { CrashReport, DeployOptions, Diagnostic, OperationResult, PebbleProject, Platform, RuntimeStatus, TerminalProfileSpec, WatchButton, WorkflowState };
