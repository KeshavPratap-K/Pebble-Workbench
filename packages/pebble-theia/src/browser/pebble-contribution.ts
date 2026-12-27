import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { AbstractViewContribution, FrontendApplicationContribution, OpenerService, StatusBar, StatusBarAlignment, open } from '@theia/core/lib/browser';
import { Command, CommandRegistry, CommandService } from '@theia/core/lib/common/command';
import { MAIN_MENU_BAR, MenuModelRegistry } from '@theia/core/lib/common/menu';
import { CommonMenus } from '@theia/core/lib/browser/common-menus';
import { MessageService } from '@theia/core/lib/common/message-service';
import { isWindows } from '@theia/core/lib/common/os';
import URI from '@theia/core/lib/common/uri';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { Diagnostic, DiagnosticSeverity } from '@theia/core/shared/vscode-languageserver-protocol';
import { ProblemManager } from '@theia/markers/lib/browser/problem/problem-manager';
import { FrontendApplicationStateService } from '@theia/core/lib/browser/frontend-application-state';
import { WorkspaceService } from '@theia/workspace/lib/browser/workspace-service';
import { WorkspaceTrustService } from '@theia/workspace/lib/browser/workspace-trust-service';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { emulatorKind } from '@pebble-workbench/core/lib/notification-kinds';
import { CrashReport, Diagnostic as PebbleDiagnostic, OperationResult, OutputChannelId, PebbleProject, PebbleWorkbenchService, Platform, ProjectKind } from '../common/pebble-runtime-protocol.js';
import { PebbleVersions } from './pebble-versions.js';
import { askBeforeReplacing } from './pebble-foreign-emulator.js';
import { confirmAction } from './pebble-dialog.js';
import { OPEN_FILE_QUERY } from '../common/window-protocol.js';
import { ClipboardService } from '@theia/core/lib/browser/clipboard-service';
import { WindowService } from '@theia/core/lib/browser/window/window-service';
import { PebbleEnvironment } from './pebble-environment.js';
import { PebbleModel } from './pebble-model.js';
import { PebbleNewProject } from './pebble-new-project.js';
import { PebbleNotificationManager, SAVED, about } from './pebble-notifications.js';
import { RuntimeSetupController } from './pebble-setup-controller.js';
import { PebbleWidget } from './pebble-widget.js';
import { PEBBLE_ENVIRONMENT_MENU, PEBBLE_MORE_MENU, PEBBLE_PLATFORM_MENU, PEBBLE_PROJECT_MENU } from './pebble-toolbar.js';
import { PLATFORM_SPECS } from '../common/platforms.js';
import { SHOW_IN_FOLDER, ScreenshotActions } from '../common/screenshot-protocol.js';

/** The terminal in the environment's menu: disabled until the checks say that the distribution and the user are right. No label, so not in the Command Palette. */
const ENVIRONMENT_TERMINAL: Command = { id: 'pebble.environmentTerminal' };

export namespace PebbleCommands {
    const category = 'Pebble';
    export const NEW_PROJECT: Command = { id: 'pebble.newProject', category, label: 'New Project...' };
    export const NEW_PACKAGE: Command = { id: 'pebble.newPackage', category, label: 'New Package...' };
    export const NEW_PLUGIN: Command = { id: 'pebble.newPlugin', category, label: 'New Plugin...' };
    export const BUILD: Command = { id: 'pebble.build', category, label: 'Build Project' };
    export const RUN: Command = { id: 'pebble.run', category, label: 'Run in Emulator' };
    export const CLEAN: Command = { id: 'pebble.clean', category, label: 'Clean' };
    export const STOP: Command = { id: 'pebble.stop', category, label: 'Stop' };
    export const CHECK_RUNTIME: Command = { id: 'pebble.checkRuntime', category, label: 'Check Runtime' };
    export const SHOW_EMULATOR: Command = { id: 'pebble.showEmulator', category, label: 'Show Emulator' };
    export const SCREENSHOT: Command = { id: 'pebble.screenshot', category, label: 'Take Screenshot' };
    /** Registered by pebble-emulator-contribution: starts and stops. */
    export const RECORD: Command = { id: 'pebble.recordScreen', category, label: 'Record Screen as GIF' };
    export const SCREENSHOT_ALL: Command = { id: 'pebble.screenshotAllPlatforms', category, label: 'Screenshots of Every Platform' };
    export const SHOW_LOGS: Command = { id: 'pebble.showLogs', category, label: 'Show Pebble Logs' };
    export const EDIT_PLUGIN_DATA: Command = { id: 'pebble.editPluginData', category, label: 'Edit Plugin Data' };
    export const RESET_PLUGIN_DATA: Command = { id: 'pebble.resetPluginData', category, label: 'Reset Plugin Data' };
    export const MANAGE_VERSIONS: Command = { id: 'pebble.manageVersions', category, label: 'SDK and pebble-tool Versions...' };
    export const RUNTIME_SETUP: Command = { id: 'pebble.runtimeSetup', category, label: 'Runtime Setup...' };
    export const RESTART_EMULATOR: Command = { id: 'pebble.restartEmulator', category, label: 'Restart Emulator' };
    export const RESET_EMULATOR: Command = { id: 'pebble.resetEmulator', category, label: 'Reset Emulator...' };
    /** Registered by electron-browser/pebble-app-settings. */
    export const APP_SETTINGS: Command = { id: 'pebble.appSettings', category, label: 'App / Watchface Settings...' };
    /** Registered by electron-browser/pebble-deploy. */
    export const EXPORT_PBW: Command = { id: 'pebble.exportPbw', category, label: 'Export PBW...' };
    export const INSTALL_ON_WATCH: Command = { id: 'pebble.installOnWatch', category, label: 'Install on Watch...' };
    export const INSTALL_PBW_FILE: Command = { id: 'pebble.installPbwFile', category, label: 'Install PBW File...' };
    export const START_WATCH_LOGS: Command = { id: 'pebble.startWatchLogs', category, label: 'Start Physical Watch Logs' };
    export const STOP_WATCH_LOGS: Command = { id: 'pebble.stopWatchLogs', category, label: 'Stop Physical Watch Logs' };
    export const OPEN_CLOUDPEBBLE: Command = { id: 'pebble.openCloudPebble', category, label: 'Open CloudPebble in Browser' };
    export const OPEN_FOLDER = 'workspace:openFolder';
}

