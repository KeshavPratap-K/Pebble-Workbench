import { inject, injectable, interfaces, postConstruct } from '@theia/core/shared/inversify';
import * as React from '@theia/core/shared/react';
import { FrontendApplicationContribution, ReactWidget, Widget } from '@theia/core/lib/browser';
import { CommonMenus } from '@theia/core/lib/browser/common-menus';
import { WindowService } from '@theia/core/lib/browser/window/window-service';
import { Command, CommandContribution, CommandRegistry } from '@theia/core/lib/common/command';
import { Disposable } from '@theia/core/lib/common/disposable';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { MenuContribution, MenuModelRegistry } from '@theia/core/lib/common/menu';
import { MessageService } from '@theia/core/lib/common/message-service';
import { PreferenceService } from '@theia/core/lib/common/preferences/preference-service';
import { ElectronIpcConnectionProvider } from '@theia/core/lib/electron-browser/messaging/electron-ipc-connection-source';
import { AbstractToolbarContribution } from '@theia/toolbar/lib/browser/abstract-toolbar-contribution';
import { ToolbarContribution } from '@theia/toolbar/lib/browser/toolbar-interfaces';
import { updateRestartBlocker } from '@pebble-workbench/core/lib/app-update';
import { UPDATE_CHANNEL, UPDATE_MODE } from '../common/pebble-preferences.js';
import { PebbleWorkbenchService } from '../common/pebble-runtime-protocol.js';
import { APP_UPDATER_PATH, AppUpdater, AppUpdaterClient, LICENSES_PATH, LicensesFile, UpdateChannel, UpdateMode, UpdateStatus, UpdateStatusSource } from '../common/update-protocol.js';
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

const HTTP_PROXY = 'http.proxy';
/** How often the other windows are asked while the popup is open or a restart waits, and how long an answer may take. */
const ELSEWHERE_INTERVAL_MS = 2000;

/**
 * The window's side of the in-app updater: keeps the main process's status, sends it the settings, and offers
 * the commands. While the main process says `disabled` (no update feed in this build, or not an installed
 * build) nothing is shown: no toolbar item, no menu items. An update never opens anything by itself: the toolbar
 * button shows it, and its popup (UpdatePopup) opens on a click or after Check for Updates….
 */
@injectable()
export class PebbleUpdates implements UpdateStatusSource, FrontendApplicationContribution, CommandContribution, MenuContribution {
    @inject(PreferenceService) protected readonly preferences!: PreferenceService;
    @inject(MessageService) protected readonly messages!: MessageService;
    @inject(WindowService) protected readonly windows!: WindowService;
    @inject(PebbleModel) protected readonly model!: PebbleModel;
    @inject(RuntimeSetupController) protected readonly setup!: RuntimeSetupController;
    @inject(PebbleUpdateClient) protected readonly client!: PebbleUpdateClient;
    @inject(PebbleWorkbenchService) protected readonly service!: PebbleWorkbenchService;
    /** The main process's updater (the smoke test replaces it with a stub). */
    @inject(AppUpdaterProxy) updater!: AppUpdater;

