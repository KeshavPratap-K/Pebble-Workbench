import { inject, injectable } from '@theia/core/shared/inversify';
import { Widget, WidgetOpenerOptions } from '@theia/core/lib/browser';
import { TabBarToolbarRegistry } from '@theia/core/lib/browser/shell/tab-bar-toolbar';
import { FrontendApplicationStateService } from '@theia/core/lib/browser/frontend-application-state';
import { CommandRegistry } from '@theia/core/lib/common/command';
import { DisposableCollection } from '@theia/core/lib/common/disposable';
import { MenuModelRegistry, MenuPath } from '@theia/core/lib/common/menu';
import { isOSX, isWindows } from '@theia/core/lib/common/os';
import { MessageService } from '@theia/core/lib/common/message-service';
import URI from '@theia/core/lib/common/uri';
import { TerminalService } from '@theia/terminal/lib/browser/base/terminal-service';
import { TerminalWidget, TerminalWidgetOptions } from '@theia/terminal/lib/browser/base/terminal-widget';
import { ShellTerminalProfile } from '@theia/terminal/lib/browser/shell-terminal-profile';
import { TerminalCommands, TerminalFrontendContribution } from '@theia/terminal/lib/browser/terminal-frontend-contribution';
import { TerminalWidgetImpl } from '@theia/terminal/lib/browser/terminal-widget-impl';
import { TerminalProfile } from '@theia/terminal/lib/browser/terminal-profile-service';
import { PebbleWorkbenchService, RuntimeStatus, TerminalProfileSpec } from '../common/pebble-runtime-protocol.js';
import { PebbleModel } from './pebble-model.js';
import { PebbleNotificationManager, about } from './pebble-notifications.js';

/** Menu of the arrow next to the New Terminal button. */
const PROFILE_MENU: MenuPath = ['pebble-terminal-profiles'];
const SETTINGS_SYSTEM = isWindows ? 'windows' : isOSX ? 'osx' : 'linux';
const DEFAULT_PROFILE = `terminal.integrated.defaultProfile.${SETTINGS_SYSTEM}` as const;
const DEFAULT_SHELL = `terminal.integrated.shell.${SETTINGS_SYSTEM}` as const;
/** Opens instead of the runtime's shell while the runtime is not usable. A native runtime has none: its shell is the user's own and always opens. */
const FALLBACK_PROFILE = 'PowerShell';
const RUNTIME_CHECK_TIMEOUT_MS = 30_000;
/** Upper bound for a starting terminal to show output while the window closes (about 10 ms after its process starts). */
const TERMINAL_START_TIMEOUT_MS = 3_000;
/** A shell in the runtime without the readiness check, for fixing what is missing. */
export const OPEN_RUNTIME_TERMINAL = 'pebble.openRuntimeTerminal';

/**
 * Terminals that have started but shown no output yet. On quit Theia ends the backend without closing its
 * terminals. Windows then ends their processes too, but not one that has not connected to its console yet:
 * it stays, and keeps the project folder in use. The first output shows that the console is connected.
 */
@injectable()
export class PebbleTerminalStarts {
    protected readonly starting = new Set<Promise<void>>();
    protected closing = false;

    get isClosing(): boolean { return this.closing; }

    add(firstOutput: Promise<void>): void {
        this.starting.add(firstOutput);
        void firstOutput.then(() => this.starting.delete(firstOutput));
    }

    /** For a closing window: no terminal starts from now on, and the ones that are starting get to their console. */
    async close(): Promise<void> {
        this.closing = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([Promise.all(this.starting), new Promise(resolve => { timer = setTimeout(resolve, TERMINAL_START_TIMEOUT_MS); })]);
        clearTimeout(timer);
    }
}

@injectable()
export class PebbleTerminalWidget extends TerminalWidgetImpl {
    @inject(PebbleTerminalStarts) protected readonly starts!: PebbleTerminalStarts;

    protected firstOutput: () => void = () => undefined;

    override async start(id?: number): Promise<number> {
        // The window is going away; nobody is left to see a terminal or an error.
        if (this.starts.isClosing) { return new Promise(() => undefined); }
        if (!this.options.isPseudoTerminal) {
            this.firstOutput();
            this.starts.add(new Promise(resolve => { this.firstOutput = resolve; }));
            this.onDispose(() => this.firstOutput());
        }
        try {
            return await super.start(id);
        } catch (e) {
            this.firstOutput();
            throw e;
        }
    }

    override write(data: string): void {
        this.firstOutput();
        super.write(data);
    }
}