const BUILD_MARKER_OWNER = 'pebble-build';
const PEBBLE_MENU = [...MAIN_MENU_BAR, '8_pebble'];

@injectable()
export class PebbleContribution extends AbstractViewContribution<PebbleWidget> implements FrontendApplicationContribution {
    @inject(PebbleWorkbenchService) protected readonly service!: PebbleWorkbenchService;
    @inject(PebbleModel) protected readonly model!: PebbleModel;
    @inject(PebbleNewProject) protected readonly newProjectDialog!: PebbleNewProject;
    @inject(WorkspaceService) protected readonly workspace!: WorkspaceService;
    @inject(WorkspaceTrustService) protected readonly trust!: WorkspaceTrustService;
    @inject(MessageService) protected readonly messages!: MessageService;
    @inject(PebbleNotificationManager) protected readonly notifications!: PebbleNotificationManager;
    @inject(ScreenshotActions) @optional() protected readonly screenshots?: ScreenshotActions;
    @inject(CommandService) protected readonly commandService!: CommandService;
    @inject(OpenerService) protected readonly opener!: OpenerService;
    @inject(WindowService) protected readonly windowService!: WindowService;
    @inject(ClipboardService) protected readonly clipboard!: ClipboardService;
    @inject(PebbleEnvironment) protected readonly environment!: PebbleEnvironment;
    @inject(PebbleVersions) protected readonly versionControl!: PebbleVersions;
    @inject(FileService) protected readonly files!: FileService;
    @inject(RuntimeSetupController) protected readonly setupController!: RuntimeSetupController;
    @inject(StatusBar) protected readonly statusBar!: StatusBar;

    @inject(ProblemManager) protected readonly problems!: ProblemManager;
    @inject(FrontendApplicationStateService) protected readonly appState!: FrontendApplicationStateService;

    protected runtimeCheck: Promise<boolean> | undefined;
    /** Files that currently carry build markers (owner BUILD_MARKER_OWNER). */
    protected markedFiles: URI[] = [];

    /**
     * Shows the compiler diagnostics of the last build in Theia's Problems view and editors, next
     * to clangd's live diagnostics. A result without `problems` (for example a refused run) leaves
     * the markers as they are; an empty list clears them.
     */
    protected updateBuildMarkers(result: OperationResult): void {
        if (!result.problems) { return; }
        this.markedFiles.forEach(uri => this.problems.setMarkers(uri, BUILD_MARKER_OWNER, []));
        const byFile = new Map<string, Diagnostic[]>();
        for (const p of result.problems) {
            const start = { line: p.line - 1, character: Math.max(0, p.column - 1) };
            const severity = p.severity === 'error' ? DiagnosticSeverity.Error : p.severity === 'warning' ? DiagnosticSeverity.Warning : DiagnosticSeverity.Information;
            const list = byFile.get(p.file) ?? [];
            list.push({ range: { start, end: start }, severity, message: p.message, source: 'pebble build' });
            byFile.set(p.file, list);
        }
        this.markedFiles = [...byFile.keys()].map(f => FileUri.create(f));
        this.markedFiles.forEach((uri, i) => this.problems.setMarkers(uri, BUILD_MARKER_OWNER, [...byFile.values()][i]));
    }

    constructor() {
        super({
            widgetId: PebbleWidget.ID,
            widgetName: PebbleWidget.LABEL,
            defaultWidgetOptions: { area: 'right' },
            toggleCommandId: 'pebble.view.toggle',
        });
    }

    async initializeLayout(): Promise<void> {
        await this.openView({ reveal: true });
    }

