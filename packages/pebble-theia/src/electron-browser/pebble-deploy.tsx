import { inject, injectable } from '@theia/core/shared/inversify';
import * as React from '@theia/core/shared/react';
import { ApplicationShell, LocalStorageService, NavigatableWidget, Saveable } from '@theia/core/lib/browser';
import { ReactDialog } from '@theia/core/lib/browser/dialogs/react-dialog';
import { WindowService } from '@theia/core/lib/browser/window/window-service';
import { CommandContribution, CommandRegistry } from '@theia/core/lib/common/command';
import { MessageService } from '@theia/core/lib/common/message-service';
import { Disposable } from '@theia/core/lib/common/disposable';
import URI from '@theia/core/lib/common/uri';
import '@theia/core/lib/electron-common/electron-api';
import { FileDialogService } from '@theia/filesystem/lib/browser/file-dialog/file-dialog-service';
import { WorkspaceTrustService } from '@theia/workspace/lib/browser/workspace-trust-service';
import { ArtifactStatus, PebbleWorkbenchService, WatchConnection, WatchState } from '../common/pebble-runtime-protocol.js';
import { SHOW_IN_FOLDER } from '../common/screenshot-protocol.js';
import { PebbleCommands, PebbleContribution } from '../browser/pebble-contribution.js';
import { chooseAction, confirmAction } from '../browser/pebble-dialog.js';
import { PebbleModel } from '../browser/pebble-model.js';
import { PebbleNotificationManager, SAVED, about } from '../browser/pebble-notifications.js';

/** Official site; cloud.repebble.com, which pebble-tool uses, redirects here. */
export const CLOUDPEBBLE_URL = 'https://cloudpebble.repebble.com/';

const CHOICES_KEY = 'pebble.installOnWatch';
interface WatchChoices { kind: WatchConnection['kind']; address: string; build: boolean; logs: boolean }
const DEFAULT_CHOICES: WatchChoices = { kind: 'cloudpebble', address: '', build: true, logs: false };

