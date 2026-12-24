import { inject, injectable } from '@theia/core/shared/inversify';
import { Emitter } from '@theia/core/lib/common/event';
import { isWindows } from '@theia/core/lib/common/os';
import { OutputChannelManager } from '@theia/output/lib/browser/output-channel';
import {
    CrashReport, Diagnostic, OutputChannelId, PLATFORM_IDS, PebbleProject, PebbleWorkbenchClient, Platform, PlatformSize, PluginDataInfo, RuntimeStatus, SetupEvent, VersionState, WatchState, WorkflowState
} from '../common/pebble-runtime-protocol.js';

export const OUTPUT_CHANNELS: Record<OutputChannelId, string> = { build: 'Pebble Build', logs: 'Pebble Logs', watch: 'Physical Watch Logs' };

/** Frontend state shared by the commands and the widget; also the RPC client for backend events. */
@injectable()
export class PebbleModel implements PebbleWorkbenchClient {
    @inject(OutputChannelManager)
    protected readonly outputs!: OutputChannelManager;

    protected readonly changed = new Emitter<void>();
    readonly onDidChange = this.changed.event;
    protected readonly output = new Emitter<string>();
    /** Pebble Build output as it arrives (the version dialog shows its end). */
    readonly onDidBuildOutput = this.output.event;
    protected readonly setup = new Emitter<SetupEvent>();
    /** Runtime Setup events from the backend, for the setup wizard. */
    readonly onDidSetupEvent = this.setup.event;

    protected readonly crash = new Emitter<CrashReport>();
    readonly onDidCrash = this.crash.event;

    /** Installed SDKs, pebble-tool and the project's targets. */
    versions: VersionState | undefined;

    runtime: RuntimeStatus | undefined;
    runtimeChecking = false;
    projectUri: string | undefined;
    project: PebbleProject | undefined;
    projectDiagnostic: Diagnostic | undefined;
    state: WorkflowState = { operation: 'none', emulatorRunning: false };
    /** Deployment to a physical watch; independent of `state`, which is the emulator's. */
    watch: WatchState = { phase: 'idle', logs: 'off', account: { state: 'unknown' } };
    lastDiagnostics: Diagnostic[] = [];
    /** What the last build takes on each watch; empty when not known. */
    appSize: PlatformSize[] = [];
    /** Emulator processes not attached to this session ("pid name"). */
    leftoverEmulator: string[] = [];
    /** Platform chosen for the next Run; undefined until a project is open. */
    selectedPlatform: Platform | undefined;
    pluginData: PluginDataInfo | undefined;
    /** True while the running app is being asked for its settings page. */
    appSettingsOpening = false;

    fire(): void { this.changed.fire(); }

    /** Why the running app's settings page cannot be opened, or undefined when it can. */
    get appSettingsUnavailable(): string | undefined {
        const { emulatorRunning, operation, app, device } = this.state;
        if (operation !== 'none') { return 'Wait until the current operation has finished.'; }
        if (!emulatorRunning) { return 'Run an app in the emulator first.'; }
        if (!app) { return 'The app\'s package.json has no valid "uuid".'; }
        if (app.configurable && device?.unavailable.settings) { return device.unavailable.settings; }
        return app.configurable ? undefined : `${app.name} has no settings page (no "configurable" in the capabilities in package.json).`;
    }

    /** Platforms offered for Run: the project's targets that the active SDK has (core's targetChips); without a project, all. */
    /** The tools run on this computer itself, so what is about WSL (Runtime Setup, choosing a runtime) does not apply. Known before the first check, too. */
    get nativeRuntime(): boolean { return this.runtime?.kind ? this.runtime.kind === 'native' : !isWindows; }

    get platforms(): Platform[] {
        const targets = this.project && this.versions?.targets;
        if (targets) { return PLATFORM_IDS.filter(p => targets.some(t => t.id === p && t.runnable)); }
        const declared = this.project?.targetPlatforms;
        return declared?.length ? PLATFORM_IDS.filter(p => declared.includes(p)) : [...PLATFORM_IDS];
    }

    /** Keeps the selection one of `platforms` (none when there is none); emery first, as the alpha's main target. */
    updatePlatformChoice(): void {
        const options = this.platforms;
        if (!this.selectedPlatform || !options.includes(this.selectedPlatform)) {
            this.selectedPlatform = options.includes('emery') ? 'emery' : options[0];
        }
    }

    onOutput(channel: OutputChannelId, text: string): void {
        this.outputs.getChannel(OUTPUT_CHANNELS[channel]).append(text);
        if (channel === 'build') { this.output.fire(text); }
    }

    onState(state: WorkflowState): void {
        this.state = state;
        this.fire();
    }

    onWatchState(state: WatchState): void {
        this.watch = state;
        this.fire();
    }

    onCrash(report: CrashReport): void {
        this.crash.fire(report);
    }

    onSetupEvent(event: SetupEvent): void {
        this.setup.fire(event);
    }

    showOutput(channel: OutputChannelId): void {
        this.outputs.getChannel(OUTPUT_CHANNELS[channel]).show({ preserveFocus: true });
    }
}