    /** A file given on the command line (see OPEN_FILE_QUERY): opened once; a reload does not open it again. */
    protected async openFileArgument(): Promise<void> {
        const url = new URL(window.location.href);
        const file = url.searchParams.get(OPEN_FILE_QUERY);
        if (!file) { return; }
        url.searchParams.delete(OPEN_FILE_QUERY);
        window.history.replaceState(window.history.state, '', url.toString());
        await open(this.opener, FileUri.create(file)).catch(e => this.messages.error(`${file} could not be opened: ${(e as Error).message}`));
    }

    onStart(): void {
        // initializeLayout runs only without a saved layout; make sure the Pebble panel exists
        // after a restored layout too (for example one saved by an older version), without focusing it.
        void this.appState.reachedState('ready').then(() => this.openView({ activate: false, reveal: false }));
        void this.appState.reachedState('ready').then(() => this.openFileArgument());
        this.runtimeCheck = this.checkRuntime(false);
        // Without a ready runtime the IDE stays editable; this entry is the persistent, non-blocking way into the wizard.
        this.model.onDidChange(() => this.updateSetupStatus());
        this.setupController.onDidChange(() => this.updateSetupStatus());
        this.workspace.onWorkspaceChanged(() => this.refreshProject());
        // Targets follow package.json, also when another program writes it.
        this.files.onDidFilesChange(e => {
            const root = this.model.projectUri;
            if (!root || !e.contains(new URI(root).resolve('package.json'))) { return; }
            window.clearTimeout(this.manifestTimer);
            this.manifestTimer = window.setTimeout(() => this.refreshProject(), 300);
        });
        // A started or restarted emulator is a new one: what was wrong with the one before is over.
        let known: string[] = [];
        this.model.onDidChange(() => {
            const now = this.model.state.emulators ?? [];
            now.filter(e => !known.includes(e.id)).forEach(e => this.notifications.clearKind(emulatorKind(e.platform)));
            known = now.map(e => e.id);
        });
        this.model.onDidCrash(report => void this.crashed(report));
        void this.refreshProject();
        this.model.onDidChange(() => this.refreshCppContext());
        this.model.onDidChange(() => this.refreshAppSize());
        this.trust.onDidChangeWorkspaceTrust(trusted => { if (trusted) { this.notifications.clearKind('trust'); } this.cppContext = ''; void this.refreshCppContext(); });
        void this.service.getState().then(s => this.model.onState(s));
        void this.service.getWatchState().then(s => this.model.onWatchState(s));
        // First start without a usable runtime: offer the setup pages.
        // An earlier setup that did not finish is offered its cleanup, also when a runtime works.
        void Promise.all([this.runtimeCheck, this.appState.reachedState('ready')]).then(async ([ready]) => {
            const interrupted = (await this.setupController.refresh().catch(() => undefined))?.state === 'interrupted';
            if (interrupted || (!ready && !(await this.service.runtimeSetup()).saved)) { await this.commandService.executeCommand(PebbleCommands.RUNTIME_SETUP.id); }
        });
        // Recovery: offer to stop an emulator that no session is attached to (crash, forced exit,
        // or a stop that timed out while the window closed).
        void this.runtimeCheck.then(async ready => {
            if (ready && (await this.refreshLeftover()).length > 0) {
                const choice = await this.messages.warn(
                    `A Pebble emulator from an earlier session is still running ${this.model.runtime?.where ?? 'in the runtime'} (${this.model.leftoverEmulator.join(', ')}).`, about('leftover'), 'Stop Emulator');
                if (choice === 'Stop Emulator') { await this.commandService.executeCommand(PebbleCommands.STOP.id); }
            }
        });
    }

    async reportAndRefreshPluginData(result: OperationResult, okMessage: string, action: string): Promise<void> {
        this.reportEmulator(result, action, undefined, okMessage);
        this.model.pluginData = await this.service.pluginData(this.model.state.activeEmulator);
        this.model.fire();
    }

    protected async refreshLeftover(): Promise<string[]> {
        try {
            this.model.leftoverEmulator = await this.service.findLeftoverEmulator();
            // Beside an emulator of this window, or while one starts, the answer is always none.
            if (!this.model.leftoverEmulator.length && this.idle() && !this.model.state.emulators?.length) { this.notifications.clearKind('leftover'); }
        } catch {
            this.model.leftoverEmulator = [];
        }
        this.model.fire();
        return this.model.leftoverEmulator;
    }

