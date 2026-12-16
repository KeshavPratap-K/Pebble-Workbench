import { inject, injectable, interfaces, postConstruct } from '@theia/core/shared/inversify';
import * as React from '@theia/core/shared/react';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { ConfirmDialog } from '@theia/core/lib/browser/dialogs';
import { CommonMenus } from '@theia/core/lib/browser/common-menus';
import { WindowService } from '@theia/core/lib/browser/window/window-service';
import { Command, CommandContribution, CommandRegistry } from '@theia/core/lib/common/command';
import { Emitter } from '@theia/core/lib/common/event';
import { MenuContribution, MenuModelRegistry } from '@theia/core/lib/common/menu';
import { MessageService } from '@theia/core/lib/common/message-service';
import { PreferenceService } from '@theia/core/lib/common/preferences/preference-service';
import { ElectronIpcConnectionProvider } from '@theia/core/lib/electron-browser/messaging/electron-ipc-connection-source';
import { AbstractToolbarContribution } from '@theia/toolbar/lib/browser/abstract-toolbar-contribution';
import { ToolbarContribution } from '@theia/toolbar/lib/browser/toolbar-interfaces';
import { updateRestartBlocker } from '@pebble-workbench/core/lib/app-update';
import { UPDATE_CHANNEL, UPDATE_MODE } from '../common/pebble-preferences.js';
import { APP_UPDATER_PATH, AppUpdater, AppUpdaterClient, UpdateChannel, UpdateMode, UpdateStatus, UpdateStatusSource } from '../common/update-protocol.js';
import { PebbleModel } from '../browser/pebble-model.js';
import { RuntimeSetupController } from '../browser/pebble-setup-controller.js';
import { UPDATE_TOOLBAR_ITEM_ID } from '../browser/pebble-toolbar.js';

export namespace PebbleUpdateCommands {
    export const CHECK: Command = { id: 'pebble.update.check', label: 'Check for Updates…' };
    export const DOWNLOAD: Command = { id: 'pebble.update.download', label: 'Download Update' };
    export const RESTART: Command = { id: 'pebble.update.restart', label: 'Restart to Update' };
    export const RELEASE_NOTES: Command = { id: 'pebble.update.releaseNotes', label: 'Release Notes' };
}

const AppUpdaterProxy = Symbol('AppUpdaterProxy');

/** Receives the main process's status updates. */
@injectable()
export class PebbleUpdateClient implements AppUpdaterClient {
    protected readonly received = new Emitter<UpdateStatus>();
    readonly onDidReceive = this.received.event;
    onStatus(status: UpdateStatus): void { this.received.fire(status); }
}

/** localStorage, for all windows: the versions whose "ready" notification was shown. */
const NOTIFIED_KEY = 'pebble.update.notified';
const HTTP_PROXY = 'http.proxy';

/**
 * The window's side of the in-app updater: keeps the main process's status, sends it the settings, and offers
 * the commands. While the main process says `disabled` (no update feed in this build, or not an installed
 * build) nothing is shown: no toolbar item, no menu items, no notification.
 */
@injectable()
export class PebbleUpdates implements UpdateStatusSource, FrontendApplicationContribution, CommandContribution, MenuContribution {
    @inject(PreferenceService) protected readonly preferences!: PreferenceService;
    @inject(MessageService) protected readonly messages!: MessageService;
    @inject(WindowService) protected readonly windows!: WindowService;
    @inject(PebbleModel) protected readonly model!: PebbleModel;
    @inject(RuntimeSetupController) protected readonly setup!: RuntimeSetupController;
    @inject(PebbleUpdateClient) protected readonly client!: PebbleUpdateClient;
    /** The main process's updater (the smoke test replaces it with a stub). */
    @inject(AppUpdaterProxy) updater!: AppUpdater;

    status: UpdateStatus | undefined;
    /** Restart to Update was chosen while the IDE was busy: it restarts once the work has finished. */
    waiting = false;
    protected readonly changed = new Emitter<void>();
    readonly onDidChange = this.changed.event;

    @postConstruct()
    protected init(): void {
        this.client.onDidReceive(status => this.onStatus(status));
    }

    onStart(): void {
        void this.preferences.ready.then(() => this.sendSettings());
        this.preferences.onPreferenceChanged(e => {
            if ([UPDATE_MODE, UPDATE_CHANNEL, HTTP_PROXY].includes(e.preferenceName)) { void this.sendSettings(); }
        });
    }