/** Same rule as parsePhoneAddress in core, which has the last word; here it only guides the input. */
const PHONE_ADDRESS_RE = /^((25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(25[0-5]|2[0-4]\d|1?\d?\d)(:\d{1,5})?$/;

/**
 * Export PBW, Install on Watch, the watch's logs and Open CloudPebble. These are separate things: a copy
 * of the built file, an installation through the phone's Developer Connection, and a web IDE. Nothing
 * here uploads sources or publishes.
 */
@injectable()
export class PebbleDeployContribution implements CommandContribution {
    @inject(PebbleWorkbenchService) protected readonly service!: PebbleWorkbenchService;
    @inject(PebbleModel) protected readonly model!: PebbleModel;
    @inject(PebbleContribution) protected readonly pebble!: PebbleContribution;
    @inject(ApplicationShell) protected readonly shell!: ApplicationShell;
    @inject(FileDialogService) protected readonly fileDialog!: FileDialogService;
    @inject(LocalStorageService) protected readonly storage!: LocalStorageService;
    @inject(MessageService) protected readonly messages!: MessageService;
    @inject(PebbleNotificationManager) protected readonly notifications!: PebbleNotificationManager;
    @inject(WindowService) protected readonly windows!: WindowService;
    @inject(WorkspaceTrustService) protected readonly trust!: WorkspaceTrustService;

    protected dialog: InstallOnWatchDialog | undefined;
    protected exporting = false;
    protected opening = false;

    registerCommands(commands: CommandRegistry): void {
        // A package builds to dist.zip, so it has no .pbw to export or install.
        const ready = () => !!this.model.project && this.model.project.projectType !== 'package';
        commands.registerCommand(PebbleCommands.EXPORT_PBW, { execute: () => this.exportPbw(), isEnabled: () => ready() && this.model.state.operation === 'none' });
        commands.registerCommand(PebbleCommands.INSTALL_ON_WATCH, { execute: () => this.openDialog(), isEnabled: ready });
        commands.registerCommand(PebbleCommands.START_WATCH_LOGS, { execute: () => this.startLogs(), isEnabled: () => this.model.watch.logs === 'off' && this.model.watch.phase === 'idle' });
        commands.registerCommand(PebbleCommands.STOP_WATCH_LOGS, { execute: () => this.service.stopWatchLogs(), isEnabled: () => this.model.watch.logs !== 'off' });
        commands.registerCommand(PebbleCommands.OPEN_CLOUDPEBBLE, { execute: () => this.windows.openNewWindow(CLOUDPEBBLE_URL, { external: true }) });
    }

    /** The artifact, with editors that are not saved yet taken into account. */
    async status(): Promise<ArtifactStatus> {
        const uri = this.model.projectUri!;
        const status = await this.service.artifactStatus(uri);
        const unsaved = this.shell.widgets.filter(w => Saveable.isDirty(w)).map(w => NavigatableWidget.getUri(w)).find(u => u && new URI(uri).isEqualOrParent(u));
        return unsaved && status.state === 'current' ? { ...status, state: 'changed', reason: `${unsaved.path.base} has changes that are not saved or built.` } : status;
    }

    protected async exportPbw(): Promise<void> {
        const uri = this.model.projectUri;
        if (!uri || this.exporting) { return; }
        this.exporting = true;
        this.notifications.clearKind('export');
        try {
            let status = await this.status();
            let build = false;
            if (status.state === 'none') {
                build = await confirmAction({ title: 'Export PBW', question: 'Build it now?', text: status.reason, icon: 'package', ok: 'Build and export' });
                if (!build) { return; }
            } else if (status.state !== 'current') {
                const choice = await chooseAction({
                    title: 'Export PBW', question: 'Build again before the export?', text: `${status.reason} The existing file (${when(status)}) may not match your sources.`,
                    other: 'Export existing file', ok: 'Build and export',
                });
                if (!choice) { return; }
                build = choice === 'ok';
            }
            if (build) {
                if (!(await this.pebble.saveAndBuild())?.ok) { return; }
                status = await this.status();
            }
            if (!status.sha256) { void this.messages.error(`Nothing was exported. ${status.reason}`, about('export')); return; }
            const { project } = this.model;
            // eslint-disable-next-line no-control-regex
            const name = [project?.displayName ?? project?.name, status.info?.version].filter(Boolean).join(' ').replace(/[<>:"/\\|?*\x00-\x1f]+/g, '-').replace(/[. ]+$/, '');
            const target = await this.fileDialog.showSaveDialog({ title: 'Export PBW', saveLabel: 'Export', inputValue: `${name || 'app'}.pbw`, filters: { 'Pebble application (.pbw)': ['pbw'] } });
            if (!target) { return; }
            // A just built file can already be outdated again only by an edit during the build: then the backend says so.
            const result = await this.service.exportPbw(uri, target.toString(), { sha256: status.sha256, acceptOutdated: !build && status.state !== 'current' });
            if (!result.ok) { this.pebble.report(result, 'build', 'export'); return; }
            const path = target.path.fsPath();
            const outdated = !build && status.state !== 'current' ? ' It may not match your sources.' : '';
            if (await this.messages.info(`Exported ${path}.${outdated}`, SAVED, SHOW_IN_FOLDER) === SHOW_IN_FOLDER) { window.electronTheiaCore.showItemInFolder(path); }
        } finally {
            this.exporting = false;
        }
    }

    protected async openDialog(): Promise<void> {
        if (this.opening || this.dialog || !this.model.projectUri) { return; }
        // The stored choices are read first; a second request meanwhile must not open a second dialog.
        this.opening = true;
        try {
            this.dialog = new InstallOnWatchDialog(this, this.model, this.service, await this.choices());
        } finally {
            this.opening = false;
        }
        void this.dialog.open().finally(() => { this.dialog = undefined; });
    }

    protected async choices(): Promise<WatchChoices> { return { ...DEFAULT_CHOICES, ...await this.storage.getData<Partial<WatchChoices>>(CHOICES_KEY) }; }
    saveChoices(choices: WatchChoices): void { void this.storage.setData(CHOICES_KEY, choices); }

    /** Build (if wanted), then install, unless `cancelled` says no in between. Resolves with a message for the dialog, or undefined when the phone confirmed it. */
    async install(choices: WatchChoices, shown: ArtifactStatus, cancelled: () => boolean): Promise<string | undefined> {
        const uri = this.model.projectUri!;
        this.notifications.clearKind('watch/install');
        if (!await this.pebble.ensureRuntime()) { return 'The Pebble runtime is not ready.'; }
        if (cancelled()) { return CANCELLED; }
        let status = shown;
        if (choices.build) {
            if (!(await this.pebble.saveAndBuild())?.ok) { return 'The build did not succeed, so nothing was installed.'; }
            status = await this.status();
        } else if (!await this.trust.requestWorkspaceTrust()) {
            return 'This folder is not trusted, so nothing was installed.';
        }
        if (cancelled()) { return CANCELLED; }
        if (!status.sha256) { return status.reason; }
        const result = await this.service.installOnWatch(uri, connectionOf(choices), { sha256: status.sha256, acceptOutdated: !choices.build }, choices.logs);
        if (result.ok) {
            void this.messages.info('App installed on the watch: the phone confirmed it.');
            if (choices.logs) { this.model.showOutput('watch'); }
            return undefined;
        }
        this.pebble.report(result, 'watch', 'watch/install');
        return result.diagnostics.map(d => d.action ? `${d.message} ${d.action}` : d.message).join(' ');
    }

    /** The page opens in the system browser; passwords never come near the IDE. */
    async signIn(): Promise<void> {
        this.notifications.clearKind('watch/sign-in');
        try {
            const started = await this.service.startWatchSignIn();
            if (!started.url) { this.pebble.report(started, 'watch', 'watch/sign-in'); return; }
            this.windows.openNewWindow(started.url, { external: true });
            const result = await this.service.finishWatchSignIn();
            this.pebble.report(result, 'watch', 'watch/sign-in');
            if (result.ok) { void this.messages.info(`Signed in to Pebble${this.model.watch.account.email ? ` as ${this.model.watch.account.email}` : ''}.`); }
        } catch (e) {
            void this.messages.error(`The sign-in did not finish: ${(e as Error).message}`, about('watch/sign-in'));
        }
    }

    async startLogs(choices?: WatchChoices): Promise<void> {
        this.notifications.clearKind('watch/logs');
        const chosen = choices ?? await this.choices();
        if (chosen.kind === 'phone' && !PHONE_ADDRESS_RE.test(chosen.address.trim())) { void this.messages.warn('Enter the phone\'s IP address first (Install on Watch).', about('watch/logs')); return; }
        if (!await this.pebble.ensureRuntime()) { return; }
        this.pebble.report(await this.service.startWatchLogs(connectionOf(chosen)), 'watch', 'watch/logs');
        this.model.showOutput('watch');
    }
}

const connectionOf = (c: WatchChoices): WatchConnection => c.kind === 'phone' ? { kind: 'phone', address: c.address.trim() } : { kind: 'cloudpebble' };
const CANCELLED = 'Installation cancelled.';
const when = (s: ArtifactStatus) => s.builtAt ? `built ${new Date(s.builtAt).toLocaleString()}` : 'build time unknown';

/** What to do on the phone, one short step each. */
const HELP_STEPS: Record<WatchChoices['kind'], string[]> = {
    cloudpebble: [
        'Sign in to the Pebble app on your phone with the same account.',
        'With the watch connected, open Devices, then the menu of the watch.',
        'Turn on Dev Connection.',
    ],
    phone: [
        'Put the phone and this PC on the same network.',
        'In the Pebble app, turn on Settings > Phone > Connectivity > Use LAN developer connection.',
        'Turn on Dev Connection in the menu of the watch, which shows the IP address.',
    ],
};

/** Compact form over the state of the backend; closing it while something runs leaves that running. */
class InstallOnWatchDialog extends ReactDialog<void> {
    protected artifact: ArtifactStatus | undefined;
    protected checkingAccount = false;
    /** True while Build and Install that this dialog started is under way. */
    protected running = false;
    /** Ends the wait of accept() at once; set while the backend does not install yet. */
    protected stopWaiting: (() => void) | undefined;
    protected message: string | undefined;
    protected phase: WatchState['phase'];
    protected showHelp: boolean;
    protected readonly logsButton: HTMLButtonElement;

    constructor(
        protected readonly deploy: PebbleDeployContribution, protected readonly model: PebbleModel,
        protected readonly service: PebbleWorkbenchService, protected readonly choices: WatchChoices,
    ) {
        super({ title: 'Install on Watch' });
        this.addClass('pebble-watch-dialog');
        this.controlPanel.classList.add('pebble-footer');
        this.phase = this.model.watch.phase;
        this.showHelp = this.phase === 'waitingForPhone';
        this.errorMessageNode.id = 'pebble-watch-error';
        this.errorMessageNode.setAttribute('role', 'alert');
        this.logsButton = this.node.ownerDocument.createElement('button');
        this.logsButton.className = 'pebble-link-button';
        this.logsButton.addEventListener('click', () => this.toggleLogs());
        this.controlPanel.appendChild(this.logsButton);
        const cancel = this.appendButton('Cancel', false);
        cancel.dataset.action = 'cancel';
        cancel.addEventListener('click', () => this.cancel());
        this.appendAcceptButton('Build & Install');
        this.toDispose.push(this.model.onDidChange(() => { this.followPhase(); this.update(); }));
        this.toDispose.push(Disposable.create(() => this.deploy.saveChoices(this.choices)));
        this.refreshArtifact();
        if (this.choices.kind === 'cloudpebble') { this.checkAccount(); }
    }

    get value(): void { return undefined; }

    protected get busy(): boolean { return this.running || this.model.watch.phase !== 'idle'; }

    /** The help opens when the phone is needed or could not be reached; after that it is the user's to close. */
    protected followPhase(): void {
        const { phase, last } = this.model.watch, before = this.phase;
        if (phase === before) { return; }
        this.phase = phase;
        const failed = phase === 'idle' && before !== 'signingIn' && !!last && last.outcome !== 'installed' && last.outcome !== 'cancelled';
        if (phase === 'waitingForPhone' || failed) { this.showHelp = true; }
    }

    protected toggleLogs(): void {
        if (this.model.watch.logs !== 'off') { void this.service.stopWatchLogs(); return; }
        this.message = undefined;
        void this.deploy.startLogs(this.choices);
    }

    /** Enter on a button presses that button; anywhere else it installs, as in other dialogs. */
    protected override handleEnter(event: KeyboardEvent): boolean | void {
        return event.target instanceof HTMLButtonElement ? false : super.handleEnter(event);
    }

    protected refreshArtifact(): void {
        void this.deploy.status().then(s => { this.artifact = s; this.update(); }, e => { this.message = `The build could not be checked: ${(e as Error).message}`; this.update(); });
    }

    protected checkAccount(): void {
        if (this.checkingAccount) { return; }
        this.checkingAccount = true;
        this.update();
        void this.service.checkWatchAccount().catch(e => { this.message = `The account could not be checked: ${(e as Error).message}`; })
            .finally(() => { this.checkingAccount = false; this.update(); });
    }

    protected cancel(): void {
        if (!this.busy) { this.close(); return; }
        if (this.running && this.model.state.operation === 'building') { void this.service.cancelBuild(); }
        void this.service.cancelWatch();
        // An installation ends in the backend, which says how. Before it nothing has gone to the watch, so there is nothing to wait for.
        if (this.model.watch.phase === 'idle') { this.stopWaiting?.(); }
    }

    protected override isValid(): string | boolean {
        if (this.busy || this.model.state.operation !== 'none') { return false; }
        if (this.choices.kind === 'phone' && !PHONE_ADDRESS_RE.test(this.choices.address.trim())) {
            return this.choices.address.trim() ? 'This is not an IPv4 address such as 192.168.1.20.' : false;
        }
        return this.choices.build || !!this.artifact?.sha256 ? '' : 'There is no build to install.';
    }

    /** The accept button installs; the dialog stays open until the phone has confirmed. */
    protected override async accept(): Promise<void> {
        if (this.isValid() !== '' || !this.artifact) { return; }
        this.running = true;
        this.message = undefined;
        this.update();
        this.deploy.saveChoices(this.choices);
        let cancelled = false;
        const stopped = new Promise<string>(resolve => { this.stopWaiting = () => { cancelled = true; resolve(CANCELLED); }; });
        try {
            this.message = await Promise.race([this.deploy.install({ ...this.choices }, this.artifact, () => cancelled), stopped]);
            if (this.message === undefined) { this.close(); }
        } catch (e) {
            this.message = (e as Error).message;
        } finally {
            this.running = false;
            this.stopWaiting = undefined;
            if (!this.isDisposed) { this.refreshArtifact(); this.update(); }
        }
    }

    protected set(patch: Partial<WatchChoices>): void {
        Object.assign(this.choices, patch);
        this.message = undefined;
        if (patch.kind === 'cloudpebble' && this.model.watch.account.state === 'unknown') { this.checkAccount(); }
        this.update();
    }

    protected renderArtifact(): React.ReactNode {
        const a = this.artifact;
        const project = this.model.project;
        const dot = !a ? 'busy' : a.state === 'current' ? 'ok' : 'warn';
        const state = !a ? 'Checking the build…' : a.state === 'current' ? 'Build is up to date' : a.reason.replace(/\.$/, '');
        const file = a?.pbw && [a.pbw.split('\\').pop(), when(a), `${Math.ceil((a.size ?? 0) / 1024)} KB`].join('\n');
        return <div className='pebble-summary pebble-watch-app'>
            <span className='codicon codicon-watch' aria-hidden='true' />
            <div>
                <h2>{project?.displayName ?? project?.name}{a?.info?.version && ` ${a.info.version}`}</h2>
                <span className={`pebble-status pebble-artifact${a?.state === 'current' ? ' pebble-muted' : ''}`} data-state={a?.state} title={file}>
                    <span className={`pebble-dot ${dot}`} /><span>{state}{a?.pbw && ` · ${a.info?.platforms.join(', ') || 'no watch'}`}</span></span>
            </div>
        </div>;
    }

    protected renderAccount(): React.ReactNode {
        const { account, phase } = this.model.watch;
        const signedIn = account.state === 'signedIn', unverified = account.state === 'unverified';
        const text = this.checkingAccount ? 'Checking the Pebble account…' : phase === 'signingIn' ? 'Finish the sign-in in your browser.'
            : signedIn ? account.email || 'Signed in'
                : account.state === 'signedOut' ? 'Not signed in'
                    : unverified ? `Signed in earlier, not confirmed now: ${account.detail}` : account.detail ?? 'Not checked';
        const dot = this.checkingAccount || phase === 'signingIn' ? 'busy' : signedIn ? 'ok' : account.state === 'unknown' ? '' : 'warn';
        const disabled = this.busy || this.checkingAccount;
        return <div className='pebble-row pebble-watch-connection'>
            <span className='pebble-status pebble-grow pebble-account' data-state={account.state} title={signedIn ? 'Signed in to Pebble' : undefined}><span className={`pebble-dot ${dot}`} /><span>{text}</span></span>
            {(account.state === 'unknown' || unverified) &&
                <button className='pebble-icon-button codicon codicon-refresh' title='Check the account again' aria-label='Check the account again' disabled={disabled} onClick={() => this.checkAccount()} />}
            <button className={signedIn || unverified ? 'pebble-link-button' : 'theia-button secondary'} data-action='sign-in' title='Opens Pebble&apos;s sign-in page in your browser' disabled={disabled} onClick={() => this.deploy.signIn()}>
                {signedIn ? 'Switch account' : unverified ? 'Sign in again' : 'Sign In'}</button>
        </div>;
    }

    protected renderConnection(): React.ReactNode {
        const { kind, address } = this.choices;
        const invalid = !!address.trim() && !PHONE_ADDRESS_RE.test(address.trim());
        const option = (id: WatchChoices['kind'], label: string) =>
            <button data-connection={id} className={kind === id ? 'active' : ''} aria-pressed={kind === id} disabled={this.busy} onClick={() => this.set({ kind: id })}>{label}</button>;
        return <div>
            <div className='pebble-segmented' role='group' aria-label='Connection'>{option('cloudpebble', 'CloudPebble')}{option('phone', 'Local network')}</div>
            {kind === 'cloudpebble' ? this.renderAccount() : <>
                <div className='pebble-row pebble-watch-connection'><label htmlFor='pebble-phone-address'>Phone IP</label>
                    <input id='pebble-phone-address' className='theia-input pebble-grow' data-field='address' placeholder='192.168.1.20' spellCheck={false} aria-invalid={invalid} aria-describedby={invalid ? 'pebble-watch-error' : undefined}
                        value={address} disabled={this.busy} onChange={e => this.set({ address: e.currentTarget.value })} />
                </div>
                <p className='pebble-hint'><span className='codicon codicon-warning' aria-hidden='true' /><span>This connection has no sign-in, so use it only on networks you trust.</span></p>
            </>}
            <button className='pebble-link-button pebble-watch-help' data-action='help' aria-expanded={this.showHelp} aria-controls='pebble-watch-steps' onClick={() => { this.showHelp = !this.showHelp; this.update(); }}>
                <span className={`codicon codicon-chevron-${this.showHelp ? 'down' : 'right'}`} aria-hidden='true' />How to connect your watch</button>
            <ol id='pebble-watch-steps' hidden={!this.showHelp}>{HELP_STEPS[kind].map(step => <li key={step}>{step}</li>)}</ol>
        </div>;
    }

    protected renderOptions(): React.ReactNode {
        const option = (field: 'build' | 'logs', label: string) =>
            <label className='pebble-check'><input type='checkbox' data-field={field} checked={this.choices[field]} disabled={this.busy} onChange={e => this.set({ [field]: e.currentTarget.checked })} />{label}</label>;
        return <div className='pebble-watch-options'>{option('build', 'Build first')}{option('logs', 'Show logs after install')}</div>;
    }

    protected renderProgress(): React.ReactNode {
        const { phase, logs } = this.model.watch;
        const cloud = this.choices.kind === 'cloudpebble';
        const text = this.running && this.model.state.operation === 'building' ? 'Building…'
            : phase === 'signingIn' ? 'Waiting for the sign-in in your browser…'
                : phase === 'connecting' ? `Connecting to ${cloud ? 'CloudPebble' : 'the phone'}…`
                    : phase === 'waitingForPhone' ? 'Waiting for the phone: turn on Dev Connection in the Pebble app.'
                        : phase === 'waitingForWatch' ? 'The phone is connected. Waiting for the watch…'
                            : phase === 'installing' ? 'Installing…' : this.running ? 'Preparing…' : undefined;
        if (text) { return <div className='pebble-row pebble-watch-progress' data-phase={phase} role='status'><span className='pebble-status'><span className='pebble-dot busy' />{text}</span></div>; }
        if (this.message) { return <div className='pebble-diagnostic error pebble-watch-result' role='alert'>{this.message}</div>; }
        return logs !== 'off' && <div className='pebble-row pebble-watch-progress' role='status'><span className='pebble-status'><span className={`pebble-dot ${logs === 'receiving' ? 'ok' : 'busy'}`} />
            {logs === 'receiving' ? 'Receiving logs from the watch.' : 'The log stream runs; no line has arrived yet.'}</span></div>;
    }

    protected render(): React.ReactNode {
        if (this.acceptButton) { this.acceptButton.textContent = this.choices.build ? 'Build & Install' : this.artifact && this.artifact.state !== 'current' ? 'Install Existing Build' : 'Install'; }
        const logging = this.model.watch.logs !== 'off';
        this.logsButton.textContent = logging ? 'Stop logs' : 'View logs only';
        this.logsButton.title = logging ? 'Stop Physical Watch Logs' : 'Physical Watch Logs, without installing';
        this.logsButton.dataset.action = logging ? 'stop-logs' : 'start-logs';
        this.logsButton.disabled = !logging && this.busy;
        return <div className='pebble-panel'>
            <div className='pebble-watch-body'>{this.renderArtifact()}{this.renderConnection()}{this.renderOptions()}</div>
            {this.renderProgress()}
        </div>;
    }
}