    override registerCommands(commands: CommandRegistry): void {
        super.registerCommands(commands);
        commands.registerCommand(PebbleCommands.NEW_PROJECT, { execute: () => this.newProject() });
        commands.registerCommand(PebbleCommands.NEW_PACKAGE, { execute: () => this.newProject('package') });
        commands.registerCommand(PebbleCommands.NEW_PLUGIN, { execute: () => this.newProject('plugin') });
        commands.registerCommand(PebbleCommands.BUILD, {
            execute: () => this.withProject('build', uri => this.service.build(uri), r => `Build succeeded: ${r.pbw ?? r.dist}`),
            isEnabled: () => this.canWork(),
        });
        commands.registerCommand(PebbleCommands.RUN, {
            execute: async () => {
                const platform = this.model.selectedPlatform;
                if (!platform) {
                    // Never another watch than the project's.
                    if (this.model.project) {
                        void this.messages.error(`No target of this project can run: ${this.model.versions?.targets.filter(t => t.declared).map(t => t.note).join(' ') || 'package.json names none that is known.'}`, about('build'));
                        return;
                    }
                    await this.withProject('build', async () => ({ ok: false, diagnostics: [] }));
                    return;
                }
                const result = await this.withProject('build', uri => askBeforeReplacing(options => this.service.run(uri, platform, options), this.model.runtime?.where), () => `App installed in the ${platform} emulator; its logs are in the Pebble Logs output.`);
                if (result?.ok) { this.notifications.clearKind(emulatorKind(platform, 'storage')); }
                // After a failed build the compiler's messages stay in view, also when an earlier Run's emulator still runs.
                if (this.model.state.emulatorRunning && (result?.ok || result?.output === 'logs')) {
                    this.model.showOutput('logs');
                    await this.commandService.executeCommand(PebbleCommands.SHOW_EMULATOR.id);
                }
                await this.refreshLeftover();
            },
            // A package is a library: nothing to run (core refuses it too).
            isEnabled: () => this.canWork() && this.model.project?.projectType !== 'package',
        });
        commands.registerCommand(PebbleCommands.SCREENSHOT, {
            execute: async () => {
                const project = this.model.projectUri;
                if (!project) { return; }
                // The emulator shown when the button was pressed, even if another is selected meanwhile.
                const emulator = this.model.state.activeEmulator;
                const r = await this.service.screenshot(project, emulator);
                this.reportEmulator(r, 'screenshot', emulator);
                // Not awaited: the notification stays until one of its actions, its close button or the end of its time.
                if (r.screenshotUri) { void this.screenshotSaved(new URI(project), new URI(r.screenshotUri)); }
            },
            isEnabled: () => this.model.state.emulatorRunning && !!this.model.projectUri,
        });
        commands.registerCommand(PebbleCommands.SCREENSHOT_ALL, {
            execute: async () => {
                const project = this.model.projectUri;
                if (!project) { return; }
                this.model.showOutput('build');
                const r = await this.service.screenshotAllPlatforms(project);
                if (r.ok) { this.notifications.clearKind('screenshots'); }
                this.report(r, 'build', 'screenshots');
                const files = r.fileUris?.map(u => new URI(u)) ?? [];
                if (r.ok && files.length) { void this.screenshotsSaved(new URI(project), files); }
            },
            // Refused, with the reason, while an emulator runs: pebble-tool would stop it.
            isEnabled: () => this.canWork() && this.model.project?.projectType !== 'package',
        });
        commands.registerCommand(PebbleCommands.SHOW_LOGS, { execute: () => this.model.showOutput('logs') });
        commands.registerCommand(PebbleCommands.EDIT_PLUGIN_DATA, {
            execute: async () => {
                this.model.pluginData = await this.service.pluginData(this.model.state.activeEmulator);
                this.model.fire();
                await open(this.opener, new URI(this.model.pluginData.uri));
            },
        });
        commands.registerCommand(PebbleCommands.RESET_PLUGIN_DATA, {
            execute: async () => this.reportAndRefreshPluginData(await this.service.resetPluginData(), 'Plugin data reset to the pypkjs defaults.', 'plugin-data'),
        });
        commands.registerCommand(PebbleCommands.RESTART_EMULATOR, {
            execute: async () => {
                this.model.showOutput('logs');
                const emulator = this.model.state.activeEmulator;
                this.reportEmulator(await askBeforeReplacing(options => this.service.restartEmulator(options), this.model.runtime?.where), 'restart', emulator, 'Emulator restarted.');
                await this.refreshLeftover();
            },
            isEnabled: () => this.idle() && this.model.state.emulatorRunning,
        });
        commands.registerCommand(PebbleCommands.RESET_EMULATOR, {
            execute: async () => {
                const ok = await confirmAction({
                    title: 'Reset emulator',
                    question: 'Reset the emulator?',
                    text: [
                        'It stops, and its data for the active SDK (installed apps and settings of every watch model) is removed. The plugin data returns to its defaults.',
                        ...this.model.runtime?.managed === false
                            ? [`This is the emulator data of ${this.model.runtime.user} ${this.model.runtime.where}, including what you made there outside the IDE.`] : [],
                    ],
                    details: 'The data is removed with "pebble wipe".',
                    danger: true, ok: 'Reset',
                });
                if (!ok) { return; }
                void this.reportAndRefreshPluginData(await this.service.resetEmulator(), 'Emulator reset. Run starts a fresh emulator.', 'reset');
            },
            isEnabled: () => this.idle(),
        });
        commands.registerCommand(PebbleCommands.CLEAN, {
            execute: () => this.withProject('build', async uri => ({ ...await this.service.clean(uri), problems: [] }), () => 'Clean finished.', 'clean'),
            isEnabled: () => this.canWork(),
        });
        commands.registerCommand(PebbleCommands.STOP, {
            execute: async () => {
                const emulator = this.model.state.activeEmulator;
                this.reportEmulator(await this.service.stop(), 'stop', emulator);
                await this.refreshLeftover();
            },
            isEnabled: () => !this.idle() || this.model.state.emulatorRunning || this.model.leftoverEmulator.length > 0,
        });
        // One command per platform: the entries of the platform menus (toolbar and Emulator panel).
        for (const spec of Object.values(PLATFORM_SPECS)) {
            commands.registerCommand({ id: `pebble.platform.${spec.id}`, category: 'Pebble', label: `Target ${spec.model} (${spec.id})` }, {
                execute: () => { this.model.selectedPlatform = spec.id; this.model.fire(); },
                isEnabled: () => this.canWork(),
                isVisible: () => !!this.model.project && this.model.platforms.includes(spec.id),
                isToggled: () => this.model.selectedPlatform === spec.id,
            });
        }
        // false: only the runtime status, for the environment view's Refresh, which shows the result itself.
        commands.registerCommand(PebbleCommands.CHECK_RUNTIME, {
            execute: (notify?: unknown) => {
                if (notify !== false) { void this.environment.check(); }
                return this.checkRuntime(notify !== false);
            },
        });
        commands.registerCommand(ENVIRONMENT_TERMINAL, { isEnabled: () => this.environment.terminalAvailable, execute: () => this.environment.openTerminal() });
        commands.registerCommand(PebbleCommands.MANAGE_VERSIONS, { execute: () => this.versionControl.openDialog() });
        commands.registerCommand(PebbleCommands.RUNTIME_SETUP, {
            execute: () => this.setupController.open(),
            isEnabled: () => this.idle(),
        });
    }