    protected async sendSettings(): Promise<void> {
        try {
            this.onStatus(await this.updater.configure({
                mode: this.preferences.get<UpdateMode>(UPDATE_MODE, 'default'),
                channel: this.preferences.get<UpdateChannel>(UPDATE_CHANNEL, 'alpha'),
                proxy: this.preferences.get<string>(HTTP_PROXY, '') ?? '',
            }));
        } catch (e) {
            console.warn(`[pebble-updater] ${(e as Error).message}`);
        }
    }

    onStatus(status: UpdateStatus): void {
        this.status = status;
        this.changed.fire();
        if (status.state === 'ready' && status.version) { this.notifyReady(status.version, status.releaseNotesUrl); }
    }

    get enabled(): boolean { return !!this.status && this.status.state !== 'disabled'; }

    registerCommands(commands: CommandRegistry): void {
        const when = (test: (s: UpdateStatus) => boolean) => () => !!this.status && this.enabled && test(this.status);
        commands.registerCommand(PebbleUpdateCommands.CHECK, {
            execute: () => this.check(),
            isVisible: when(s => s.mode !== 'none'),
            isEnabled: when(s => s.mode !== 'none' && !['checking', 'downloading', 'ready'].includes(s.state)),
        });
        commands.registerCommand(PebbleUpdateCommands.DOWNLOAD, { execute: () => this.updater.download(), isVisible: when(s => s.state === 'available'), isEnabled: when(s => s.state === 'available') });
        commands.registerCommand(PebbleUpdateCommands.RESTART, { execute: () => this.restart(), isVisible: when(s => s.state === 'ready'), isEnabled: when(s => s.state === 'ready' && !this.waiting) });
        commands.registerCommand(PebbleUpdateCommands.RELEASE_NOTES, { execute: () => this.openReleaseNotes(), isVisible: when(s => !!s.releaseNotesUrl), isEnabled: when(s => !!s.releaseNotesUrl) });
    }

    registerMenus(menus: MenuModelRegistry): void {
        const group = [...CommonMenus.HELP, 'pebble-update'];
        menus.registerMenuAction(group, { commandId: PebbleUpdateCommands.CHECK.id, order: '1' });
        menus.registerMenuAction(group, { commandId: PebbleUpdateCommands.RESTART.id, order: '2' });
        menus.registerMenuAction(group, { commandId: PebbleUpdateCommands.RELEASE_NOTES.id, order: '3' });
    }

    /** Help > Check for Updates…: unlike the automatic checks, it says what it found, also when the check failed. */
    async check(): Promise<void> {
        let s: UpdateStatus;
        try {
            s = await this.updater.check();
        } catch (e) {
            void this.messages.warn(`Pebble Workbench could not check for updates. ${(e as Error).message}`);
            return;
        }
        this.onStatus(s);
        if (s.state === 'idle' && s.lastResult === 'up-to-date') {
            void this.messages.info(`Pebble Workbench ${s.currentVersion} is up to date.`);
        } else if (s.state === 'available' && s.version) {
            const choice = await this.messages.info(`Pebble Workbench ${s.version} is available.`, 'Download', 'Later');
            if (choice === 'Download') { this.onStatus(await this.updater.download()); }
        } else if (s.state === 'error' || s.lastResult === 'failed') {
            void this.messages.warn('Pebble Workbench could not check for updates. Check the network connection and try again later.');
        }
    }

    /** Never restarts during work: a build, run, Runtime Setup step or watch install is waited for, after asking. */
    async restart(): Promise<void> {
        if (this.status?.state !== 'ready' || this.waiting) { return; }
        const reason = this.busyReason();
        if (reason) {
            const wait = await new ConfirmDialog({
                title: 'Restart to Update',
                msg: `${reason} Pebble Workbench restarts to update as soon as it has finished.`,
                ok: 'Restart When Finished', cancel: 'Cancel',
            }).open();
            if (!wait) { return; }
            this.setWaiting(true);
            try { await this.idle(); } finally { this.setWaiting(false); }
            if (this.status?.state !== 'ready') { return; }
        }
        // Quitting stops the emulators this IDE started and asks about unsaved files, as File > Exit does; the
        // installer runs once every window has closed.
        try {
            await this.updater.restart();
        } catch (e) {
            void this.messages.error(`Pebble Workbench could not restart to update. ${(e as Error).message}`);
        }
    }

