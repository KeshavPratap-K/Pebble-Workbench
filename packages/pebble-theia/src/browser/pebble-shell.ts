import { inject, injectable } from '@theia/core/shared/inversify';
import { ApplicationShell, FrontendApplicationContribution, StatusBar, StatusBarAlignment, Widget } from '@theia/core/lib/browser';
import { TabBarDelegator, TabBarToolbarContribution, TabBarToolbarRegistry } from '@theia/core/lib/browser/shell/tab-bar-toolbar';
import { Command, CommandContribution, CommandHandler, CommandRegistry } from '@theia/core/lib/common/command';
import { Emitter } from '@theia/core/lib/common/event';
import { PreferenceService } from '@theia/core/lib/common/preferences/preference-service';
import { WorkspaceService } from '@theia/workspace/lib/browser/workspace-service';
import { EXPLORER_VIEW_CONTAINER_ID } from '@theia/navigator/lib/browser/navigator-widget-factory';
import { PebbleStatusBarViewModel } from './pebble-app-shell.js';
import { PebbleModel } from './pebble-model.js';
import { STATUS_BAR_HIDDEN } from '../common/pebble-preferences.js';

/**
 * From this width the Emulator panel shows the watch and its controls side by side (pebble-emulator-widget.tsx):
 * a controls column of 380 px leaves the watch column about as wide as a 420 px panel leaves the watch when stacked.
 */
export const EMULATOR_WIDE_WIDTH = 760;
/** First-launch width of the right panel with its activity bar: every emulator control in one row, and the widest watch (Pebble Round 2) at 1:1. */
export const DEFAULT_RIGHT_PANEL_WIDTH = 484;

export namespace PanelCommands {
    const category = 'View';
    export const MINIMIZE: Command = { id: 'pebble.panel.minimize', category, label: 'Minimize Panel', iconClass: 'codicon codicon-remove' };
    export const MAXIMIZE: Command = { id: 'pebble.panel.maximize', category, label: 'Maximize Panel', iconClass: 'codicon codicon-screen-full' };
    export const RESTORE: Command = { id: 'pebble.panel.restore', category, label: 'Restore Panel Size', iconClass: 'codicon codicon-screen-normal' };
}

/**
 * Shell behaviour on top of Theia's ApplicationShell (docking, resizing and layout persistence stay Theia's):
 * - Minimize, maximize and restore buttons in the panel headers. They call collapsePanel and
 *   toggleMaximized, which hide or move the widgets and never close them, so terminals, the emulator
 *   and logs go on. Theia can maximize only the main and bottom areas.
 * - The first layout: Explorer open, and a right panel wide enough for the emulator controls.
 * - The running operation is exposed on <body> for the toolbar's busy state, and the open app is in the status bar.
 * The nesting of the panels itself is in pebble-app-shell.tsx.
 */
@injectable()
export class PebbleShellContribution implements FrontendApplicationContribution, CommandContribution, TabBarToolbarContribution {
    @inject(ApplicationShell) protected readonly shell!: ApplicationShell;
    @inject(PebbleModel) protected readonly model!: PebbleModel;
    @inject(WorkspaceService) protected readonly workspace!: WorkspaceService;
    @inject(StatusBar) protected readonly statusBar!: StatusBar;
    @inject(PebbleStatusBarViewModel) protected readonly statusItems!: PebbleStatusBarViewModel;
    @inject(PreferenceService) protected readonly preferences!: PreferenceService;
    @inject(CommandRegistry) protected readonly commands!: CommandRegistry;

    protected readonly maximizedChanged = new Emitter<void>();

    onStart(): void {
        // The only name that repeats its category, which the View menu then shows too. All commands are registered by now.
        const wordWrap = this.commands.getCommand('editor.action.toggleWordWrap');
        if (wordWrap) { Object.assign(wordWrap, { label: 'Toggle Word Wrap', category: 'View' }); }
        this.model.onDidChange(() => {
            document.body.dataset.pebbleOperation = this.model.state.operation;
            this.updateAppStatus();
        });
        this.shell.onDidToggleMaximized(() => this.maximizedChanged.fire());
        // The activity bar shows the label of the view.
        this.shell.onDidAddWidget(w => { if (w.id === 'debug') { w.title.label = 'Run & Debug'; } });
        this.preferences.onPreferenceChanged(e => { if (e.preferenceName === STATUS_BAR_HIDDEN) { this.statusItems.refresh(); } });
        void this.preferences.ready.then(() => this.statusItems.refresh());
    }