    override registerMenus(menus: MenuModelRegistry): void {
        super.registerMenus(menus);
        // File > New, right after New File (order a1 in Theia 1.77).
        const fileNew: [Command, string][] = [[PebbleCommands.NEW_PROJECT, 'New Pebble Project...'], [PebbleCommands.NEW_PACKAGE, 'New Pebble Package...'], [PebbleCommands.NEW_PLUGIN, 'New Pebble Plugin...']];
        fileNew.forEach(([c, label], i) => menus.registerMenuAction(CommonMenus.FILE_NEW_TEXT, { commandId: c.id, label, order: `a2_${i}` }));
        menus.registerSubmenu(PEBBLE_MENU, 'Pebble');
        const groups: [string, Command[]][] = [
            ['1_project', [PebbleCommands.NEW_PROJECT]],
            ['2_workflow', [PebbleCommands.BUILD, PebbleCommands.RUN, PebbleCommands.STOP, PebbleCommands.CLEAN]],
            ['3_emulator', [PebbleCommands.SHOW_EMULATOR, PebbleCommands.APP_SETTINGS, PebbleCommands.SCREENSHOT, PebbleCommands.RECORD, PebbleCommands.SCREENSHOT_ALL, PebbleCommands.SHOW_LOGS, PebbleCommands.EDIT_PLUGIN_DATA,
                PebbleCommands.RESET_PLUGIN_DATA, PebbleCommands.RESTART_EMULATOR, PebbleCommands.RESET_EMULATOR]],
            ['4_watch', [PebbleCommands.EXPORT_PBW, PebbleCommands.INSTALL_ON_WATCH, PebbleCommands.INSTALL_PBW_FILE, PebbleCommands.START_WATCH_LOGS, PebbleCommands.STOP_WATCH_LOGS, PebbleCommands.OPEN_CLOUDPEBBLE]],
            ['5_runtime', [PebbleCommands.CHECK_RUNTIME, PebbleCommands.RUNTIME_SETUP, PebbleCommands.MANAGE_VERSIONS]],
        ];
        for (const [group, items] of groups) {
            items.forEach((c, i) => menus.registerMenuAction([...PEBBLE_MENU, group], { commandId: c.id, label: c.label, order: String(i) }));
        }
        // Toolbar menus: project management, and secondary actions kept off the toolbar.
        const project: [string, string, string][] = [
            ['1', PebbleCommands.NEW_PROJECT.id, 'New Project...'], ['1', PebbleCommands.OPEN_FOLDER, 'Open Folder...'],
            ['1', 'workspace:openRecent', 'Open Recent...'], ['2', 'workspace:close', 'Close Folder'],
        ];
        project.forEach(([g, commandId, label], i) => menus.registerMenuAction([...PEBBLE_PROJECT_MENU, g], { commandId, label, order: String(i) }));
        const environment: [string, string][] = [[ENVIRONMENT_TERMINAL.id, isWindows ? 'Open WSL Terminal' : 'Open Terminal'], [PebbleCommands.RUNTIME_SETUP.id, isWindows ? 'Switch Runtime...' : 'Runtime Setup...'], [PebbleCommands.MANAGE_VERSIONS.id, 'Manage Versions...']];
        environment.forEach(([commandId, label], i) => menus.registerMenuAction([...PEBBLE_ENVIRONMENT_MENU, '1'], { commandId, label, order: String(i) }));
        Object.values(PLATFORM_SPECS).forEach((p, i) =>
            menus.registerMenuAction([...PEBBLE_PLATFORM_MENU, '1'], { commandId: `pebble.platform.${p.id}`, label: `${p.model} (${p.id})`, order: String(i) }));
        const more: [string, Command][] = [
            ['1', PebbleCommands.CLEAN],
            ['2', PebbleCommands.SHOW_EMULATOR], ['2', PebbleCommands.APP_SETTINGS], ['2', PebbleCommands.SCREENSHOT], ['2', PebbleCommands.RECORD], ['2', PebbleCommands.SCREENSHOT_ALL], ['2', PebbleCommands.RESTART_EMULATOR], ['2', PebbleCommands.RESET_EMULATOR],
            ['3', PebbleCommands.EDIT_PLUGIN_DATA], ['3', PebbleCommands.RESET_PLUGIN_DATA],
            ['4', PebbleCommands.START_WATCH_LOGS], ['4', PebbleCommands.STOP_WATCH_LOGS], ['4', PebbleCommands.OPEN_CLOUDPEBBLE],
            ['5', PebbleCommands.CHECK_RUNTIME], ['5', PebbleCommands.RUNTIME_SETUP], ['5', PebbleCommands.MANAGE_VERSIONS],
        ];
        more.forEach(([g, c], i) => menus.registerMenuAction([...PEBBLE_MORE_MENU, g], { commandId: c.id, label: c.label, order: String(i) }));
    }