    status: UpdateStatus | undefined;
    /** Restart to Update was chosen while the IDE was busy: it restarts once the work has finished. */
    waiting = false;
    /** What another window is doing, as last asked; a restart closes every window. */
    protected elsewhere: string | undefined;
    protected asking: ReturnType<typeof setTimeout> | undefined;
    protected readonly changed = new Emitter<void>();
    readonly onDidChange = this.changed.event;
    protected popup: UpdatePopup | undefined;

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
        if (!this.pending) { this.closePopup(); }
        this.changed.fire();
    }

    /** There is an update, in the toolbar and in the popup. */
    get pending(): boolean { return !!this.status && ['available', 'downloading', 'ready'].includes(this.status.state); }

    get popupOpen(): boolean { return !!this.popup; }

    openPopup(): void {
        if (!this.pending || this.popup) { return; }
        const popup = this.popup = new UpdatePopup(this, () => {
            if (this.popup === popup) { this.popup = undefined; this.changed.fire(); }
        });
        // A build that starts or ends changes what the popup offers.
        popup.open([this.onDidChange, this.model.onDidChange, this.setup.onDidChange]);
        this.changed.fire();
        void this.followOthers();
    }

    closePopup(): void { this.popup?.dismiss(); }

    get enabled(): boolean { return !!this.status && this.status.state !== 'disabled'; }

    registerCommands(commands: CommandRegistry): void {
        const when = (test: (s: UpdateStatus) => boolean) => () => !!this.status && this.enabled && test(this.status);
        commands.registerCommand(PebbleUpdateCommands.CHECK, {
            execute: () => this.check(),
            isVisible: when(s => s.mode !== 'none'),
            isEnabled: when(s => s.mode !== 'none' && !['checking', 'downloading', 'ready'].includes(s.state)),
        });
        commands.registerCommand(PebbleUpdateCommands.DOWNLOAD, { execute: () => this.download(), isVisible: when(s => s.state === 'available' && !s.notifyOnly), isEnabled: when(s => s.state === 'available' && !s.notifyOnly) });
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
        } else if (this.pending) {
            this.openPopup();
        } else if (s.state === 'error' || s.lastResult === 'failed') {
            void this.messages.warn('Pebble Workbench could not check for updates. Check the network connection and try again later.');
        }
    }

    /** From the popup; a failed download is offered there again (UpdateStatus.downloadFailed). */
    async download(): Promise<void> {
        try {
            this.onStatus(await this.updater.download());
        } catch (e) {
            void this.messages.error(`The update could not be downloaded. ${(e as Error).message}`);
        }
    }

    /**
     * Never restarts during work: a build, run, Runtime Setup step or watch install is waited for, but only after the
     * user chose that (`whenFinished`). Otherwise the popup gives the reason and offers it.
     */
    async restart(whenFinished = false): Promise<void> {
        if (this.status?.state !== 'ready' || this.waiting) { return; }
        await this.askOthers();
        if (this.status?.state !== 'ready' || this.waiting) { return; }
        if (this.busyReason()) {
            if (!whenFinished) { this.openPopup(); return; }
            this.setWaiting(true);
            void this.followOthers();
            await this.idle();
            // The user cancelled it meanwhile.
            if (!this.waiting) { return; }
            this.setWaiting(false);
            // Asks the other windows again: their last answer can be two seconds old.
            return this.restart(true);
        }
        this.closePopup();
        // Quitting stops the emulators this IDE started and asks about unsaved files, as File > Exit does; the
        // installer runs once every window has closed.
        try {
            await this.updater.restart();
        } catch (e) {
            void this.messages.error(`Pebble Workbench could not restart to update. ${(e as Error).message}`);
        }
    }

    cancelRestart(): void { this.setWaiting(false); }

    busyReason(): string | undefined {
        return updateRestartBlocker({ operation: this.model.state.operation, setupActive: this.setup.active, watchPhase: this.model.watch.phase }) ?? this.elsewhere;
    }

    /** Asks what the other windows do. A backend that does not answer does not hold up the restart. */
    protected async askOthers(): Promise<void> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const answer = await Promise.race([
            this.service.unfinishedElsewhere().catch(() => undefined),
            new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), ELSEWHERE_INTERVAL_MS); }),
        ]);
        clearTimeout(timer);
        if (answer !== this.elsewhere) { this.elsewhere = answer; this.changed.fire(); }
    }

    /** Other windows report nothing here, so they are asked again and again while it matters. */
    protected async followOthers(): Promise<void> {
        clearTimeout(this.asking);
        await this.askOthers();
        clearTimeout(this.asking);
        if (this.popup || this.waiting) { this.asking = setTimeout(() => { void this.followOthers(); }, ELSEWHERE_INTERVAL_MS); }
    }

    /** The work has finished, or the waiting was cancelled. */
    protected idle(): Promise<void> {
        return new Promise(resolve => {
            const listeners = [this.model.onDidChange(() => test()), this.setup.onDidChange(() => test()), this.onDidChange(() => test())];
            const test = () => {
                if (this.waiting && this.busyReason()) { return; }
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
}

const POPUP_ID = 'pebble-update-popup';
const BUTTON = '#main-toolbar .pebble-update-item';

/**
 * The popup of the toolbar button: the version, what it brings, and the one next step. Not modal: Escape, a click
 * elsewhere or Tab past its end close it. Without the button (the toolbar is hidden) it opens at the window's top right.
 */
class UpdatePopup extends ReactWidget {
    /** What had the focus, for a popup without its button. */
    protected readonly before = document.activeElement;

    constructor(protected readonly updates: PebbleUpdates, protected readonly closed: () => void) {
        super();
        this.id = POPUP_ID;
        this.addClass('pebble-update-popup');
        this.node.tabIndex = -1;
        this.node.setAttribute('role', 'dialog');
        this.node.setAttribute('aria-labelledby', `${POPUP_ID}-heading`);
        this.node.setAttribute('aria-describedby', `${POPUP_ID}-text`);
    }

    /** Undefined while the toolbar is hidden. */
    protected get button(): HTMLElement | undefined {
        const button = document.querySelector<HTMLElement>(BUTTON);
        return button?.offsetWidth ? button : undefined;
    }

    /** Shows it and renders it again on each of `changes`. */
    open(changes: Event<unknown>[]): void {
        for (const change of changes) { this.toDispose.push(change(() => this.update())); }
        const listen = <K extends keyof WindowEventMap>(type: K, listener: (event: WindowEventMap[K]) => void) => {
            // Capturing on the window: before Theia's keybindings, which give Escape to a notification first.
            window.addEventListener(type, listener, true);
            this.toDispose.push(Disposable.create(() => window.removeEventListener(type, listener, true)));
        };
        listen('pointerdown', e => {
            const target = e.target as Node;
            // The button closes it itself.
            if (this.node.contains(target) || this.button?.contains(target)) { return; }
            this.dismiss(false);
            // What was clicked gets the focus; if it takes none, the button has it again.
            setTimeout(() => { if (document.activeElement === document.body) { this.button?.focus(); } });
        });
        listen('keydown', e => this.onKey(e));
        // A click into an extension's page (an iframe) is not seen here.
        listen('blur', e => { if (e.target === window && document.activeElement instanceof HTMLIFrameElement) { this.dismiss(false); } });
        listen('resize', () => this.place());
        Widget.attach(this, document.body);
        this.place();
        this.update();
        this.node.focus();
    }

    /** Closes it. The focus goes back to the button, unless the user put it somewhere else. */
    dismiss(refocus = true): void {
        if (this.isDisposed) { return; }
        const { button, before } = this;
        this.dispose();
        this.closed();
        if (refocus) { (button ?? (before instanceof HTMLElement ? before : undefined))?.focus(); }
    }

    protected onKey(event: KeyboardEvent): void {
        const stop = () => { event.preventDefault(); event.stopPropagation(); };
        if (event.key === 'Escape') { stop(); this.dismiss(); return; }
        if (event.key !== 'Tab' || !this.node.contains(document.activeElement)) { return; }
        const stops = [...this.node.querySelectorAll<HTMLElement>('button:not(:disabled)')];
        const at = stops.indexOf(document.activeElement as HTMLElement);
        if (event.shiftKey ? at <= 0 : at === stops.length - 1) { stop(); this.dismiss(); }
    }

    /** Under the button, its right edge on the button's, and always inside the window. */
    protected place(): void {
        const margin = 8, anchor = this.button?.getBoundingClientRect();
        const width = this.node.offsetWidth, room = window.innerWidth - width - margin;
        const top = anchor ? anchor.bottom + 6 : 48;
        this.node.style.left = `${Math.max(margin, Math.min(anchor ? anchor.right - width : room, room))}px`;
        this.node.style.top = `${top}px`;
        this.node.style.maxHeight = `${Math.max(120, window.innerHeight - top - margin)}px`;
    }

    /** After each rendering: the button may have moved with its label, and a pressed button may be gone with the focus. */
    protected readonly rendered = (): void => {
        if (this.isDisposed) { return; }
        this.place();
        if (document.activeElement === document.body) { this.node.focus(); }
    };

    protected render(): React.ReactNode {
        return <UpdatePopupContent updates={this.updates} rendered={this.rendered} />;
    }
}

function UpdatePopupContent({ updates, rendered }: { updates: PebbleUpdates; rendered: () => void }): React.ReactElement | null {
    React.useEffect(rendered);
    const s = updates.status;
    if (!s) { return null; }
    const later = (label: string) => <button className='theia-button secondary' onClick={() => updates.closePopup()}>{label}</button>;
    const main = (label: string, action: () => void) => <button className='theia-button main' onClick={action}>{label}</button>;
    const reason = s.state === 'ready' ? updates.busyReason() : undefined;
    let text: string, buttons: React.ReactNode;
    if (s.state === 'available' && s.notifyOnly) {
        text = 'Available. Download the .deb package from the release page and install it with apt.';
        buttons = <>{later('Later')}{s.releaseNotesUrl && main('Open release page', () => { updates.openReleaseNotes(); updates.closePopup(); })}</>;
    } else if (s.state === 'available') {
        text = s.downloadFailed ? 'The download did not finish. Check the network connection and try again.'
            : s.downloadSize ? `Available · up to ${Math.max(1, Math.round(s.downloadSize / 1e6))} MB` : 'Available';
        buttons = <>{later('Later')}{main(s.downloadFailed ? 'Try again' : 'Download', () => { void updates.download(); })}</>;
    } else if (s.state === 'downloading') {
        text = `Downloading ${s.percent ?? 0}%`;
        buttons = later('Close');
    } else if (updates.waiting) {
        text = `${reason ?? ''} Pebble Workbench restarts when it has finished.`.trim();
        buttons = <><button className='theia-button secondary' onClick={() => updates.cancelRestart()}>Do not restart</button>{main('Close', () => updates.closePopup())}</>;
    } else {
        text = reason ? `Ready to install. ${reason}` : 'Ready. It installs when you restart or close the app.';
        buttons = <>{later('Later')}{main(reason ? 'Restart when finished' : 'Restart', () => { void updates.restart(!!reason); })}</>;
    }
    return <>
        <div className='pebble-summary'>
            <span className={`pebble-summary-icon codicon ${s.downloadFailed ? 'warning codicon-warning' : 'codicon-arrow-circle-down'}`} aria-hidden='true' />
            <div className='pebble-summary-text'>
                <h2 id={`${POPUP_ID}-heading`}>{s.version ? `Version ${s.version}` : 'Update'}</h2>
                <p id={`${POPUP_ID}-text`} role={s.state === 'downloading' ? undefined : 'status'}>{text}</p>
            </div>
        </div>
        {s.state === 'downloading' && <progress max={100} value={s.percent ?? 0} aria-label='Download progress' />}
        {!!s.notes?.length && <ul className='pebble-update-notes' aria-label='Changes'>{s.notes.map((note, i) => <li key={i}>{note}</li>)}</ul>}
        <div className='pebble-footer'>
            {s.releaseNotesUrl && !s.notifyOnly && <button className='pebble-link-button' title={s.releaseNotesUrl} onClick={() => updates.openReleaseNotes()}>Release notes</button>}
            {buttons}
        </div>
    </>;
}

/** The toolbar's right end: nothing while there is nothing to do, then Update available, Downloading n %, Restart to update. It opens the popup. */
@injectable()
export class PebbleUpdateToolbarItem extends AbstractToolbarContribution {
    id = UPDATE_TOOLBAR_ITEM_ID;
    @inject(PebbleUpdates) protected readonly updates!: PebbleUpdates;

    @postConstruct()
    protected init(): void { this.updates.onDidChange(() => this.didChangeEmitter.fire()); }

    render(): React.ReactNode {
        const { updates } = this, s = updates.status;
        if (!s || !updates.pending) { return null; }
        const [label, title] = s.state === 'available' ? ['Update available', `Pebble Workbench ${s.version ?? ''} is available`]
            : s.state === 'downloading' ? [`Downloading ${s.percent ?? 0}%`, `Downloading Pebble Workbench ${s.version ?? ''}`]
                : updates.waiting ? ['Restart when finished', 'Pebble Workbench restarts to update when the current work has finished']
                    : ['Restart to update', `Pebble Workbench ${s.version ?? ''} is ready`];
        return <button className='pebble-update-item' data-state={s.state} title={title} aria-haspopup='dialog' aria-expanded={updates.popupOpen}
            aria-controls={updates.popupOpen ? POPUP_ID : undefined} onClick={() => updates.popupOpen ? updates.closePopup() : updates.openPopup()}>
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
    bind(LicensesFile).toDynamicValue(ctx => ElectronIpcConnectionProvider.createProxy<LicensesFile>(ctx.container, LICENSES_PATH)).inSingletonScope();
    for (const id of [FrontendApplicationContribution, CommandContribution, MenuContribution]) { bind(id).toService(PebbleUpdates); }
    bind(PebbleUpdateToolbarItem).toSelf().inSingletonScope();
    bind(ToolbarContribution).toService(PebbleUpdateToolbarItem);
}