/** A shell profile that checks something before it starts; `modify` (Theia's way to set the cwd) keeps the check. */
class CheckedTerminalProfile extends ShellTerminalProfile {
    constructor(service: TerminalService, options: TerminalWidgetOptions, protected readonly ready: () => Promise<boolean>) { super(service, options); }

    override async start(): Promise<TerminalWidget> {
        // TerminalFrontendContribution.openTerminal opens nothing when a profile starts no terminal.
        return await this.ready() ? super.start() : undefined as unknown as TerminalWidget;
    }

    override modify(options: { cwd?: string | URI }): TerminalProfile {
        return new CheckedTerminalProfile(this.terminalService, { ...this.options, ...options }, this.ready);
    }
}

/**
 * Theia's terminal contribution with named profiles for the managed runtime and the Windows shells
 * instead of its single "cmd" entry, and a profile menu next to the New Terminal button.
 * - Default without a user setting: the managed runtime, or PowerShell while the runtime is not usable.
 *   Nothing is written to the settings; "Select Default Profile" does that, as in Theia.
 * - Terminals that Theia opens without a profile (Explorer context menu, first layout) use the default too.
 */
@injectable()
export class PebbleTerminalContribution extends TerminalFrontendContribution {
    @inject(PebbleWorkbenchService) protected readonly pebble!: PebbleWorkbenchService;
    @inject(PebbleModel) protected readonly model!: PebbleModel;
    @inject(MessageService) protected readonly messages!: MessageService;
    @inject(PebbleNotificationManager) protected readonly notifications!: PebbleNotificationManager;
    @inject(CommandRegistry) protected readonly commandRegistry!: CommandRegistry;
    @inject(MenuModelRegistry) protected readonly menuRegistry!: MenuModelRegistry;
    @inject(FrontendApplicationStateService) protected readonly applicationState!: FrontendApplicationStateService;

    protected specs: TerminalProfileSpec[] = [];
    protected readonly profileMenu = new DisposableCollection();

    override async contributeDefaultProfiles(): Promise<void> {
        this.specs = await this.pebble.terminalProfiles();
        for (const spec of this.specs) {
            const options = this.optionsOf(spec);
            this.contributedProfileStore.registerTerminalProfile(spec.id, spec.managedRuntime && this.hasFallback
                ? new CheckedTerminalProfile(this, options, () => this.runtimeUsable())
                : new ShellTerminalProfile(this, options));
        }
        this.updateDefault();
        this.updateProfileMenu();
        this.model.onDidChange(() => this.updateDefault());
        this.profileService.onAdded(() => this.updateProfileMenu());
        this.profileService.onRemoved(() => this.updateProfileMenu());
        this.profileService.onDidChangeDefaultShell(() => this.updateProfileMenu());
        this.terminalPreferences.onPreferenceChanged(e => { if (e.preferenceName === DEFAULT_PROFILE) { this.updateDefault(); } });
    }

    override registerCommands(commands: CommandRegistry): void {
        super.registerCommands(commands);
        // No label, so not in the Command Palette: only the Welcome page runs it, after its checks have found the distribution and user.
        commands.registerCommand({ id: OPEN_RUNTIME_TERMINAL }, {
            execute: () => {
                const spec = this.specs.find(s => s.managedRuntime);
                return spec && this.openTerminal(undefined, new ShellTerminalProfile(this, this.optionsOf(spec)));
            },
        });
    }

    protected get hasFallback(): boolean { return this.specs.some(s => s.id === FALLBACK_PROFILE); }

    protected optionsOf(spec: TerminalProfileSpec): TerminalWidgetOptions {
        return {
            shellPath: spec.shellPath, shellArgs: spec.shellArgs, title: spec.id, useServerTitle: false,
            iconClass: `codicon codicon-terminal-${spec.managedRuntime ? 'linux' : spec.id === 'Command Prompt' ? 'cmd' : 'powershell'}`,
        };
    }

    /** The default when the user has not chosen one; a chosen profile is Theia's business. */
    protected updateDefault(): void {
        const chosen = this.terminalPreferences[DEFAULT_PROFILE];
        // "cmd" was the name of Theia's only profile, so it can be in settings of earlier versions.
        const id = chosen === 'cmd' ? 'Command Prompt'
            : chosen ?? (this.terminalPreferences[DEFAULT_SHELL] ? undefined
                : this.model.runtime && !this.model.runtime.ready && this.hasFallback ? FALLBACK_PROFILE : this.specs.find(s => s.managedRuntime)?.id);
        // A saved default "Pebble-Dev" means the runtime's shell, which is named after the selected distribution.
        const profile = id ? this.profileService.getProfile(id) ?? (id === 'Pebble-Dev' ? this.profileService.getProfile(this.specs.find(s => s.managedRuntime)?.id ?? '') : undefined) : undefined;
        if (profile && profile !== this.profileService.defaultProfile) { this.profileService.setDefaultProfile(this.specs.some(s => s.id === id) || this.profileService.getProfile(id!) ? id! : this.specs.find(s => s.managedRuntime)!.id); }
    }