    protected idle(): boolean { return this.model.state.operation === 'none'; }
    /** Build, Run and Clean need a runtime that passed its check; until then the setup entry in the status bar is the way forward. */
    protected canWork(): boolean { return this.idle() && !!this.model.project && this.model.runtime?.ready === true; }

    protected setupStatusKey = '';
    protected updateSetupStatus(): void {
        const { runtime, runtimeChecking, nativeRuntime: native } = this.model;
        const active = this.setupController.active;
        const show = active || (!!runtime && !runtime.ready && !runtimeChecking);
        const key = show ? (active ? 'running' : 'needed') : '';
        if (key === this.setupStatusKey) { return; }
        this.setupStatusKey = key;
        if (!show) { void this.statusBar.removeElement('pebble-runtime-setup'); return; }
        void this.statusBar.setElement('pebble-runtime-setup', {
            text: active ? '$(sync~spin) Setting up runtime…' : native ? '$(warning) Pebble tools not ready' : '$(warning) Set up runtime', alignment: StatusBarAlignment.LEFT, priority: 900,
            command: PebbleCommands.RUNTIME_SETUP.id,
            tooltip: active ? 'Runtime setup is running. Open it to see the progress.' : native ? 'Build and Run are disabled until pebble-tool and an SDK are installed.' : 'No usable Pebble runtime. Build and Run are disabled until one is set up.', className: 'pebble-runtime-status',
        });
    }

    protected async checkRuntime(notifyOk: boolean): Promise<boolean> {
        this.model.runtimeChecking = true;
        this.model.fire();
        try {
            this.model.runtime = await this.service.detectRuntime();
        } catch (e) {
            this.model.runtime = { ready: false, diagnostics: [{ severity: 'error', message: `Runtime check failed: ${e}` }] };
        } finally {
            this.model.runtimeChecking = false;
            this.model.fire();
        }
        const r = this.model.runtime!;
        void this.refreshVersions();
        if (r.ready) { this.notifications.clearKind('runtime'); }
        r.diagnostics.forEach(d => this.notify(d.severity, d.action ? `${d.message} ${d.action}` : d.message, 'runtime'));
        if (r.ready && notifyOk) {
            void this.messages.info(`Pebble runtime ready: pebble-tool ${r.pebbleTool}, SDK ${r.sdk}.`);
        }
        return r.ready;
    }

    /** The project, manifest, platform and SDK that compile_commands.json was last checked for. */
    protected cppContext = '';

    /**
     * Keeps clangd's view of the project current: on opening it, when package.json is read again and when
     * the target platform changes. A build does the same itself. An untrusted folder is left alone,
     * because this runs its wscript.
     */
    protected async refreshCppContext(): Promise<void> {
        const { projectUri, project, selectedPlatform, state, runtime } = this.model;
        if (!projectUri || !project || !selectedPlatform || !runtime?.ready || state.operation !== 'none') { return; }
        const key = JSON.stringify([projectUri, project, selectedPlatform, runtime.sdk]);
        if (key === this.cppContext) { return; }
        this.cppContext = key;
        if (!await this.trust.getWorkspaceTrust()) { return; }
        try {
            const result = await this.service.refreshCppContext(projectUri, selectedPlatform);
            if (result.ok) { this.notifications.clearKind('cpp-context'); } else { this.report(result, 'build', 'cpp-context'); }
        } catch (e) {
            // Forget the key so that the next change tries again.
            this.cppContext = '';
            console.warn(`C code intelligence was not refreshed: ${(e as Error).message}`);
        }
    }

