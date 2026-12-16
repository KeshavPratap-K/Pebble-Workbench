import { inject, injectable } from '@theia/core/shared/inversify';
import * as React from '@theia/core/shared/react';
import { ApplicationShell, ConfirmDialog, ConfirmSaveDialog, LocalStorageService, NavigatableWidget, Saveable } from '@theia/core/lib/browser';
import { ReactDialog } from '@theia/core/lib/browser/dialogs/react-dialog';
import { WindowService } from '@theia/core/lib/browser/window/window-service';
import { CommandContribution, CommandRegistry } from '@theia/core/lib/common/command';
import { MessageService } from '@theia/core/lib/common/message-service';
import { Disposable } from '@theia/core/lib/common/disposable';
import URI from '@theia/core/lib/common/uri';
import '@theia/core/lib/electron-common/electron-api';
import { FileDialogService } from '@theia/filesystem/lib/browser/file-dialog/file-dialog-service';
import { WorkspaceTrustService } from '@theia/workspace/lib/browser/workspace-trust-service';
import { ArtifactStatus, PebbleWorkbenchService, WatchConnection } from '../common/pebble-runtime-protocol.js';
import { PebbleCommands, PebbleContribution } from '../browser/pebble-contribution.js';
import { PebbleModel } from '../browser/pebble-model.js';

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
        try {
            let status = await this.status();
            let build = false;
            if (status.state === 'none') {
                build = !!await new ConfirmDialog({ title: 'Export PBW', msg: `${status.reason} Build it now?`, ok: 'Build and Export', cancel: 'Cancel' }).open();
                if (!build) { return; }
            } else if (status.state !== 'current') {
                const choice = await new ConfirmSaveDialog({
                    title: 'Export PBW', msg: `${status.reason} The existing file (${when(status)}) may not match your sources.`,
                    save: 'Build and Export', dontSave: 'Export Existing File', cancel: 'Cancel',
                } as ConstructorParameters<typeof ConfirmSaveDialog>[0]).open();
                if (choice === undefined) { return; }
                build = choice;
            }
            if (build) {
                if (!(await this.pebble.saveAndBuild())?.ok) { return; }
                status = await this.status();
            }
            if (!status.sha256) { void this.messages.error(`Nothing was exported. ${status.reason}`); return; }
            const { project } = this.model;
            // eslint-disable-next-line no-control-regex
            const name = [project?.displayName ?? project?.name, status.info?.version].filter(Boolean).join(' ').replace(/[<>:"/\\|?*\x00-\x1f]+/g, '-').replace(/[. ]+$/, '');
            const target = await this.fileDialog.showSaveDialog({ title: 'Export PBW', saveLabel: 'Export', inputValue: `${name || 'app'}.pbw`, filters: { 'Pebble application (.pbw)': ['pbw'] } });
            if (!target) { return; }
            // A just built file can already be outdated again only by an edit during the build: then the backend says so.
            const result = await this.service.exportPbw(uri, target.toString(), { sha256: status.sha256, acceptOutdated: !build && status.state !== 'current' });
            if (!result.ok) { this.pebble.report(result, 'build'); return; }
            const path = target.path.fsPath();
            const outdated = !build && status.state !== 'current' ? ' It may not match your sources.' : '';
            if (await this.messages.info(`Exported ${path}.${outdated}`, 'Show in Explorer') === 'Show in Explorer') { window.electronTheiaCore.showItemInFolder(path); }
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

    /** Build (if wanted), then install. Resolves with a message for the dialog, or undefined when the phone confirmed it. */
    async install(choices: WatchChoices, shown: ArtifactStatus): Promise<string | undefined> {
        const uri = this.model.projectUri!;
        if (!await this.pebble.ensureRuntime()) { return 'The Pebble runtime is not ready.'; }
        let status = shown;
        if (choices.build) {
            if (!(await this.pebble.saveAndBuild())?.ok) { return 'The build did not succeed, so nothing was installed.'; }
            status = await this.status();
        } else if (!await this.trust.requestWorkspaceTrust()) {
            return 'This folder is not trusted, so nothing was installed.';
        }
        if (!status.sha256) { return status.reason; }
        const result = await this.service.installOnWatch(uri, connectionOf(choices), { sha256: status.sha256, acceptOutdated: !choices.build }, choices.logs);
        if (result.ok) {
            void this.messages.info('App installed on the watch: the phone confirmed it.');
            if (choices.logs) { this.model.showOutput('watch'); }
            return undefined;
        }
        this.pebble.report(result, 'watch');
        return result.diagnostics.map(d => d.action ? `${d.message} ${d.action}` : d.message).join(' ');
    }

    /** The page opens in the system browser; passwords never come near the IDE. */
    async signIn(): Promise<void> {
        try {
            const started = await this.service.startWatchSignIn();
            if (!started.url) { this.pebble.report(started, 'watch'); return; }
            this.windows.openNewWindow(started.url, { external: true });
            const result = await this.service.finishWatchSignIn();
            this.pebble.report(result, 'watch');
            if (result.ok) { void this.messages.info(`Signed in to Pebble${this.model.watch.account.email ? ` as ${this.model.watch.account.email}` : ''}.`); }
        } catch (e) {
            void this.messages.error(`The sign-in did not finish: ${(e as Error).message}`);
        }
    }

    async startLogs(choices?: WatchChoices): Promise<void> {
        const chosen = choices ?? await this.choices();
        if (chosen.kind === 'phone' && !PHONE_ADDRESS_RE.test(chosen.address)) { void this.messages.warn('Enter the phone\'s IP address first (Install on Watch).'); return; }
        if (!await this.pebble.ensureRuntime()) { return; }
        this.pebble.report(await this.service.startWatchLogs(connectionOf(chosen)), 'watch');
        this.model.showOutput('watch');
    }
}

const connectionOf = (c: WatchChoices): WatchConnection => c.kind === 'phone' ? { kind: 'phone', address: c.address.trim() } : { kind: 'cloudpebble' };
const when = (s: ArtifactStatus) => s.builtAt ? `built ${new Date(s.builtAt).toLocaleString()}` : 'build time unknown';

/** Compact form over the state of the backend; closing it while something runs leaves that running. */
class InstallOnWatchDialog extends ReactDialog<void> {
    protected artifact: ArtifactStatus | undefined;
    protected checkingAccount = false;
    /** True while Build and Install that this dialog started is under way. */
    protected running = false;
    protected message: string | undefined;

    constructor(
        protected readonly deploy: PebbleDeployContribution, protected readonly model: PebbleModel,
        protected readonly service: PebbleWorkbenchService, protected readonly choices: WatchChoices,
    ) {
        super({ title: 'Install on Watch' });
        this.addClass('pebble-watch-dialog');
        const cancel = this.appendButton('Cancel', false);
        cancel.dataset.action = 'cancel';
        cancel.addEventListener('click', () => this.cancel());
        this.appendAcceptButton('Build & Install');
        this.toDispose.push(this.model.onDidChange(() => this.update()));
        this.toDispose.push(Disposable.create(() => this.deploy.saveChoices(this.choices)));
        this.refreshArtifact();
        if (this.choices.kind === 'cloudpebble') { this.checkAccount(); }
    }

    get value(): void { return undefined; }

    protected get busy(): boolean { return this.running || this.model.watch.phase !== 'idle'; }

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
        try {
            this.message = await this.deploy.install(this.choices, this.artifact);
            if (this.message === undefined) { this.close(); }
        } catch (e) {
            this.message = (e as Error).message;
        } finally {
            this.running = false;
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
        return <section className='pebble-section'>
            <div className='pebble-row'><span className='pebble-label'>App</span><span className='pebble-grow pebble-ellipsis'>{project?.displayName ?? project?.name}{a?.info?.version && ` ${a.info.version}`}</span></div>
            <div className='pebble-row'><span className='pebble-label'>Build</span>
                <span className='pebble-status pebble-grow pebble-artifact' data-state={a?.state} title={a?.pbw}><span className={`pebble-dot ${dot}`} /><span>{a ? a.reason : 'Checking…'}</span></span>
            </div>
            {a?.pbw && <div className='pebble-muted pebble-small pebble-watch-indent'>{a.pbw.split('\\').pop()}, {when(a)}, {Math.ceil((a.size ?? 0) / 1024)} KB, for {a.info?.platforms.join(', ') || 'no watch'}</div>}
            <div className='pebble-row pebble-watch-indent'>
                <label className='pebble-check'><input type='checkbox' data-field='build' checked={this.choices.build} disabled={this.busy} onChange={e => this.set({ build: e.currentTarget.checked })} />Build before installing</label>
            </div>
        </section>;
    }

    protected renderAccount(): React.ReactNode {
        const { account, phase } = this.model.watch;
        const text = this.checkingAccount ? 'Checking the Pebble account…' : phase === 'signingIn' ? 'Finish the sign-in in your browser.'
            : account.state === 'signedIn' ? `Signed in${account.email ? ` as ${account.email}` : ''}`
                : account.state === 'signedOut' ? 'Not signed in'
                    : account.state === 'unverified' ? `Signed in earlier, not confirmed now: ${account.detail}` : account.detail ?? 'Not checked';
        const dot = this.checkingAccount || phase === 'signingIn' ? 'busy' : account.state === 'signedIn' ? 'ok' : account.state === 'unknown' ? '' : 'warn';
        return <div className='pebble-row'><span className='pebble-label'>Account</span>
            <span className='pebble-status pebble-grow pebble-account' data-state={account.state}><span className={`pebble-dot ${dot}`} /><span>{text}</span></span>
            <button className='pebble-icon-button codicon codicon-refresh' title='Check the account again' aria-label='Check the account again' disabled={this.busy || this.checkingAccount} onClick={() => this.checkAccount()} />
            <button className='theia-button secondary' data-action='sign-in' title='Opens Pebble&apos;s sign-in page in your browser' disabled={this.busy || this.checkingAccount} onClick={() => this.deploy.signIn()}>
                {account.state === 'signedIn' || account.state === 'unverified' ? 'Sign In Again' : 'Sign In'}</button>
        </div>;
    }

    protected renderConnection(): React.ReactNode {
        const { kind, address, logs } = this.choices;
        const watch = this.model.watch;
        const option = (id: WatchChoices['kind'], label: string) =>
            <button data-connection={id} className={kind === id ? 'active' : ''} aria-pressed={kind === id} disabled={this.busy} onClick={() => this.set({ kind: id })}>{label}</button>;
        return <section className='pebble-section'>
            <div className='pebble-row'><span className='pebble-label'>Through</span>
                <span className='pebble-segmented' role='group' aria-label='Connection'>{option('cloudpebble', 'CloudPebble')}{option('phone', 'Local network')}</span>
            </div>
            {kind === 'cloudpebble' ? this.renderAccount() : <div className='pebble-row'><label className='pebble-label' htmlFor='pebble-phone-address'>Phone IP</label>
                <input id='pebble-phone-address' className='theia-input pebble-grow' data-field='address' placeholder='192.168.1.20' spellCheck={false} value={address} disabled={this.busy} onChange={e => this.set({ address: e.currentTarget.value })} />
            </div>}
            <p className='pebble-hint'><span className='codicon codicon-info' /><span>{kind === 'cloudpebble'
                ? 'In the Pebble app on your phone, sign in with the same account. With the watch connected, open Devices, the menu of the watch, and turn on Dev Connection. Being signed in here does not mean that a watch is connected.'
                : 'In the Pebble app on your phone, turn on Settings > Phone > Connectivity > Use LAN developer connection, then Dev Connection in the menu of the watch, which shows the address. The phone and this PC must be in the same network. This connection has no sign-in, so use it in networks you trust only.'}</span></p>
            <div className='pebble-row'>
                <label className='pebble-check pebble-grow'><input type='checkbox' data-field='logs' checked={logs} disabled={this.busy} onChange={e => this.set({ logs: e.currentTarget.checked })} />Stream the watch&apos;s logs afterwards</label>
                {watch.logs === 'off'
                    ? <button className='theia-button secondary' data-action='start-logs' disabled={this.busy} title='Physical Watch Logs, without installing' onClick={() => { this.message = undefined; void this.deploy.startLogs(this.choices); }}>Logs Only</button>
                    : <button className='theia-button secondary' data-action='stop-logs' onClick={() => this.service.stopWatchLogs()}>Stop Logs</button>}
            </div>
        </section>;
    }

    protected renderProgress(): React.ReactNode {
        const { phase, logs } = this.model.watch;
        const cloud = this.choices.kind === 'cloudpebble';
        const text = this.running && this.model.state.operation === 'building' ? 'Building…'
            : phase === 'signingIn' ? 'Waiting for the sign-in in your browser…'
                : phase === 'connecting' ? `Connecting to ${cloud ? 'CloudPebble' : 'the phone'}…`
                    : phase === 'waitingForPhone' ? 'Waiting for the phone: turn on Dev Connection in the Pebble app.'
                        : phase === 'installing' ? 'Installing…' : this.running ? 'Preparing…' : undefined;
        if (text) { return <div className='pebble-row pebble-watch-progress' data-phase={phase} role='status'><span className='pebble-status'><span className='pebble-dot busy' />{text}</span></div>; }
        if (this.message) { return <div className='pebble-diagnostic error pebble-watch-result' role='alert'>{this.message}</div>; }
        return logs !== 'off' && <div className='pebble-row pebble-watch-progress' role='status'><span className='pebble-status'><span className={`pebble-dot ${logs === 'receiving' ? 'ok' : 'busy'}`} />
            {logs === 'receiving' ? 'Receiving logs from the watch.' : 'The log stream runs; no line has arrived yet.'}</span></div>;
    }

    protected render(): React.ReactNode {
        if (this.acceptButton) { this.acceptButton.textContent = this.choices.build ? 'Build & Install' : this.artifact && this.artifact.state !== 'current' ? 'Install Existing Build' : 'Install'; }
        return <div className='pebble-panel'>{this.renderArtifact()}{this.renderConnection()}{this.renderProgress()}</div>;
    }
}