    /** Commands and menu entries follow the profile list, which includes the user's and extensions' profiles. */
    protected updateProfileMenu(): void {
        this.profileMenu.dispose();
        this.profileService.all.forEach(([id, profile], i) => {
            const command = { id: `pebble.terminal.new:${id}`, category: 'Terminal', label: `New Terminal: ${id}` };
            const label = profile === this.profileService.defaultProfile ? `${id} (default)` : id;
            this.profileMenu.pushAll([
                this.commandRegistry.registerCommand(command, {
                    execute: () => this.openTerminal(this.lastUsedTerminal ? { ref: this.lastUsedTerminal, mode: 'tab-after' } : undefined, profile),
                }),
                this.menuRegistry.registerMenuAction([...PROFILE_MENU, '1_profiles'], { commandId: command.id, label, order: String(i).padStart(3, '0') }),
            ]);
        });
        this.profileMenu.push(this.menuRegistry.registerMenuAction([...PROFILE_MENU, '2_default'], {
            commandId: TerminalCommands.PROFILE_DEFAULT.id, label: 'Select Default Profile...',
        }));
    }

    override registerToolbarItems(toolbar: TabBarToolbarRegistry): void {
        super.registerToolbarItems(toolbar);
        // Theia's own New Terminal button, plus the profile menu on an arrow next to it.
        toolbar.unregisterItem(TerminalCommands.NEW.id);
        toolbar.registerItem({
            id: TerminalCommands.NEW.id, command: TerminalCommands.NEW.id, icon: 'codicon codicon-add', tooltip: `New Terminal (arrow: choose ${isWindows ? 'Windows or WSL' : 'a profile'})`,
            menuPath: PROFILE_MENU, isVisible: (w?: Widget) => w instanceof TerminalWidget,
        });
    }

    override async newTerminal(options: TerminalWidgetOptions): Promise<TerminalWidget> {
        const own = options.shellPath || options.isPseudoTerminal || 'created' in options || 'kind' in options;
        const spec = own ? undefined : this.specs.find(s => this.profileService.getProfile(s.id) === this.profileService.defaultProfile);
        return super.newTerminal(spec ? { ...this.optionsOf(spec), ...options, title: options.title ?? spec.id } : options);
    }

    /**
     * New Terminal opens beside the last used terminal. Right after the start that is Theia's first terminal,
     * which may not be in a panel yet; the shell would then add the new one to no panel at all.
     */
    override async open(widget: TerminalWidget, options?: WidgetOpenerOptions): Promise<void> {
        const ref = options?.widgetOptions?.ref;
        return super.open(widget, ref && !ref.isAttached ? { ...options, widgetOptions: undefined } : options);
    }

    /** Theia's first (hidden) terminal, but opened when the runtime check has decided the default profile. */
    override async initializeLayout(): Promise<void> {
        void this.applicationState.reachedState('ready').then(() => this.runtimeChecked()).then(() => super.initializeLayout());
    }

    protected runtimeChecked(): Promise<void> {
        return new Promise(resolve => {
            const done = () => { clearTimeout(timer); listener.dispose(); resolve(); };
            const timer = setTimeout(done, RUNTIME_CHECK_TIMEOUT_MS);
            const listener = this.model.onDidChange(() => { if (this.model.runtime) { done(); } });
            if (this.model.runtime) { done(); }
        });
    }

    protected async runtimeUsable(): Promise<boolean> {
        if (this.model.runtime?.ready) { return true; }
        let runtime: RuntimeStatus;
        try {
            runtime = await this.pebble.detectRuntime();
        } catch (e) {
            runtime = { ready: false, diagnostics: [{ severity: 'error', message: `Runtime check failed: ${e}` }] };
        }
        this.model.runtime = runtime;
        this.model.fire();
        if (runtime.ready) { this.notifications.clearKind('runtime'); }
        if (!runtime.ready) {
            const d = runtime.diagnostics[0];
            void this.messages.error(`The Pebble runtime terminal cannot start. ${d?.message ?? ''} ${d?.action ?? ''}`.trim(), about('runtime'), 'Open PowerShell').then(choice => {
                if (choice) { void this.openTerminal(undefined, this.profileService.getProfile(FALLBACK_PROFILE)); }
            });
        }
        return runtime.ready;
    }
}