    /** What the shown app size is of, the operation seen last, and the latest question (an older answer is dropped). */
    protected appSize = { source: '', operation: 'none', request: 0 };

    /** Asks for the app size after a build or Clean, and when a project is opened or the SDK changes. */
    protected async refreshAppSize(): Promise<void> {
        const { projectUri, project, state: { operation }, runtime } = this.model;
        const last = this.appSize, ended = operation !== last.operation && (last.operation === 'building' || last.operation === 'cleaning');
        const source = projectUri && project && runtime?.sdk ? `${projectUri} ${runtime.sdk}` : '';
        last.operation = operation;
        if (source === last.source && !ended) { return; }
        if (source !== last.source) { this.model.appSize = []; }
        last.source = source;
        const request = ++last.request;
        const sizes = projectUri && project ? await this.service.appSize(projectUri, ended).catch(() => []) : [];
        if (request !== last.request) { return; }
        this.model.appSize = sizes;
        this.model.fire();
    }

    protected manifestTimer: number | undefined;

    /** Only the latest read is kept: a slower answer for the folder that was open before must not replace it. */
    protected projectRequest = 0;

    protected async refreshProject(): Promise<void> {
        const request = ++this.projectRequest;
        const root = this.workspace.tryGetRoots()[0];
        const uri = root?.resource.toString();
        if (uri !== this.model.projectUri) { this.model.versions = this.model.versions && { ...this.model.versions, targets: [] }; }
        this.model.projectUri = uri;
        let read: { project?: PebbleProject; diagnostic?: PebbleDiagnostic } = {};
        try {
            if (uri) { read = await this.service.readProject(uri); }
        } catch (e) {
            read = { diagnostic: { severity: 'error', message: `The project could not be read: ${(e as Error).message}` } };
        }
        if (request !== this.projectRequest) { return; }
        this.model.project = read.project;
        this.model.projectDiagnostic = read.diagnostic;
        if (read.project) { this.notifications.clearKind('project'); }
        await this.refreshVersions();
    }

    /** Only the latest answer is kept. */
    protected versionRequest = 0;

    /** The project's targets against the active SDK, and the installed versions. */
    protected async refreshVersions(): Promise<void> {
        const request = ++this.versionRequest;
        // pebble-tool answered, so the distribution passed the checks that come before it (for Pebble-Dev, its ownership).
        const state = await this.service.versionState(this.model.projectUri, !!this.model.runtime?.pebbleTool).catch(() => undefined);
        if (request !== this.versionRequest) { return; }
        this.model.versions = state;
        this.model.updatePlatformChoice();
        this.model.fire();
    }

    async ensureRuntime(): Promise<boolean> {
        if (this.model.runtime?.ready) { return true; }
        if (this.runtimeCheck && await this.runtimeCheck) { return true; }
        // Re-check once in case the runtime was provisioned since startup.
        this.runtimeCheck = this.checkRuntime(false);
        return this.runtimeCheck;
    }

    /** Saves all editors and builds. Undefined when there is nothing to build with; every problem has been reported. */
    async saveAndBuild(): Promise<OperationResult | undefined> {
        await this.shell.saveAll();
        return this.withProject('build', uri => this.service.build(uri));
    }

    /** `kind` is what a failure is about; it is over when the same is started again. */
    protected async withProject(channel: OutputChannelId, action: (uri: string) => Promise<OperationResult>, okMessage?: (r: OperationResult) => string, kind = 'build'): Promise<OperationResult | undefined> {
        const uri = this.model.projectUri;
        if (!uri) {
            const choice = await this.messages.warn('Open a Pebble project folder first.', about('project'), 'Open Folder', 'New Project');
            if (choice === 'Open Folder') { await this.commandService.executeCommand(PebbleCommands.OPEN_FOLDER); }
            if (choice === 'New Project') { await this.newProject(); }
            return undefined;
        }
        if (!await this.ensureRuntime()) { return undefined; }
        // pebble-tool runs the project's wscript (Python), so honour Theia's workspace trust.
        if (!await this.trust.requestWorkspaceTrust()) {
            this.report({
                ok: false, diagnostics: [{
                    severity: 'error', message: 'This folder is not trusted, and building runs the project\'s own code (wscript).',
                    action: 'Trust the folder (Manage Workspace Trust) if you trust its authors.'
                }]
            }, channel, 'trust');
            return undefined;
        }
        this.notifications.clearKind('trust');
        this.notifications.clearKind(kind);
        this.model.showOutput(channel);
        let result: OperationResult;
        try {
            result = await action(uri);
        } catch (e) {
            // The backend call itself failed (for example the connection dropped): the busy state must not stay unexplained.
            this.report({ ok: false, diagnostics: [{ severity: 'error', message: `The operation did not finish: ${(e as Error).message}` }] }, channel, kind);
            await this.refreshProject().catch(() => undefined);
            return undefined;
        }
        this.updateBuildMarkers(result);
        await this.refreshProject();
        // A Run that failed after its build has the details in Pebble Logs.
        if (result.output) { this.model.showOutput(result.output); }
        this.report(result, result.output ?? channel, kind, okMessage?.(result));
        return result;
    }