    /** "App: <name>" at the left of the status bar; its icon says whether work on the app can go on. */
    protected updateAppStatus(): void {
        const { project, runtime, runtimeChecking, lastDiagnostics } = this.model;
        if (!project) { void this.statusBar.removeElement('pebble-app'); return; }
        const name = project.displayName ?? project.name;
        const [icon, state] = runtimeChecking || !runtime ? ['circle-large-outline', 'checking the Pebble runtime'] : !runtime.ready ? ['warning', 'the Pebble runtime is not ready']
            : lastDiagnostics.some(d => d.severity === 'error') ? ['error', 'the last Pebble operation failed'] : ['pass', 'Pebble project, runtime ready'];
        void this.statusBar.setElement('pebble-app', {
            text: `$(${icon}) App: ${name}`, tooltip: `${name}: ${state}`, accessibilityInformation: { label: `App: ${name}, ${state}`, role: 'button' },
            alignment: StatusBarAlignment.LEFT, priority: 1000, command: 'pebble.view.toggle', className: `pebble-app-status ${icon}`,
        });
    }

    /** Views that Theia opens by default and this IDE does not: Run & Debug and Testing. */
    protected readonly closedByDefault = ['debug', 'test-view-container'];

    /** Runs for restored layouts too; those are the user's and stay as they are. */
    async onDidInitializeLayout(): Promise<void> {
        if (!this.freshLayout) { return; }
        for (const id of this.closedByDefault) { await this.shell.closeWidget(id); }
        this.shell.resize(DEFAULT_RIGHT_PANEL_WIDTH, 'right');
        if (this.workspace.opened) { void this.shell.revealWidget(EXPLORER_VIEW_CONTAINER_ID); }
    }
    protected freshLayout = false;
    /** Theia calls this only when there is no saved layout. */
    initializeLayout(): void { this.freshLayout = true; }

    protected areaOf(widget: unknown): ApplicationShell.Area | undefined {
        const target = widget instanceof Widget ? widget : this.shell.currentWidget;
        return target && this.shell.getAreaFor(target);
    }
    protected get bottomMaximized(): boolean { return this.shell.bottomPanel.hasClass('theia-maximized'); }

    registerCommands(commands: CommandRegistry): void {
        const when = (test: (area: ApplicationShell.Area | undefined) => boolean, execute: CommandHandler['execute']): CommandHandler => ({
            execute, isEnabled: w => test(this.areaOf(w)), isVisible: w => test(this.areaOf(w)),
        });
        const toggleMaximized = () => this.shell.doToggleMaximized(this.shell.bottomPanel);
        commands.registerCommand(PanelCommands.MINIMIZE, when(area => area === 'left' || area === 'right' || area === 'bottom', w => {
            const area = this.areaOf(w)!;
            if (area === 'bottom' && this.bottomMaximized) { toggleMaximized(); }
            return this.shell.collapsePanel(area);
        }));
        commands.registerCommand(PanelCommands.MAXIMIZE, when(area => area === 'bottom' && !this.bottomMaximized, toggleMaximized));
        commands.registerCommand(PanelCommands.RESTORE, when(area => area === 'bottom' && this.bottomMaximized, toggleMaximized));
    }

    registerToolbarItems(toolbar: TabBarToolbarRegistry): void {
        const items: [Command, (area: ApplicationShell.Area | undefined) => boolean][] = [
            [PanelCommands.MAXIMIZE, area => area === 'bottom' && !this.bottomMaximized],
            [PanelCommands.RESTORE, area => area === 'bottom' && this.bottomMaximized],
            [PanelCommands.MINIMIZE, area => !!area],
        ];
        items.forEach(([command, visible], i) => toolbar.registerItem({
            id: command.id, command: command.id, icon: command.iconClass, tooltip: command.label, priority: 1000 + i, onDidChange: this.maximizedChanged.event,
            // Only in the header of the panel, not in those of the sections inside a view (Open Editors, Changes).
            // A view that shows one section alone hands its header to it, such as Extensions during a search.
            isVisible: w => !!w && visible((['left', 'right', 'bottom'] as const).find(area =>
                this.shell.getWidgets(area).some(x => x === w || TabBarDelegator.is(x) && x.getTabBarDelegate() === w))),
        }));
    }
}