    protected busyReason(): string | undefined {
        return updateRestartBlocker({ operation: this.model.state.operation, setupActive: this.setup.active, watchPhase: this.model.watch.phase });
    }

    protected idle(): Promise<void> {
        return new Promise(resolve => {
            const listeners = [this.model.onDidChange(() => test()), this.setup.onDidChange(() => test())];
            const test = () => {
                if (this.busyReason()) { return; }
                listeners.forEach(l => l.dispose());
                resolve();
            };
            test();
        });
    }

    protected setWaiting(waiting: boolean): void {
        this.waiting = waiting;
        this.changed.fire();
    }

    openReleaseNotes(): void {
        const url = this.status?.releaseNotesUrl;
        if (url) { this.windows.openNewWindow(url, { external: true }); }
    }

    /** Once per version, in any window: "ready, restart?". */
    protected notifyReady(version: string, notes: string | undefined): void {
        let shown: string[] = [];
        try { shown = JSON.parse(localStorage.getItem(NOTIFIED_KEY) ?? '[]') as string[]; } catch { /* start again */ }
        if (shown.includes(version)) { return; }
        localStorage.setItem(NOTIFIED_KEY, JSON.stringify([...shown, version].slice(-10)));
        const actions = ['Restart Now', 'Later', ...(notes ? ['Release Notes'] : [])];
        void this.messages.info(`Pebble Workbench ${version} is ready. Restart to update?`, ...actions).then(choice => {
            if (choice === 'Restart Now') { void this.restart(); }
            if (choice === 'Release Notes') { this.openReleaseNotes(); }
        });
    }
}

/** The toolbar's right end: nothing while there is nothing to do, then Update available, Downloading… n %, Restart to Update. */
@injectable()
export class PebbleUpdateToolbarItem extends AbstractToolbarContribution {
    id = UPDATE_TOOLBAR_ITEM_ID;
    @inject(PebbleUpdates) protected readonly updates!: PebbleUpdates;

    @postConstruct()
    protected init(): void { this.updates.onDidChange(() => this.didChangeEmitter.fire()); }

    render(): React.ReactNode {
        const s = this.updates.status;
        if (!s || !this.updates.enabled) { return null; }
        const label = s.state === 'available' ? 'Update available'
            : s.state === 'downloading' ? `Downloading… ${s.percent ?? 0}%`
                : s.state === 'ready' ? (this.updates.waiting ? 'Restart When Finished' : 'Restart to Update') : undefined;
        if (!label) { return null; }
        const command = s.state === 'available' ? PebbleUpdateCommands.DOWNLOAD.id : s.state === 'ready' ? PebbleUpdateCommands.RESTART.id : undefined;
        const title = s.state === 'available' ? `Pebble Workbench ${s.version ?? ''} is available. Download it.`
            : s.state === 'downloading' ? `Downloading Pebble Workbench ${s.version ?? ''}`
                : this.updates.waiting ? 'Pebble Workbench restarts to update when the current work has finished.' : `Restart to update to Pebble Workbench ${s.version ?? ''}`;
        return <button className='pebble-update-item' data-state={s.state} title={title} disabled={!command || this.updates.waiting}
            onClick={() => command && this.commandService.executeCommand(command)}>
            <span className={`codicon ${s.state === 'downloading' ? 'codicon-loading codicon-modifier-spin' : 'codicon-arrow-circle-down'}`} aria-hidden='true' />
            <span>{label}</span>
            {s.state === 'ready' && <span className='pebble-update-badge' aria-hidden='true' />}
        </button>;
    }
}

export function bindPebbleUpdates(bind: interfaces.Bind): void {
    bind(PebbleUpdateClient).toSelf().inSingletonScope();
    bind(AppUpdaterProxy).toDynamicValue(ctx => ElectronIpcConnectionProvider.createProxy<AppUpdater>(ctx.container, APP_UPDATER_PATH, ctx.container.get(PebbleUpdateClient))).inSingletonScope();
    bind(PebbleUpdates).toSelf().inSingletonScope();
    bind(UpdateStatusSource).toService(PebbleUpdates);
    for (const id of [FrontendApplicationContribution, CommandContribution, MenuContribution]) { bind(id).toService(PebbleUpdates); }
    bind(PebbleUpdateToolbarItem).toSelf().inSingletonScope();
    bind(ToolbarContribution).toService(PebbleUpdateToolbarItem);
}