    /** One notification for each different crash of an installed app (core sees to that); the log has them all. */
    protected async crashed({ message, file, line }: CrashReport): Promise<void> {
        const openLine = 'Open Line';
        if (await this.messages.error(message, ...file ? [openLine] : []) !== openLine || !file) { return; }
        const position = { line: (line ?? 1) - 1, character: 0 };
        await open(this.opener, FileUri.create(file), { selection: { start: position, end: position } })
            .catch(e => this.messages.error(`${file} could not be opened: ${(e as Error).message}`));
    }

    protected async screenshotSaved(project: URI, file: URI): Promise<void> {
        const path = file.path.fsPath();
        const copy = 'Copy image', show = SHOW_IN_FOLDER;
        const choice = await this.messages.info(`Screenshot saved: ${project.relative(file)?.toString() ?? path}`, SAVED, ...this.screenshots ? [copy, show] : []);
        try {
            if (choice === copy) {
                const { width, height } = await this.screenshots!.copyImage(path);
                void this.messages.info(`Image copied to the clipboard (${width}×${height}).`, { timeout: 5000 });
            } else if (choice === show) {
                await this.screenshots!.showInExplorer(path);
            }
        } catch (e) {
            void this.messages.error(`${choice} failed: ${e instanceof Error ? e.message : e}`);
        }
    }

    protected async screenshotsSaved(project: URI, files: URI[]): Promise<void> {
        const show = SHOW_IN_FOLDER;
        const names = files.map(f => f.path.base).join(', ');
        const choice = await this.messages.info(`${files.length} screenshot${files.length === 1 ? '' : 's'} saved in ${project.relative(files[0].parent)?.toString() || 'screenshots'}: ${names}`, SAVED, ...this.screenshots ? [show] : []);
        if (choice === show) { await this.screenshots!.showInExplorer(files[0].path.fsPath()).catch(e => this.messages.error(`${show} failed: ${e instanceof Error ? e.message : e}`)); }
    }

    /** The result of an action on an emulator; its problems are over when the same works or the emulator starts again. */
    protected reportEmulator(result: OperationResult, action: string, emulator: string | undefined, okMessage?: string): void {
        const kind = emulatorKind(emulator, action);
        if (result.ok) { this.notifications.clearKind(kind); }
        this.report(result, 'logs', kind, okMessage);
    }

    /** `kind`: see `about`. */
    report(result: OperationResult, channel: OutputChannelId, kind: string, okMessage?: string): void {
        this.model.lastDiagnostics = result.diagnostics;
        this.model.fire();
        for (const d of result.diagnostics) {
            const text = d.action ? `${d.message} ${d.action}` : d.message;
            if (result.storageFull && d.severity === 'error') { void this.emulatorStorageFull(text, result.storageFull); } else { void this.notify(d.severity, text, kind, channel); }
        }
        if (result.ok && okMessage) { void this.messages.info(okMessage); }
    }

    /** Over when that emulator is started again, or an app is installed in it. */
    protected async emulatorStorageFull(text: string, platform: Platform): Promise<void> {
        const restart = 'Restart Emulator';
        if (await this.messages.error(text, about(emulatorKind(platform, 'storage')), restart) !== restart) { return; }
        const emulator = this.model.state.emulators?.find(e => e.platform === platform);
        if (emulator && emulator.id !== this.model.state.activeEmulator) { await this.service.selectEmulator(emulator.id); }
        await this.commandService.executeCommand(PebbleCommands.RESTART_EMULATOR.id);
    }

    protected async notify(severity: 'error' | 'warning' | 'info', text: string, kind: string, channel?: OutputChannelId): Promise<void> {
        const actions = channel ? ['Show Output'] : [];
        const choice = severity === 'error' ? await this.messages.error(text, about(kind), ...actions)
            : severity === 'warning' ? await this.messages.warn(text, about(kind), ...actions)
                : await this.messages.info(text, about(kind), ...actions);
        if (choice === 'Show Output' && channel) { this.model.showOutput(channel); }
    }

    /** The New Pebble Project window, which asks for the kind unless it is given; the created folder opens through the open-folder prompt. */
    protected async newProject(kind?: ProjectKind): Promise<void> {
        if (!await this.ensureRuntime()) { return; }
        const created = await this.newProjectDialog.open(kind);
        if (created) { this.workspace.open(new URI(created)); }
    }
}
