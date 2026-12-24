/**
 * SDK and pebble-tool versions: the updates and the two pickers of the Pebble panel, and the dialog behind
 * them. What is installed comes from the backend's read-only probe; every change is confirmed here first.
 */
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactDialog } from '@theia/core/lib/browser/dialogs/react-dialog';
import { CommandService } from '@theia/core/lib/common/command';
import { MessageService } from '@theia/core/lib/common/message-service';
import * as React from '@theia/core/shared/react';
import { ChangeResult, UpdateState, compareVersions, runInOrder, updateState } from '@pebble-workbench/core/lib/version-updates';
import { AvailableVersions, PebbleWorkbenchService, VersionRequest, VersionUpdates } from '../common/pebble-runtime-protocol.js';
import { ConfirmOptions, confirmAction } from './pebble-dialog.js';
import { PebbleEnvironment } from './pebble-environment.js';
import { PebbleModel } from './pebble-model.js';

/** Workbench's own tested pair (core's EXPECTED_VERSIONS; the frontend does not import core). */
const TESTED_TOOL = '5.4.0';
const TERMS = 'Pebble Terms of Use (developer.repebble.com/legal/terms-of-use) and Developer License (developer.repebble.com/legal/sdk-license)';
const older = (a: string, b: string) => compareVersions(a, b) < 0;
/** After the rest of the startup work. */
const UPDATE_CHECK_DELAY_MS = 8000;

type Action = VersionRequest['action'];
type Change = Pick<VersionRequest, 'action' | 'version'>;
type Part = 'sdk' | 'tool';
/** pebble-tool first: a newer SDK may need a newer pebble-tool. */
const PARTS: readonly Part[] = ['tool', 'sdk'];
const PART_NAMES: Record<Part, string> = { sdk: 'SDK', tool: 'pebble-tool' };
const changeName = ({ action, version }: Change) => `${action === 'tool' ? 'pebble-tool' : 'SDK'} ${version}`;

@injectable()
export class PebbleVersions {
    @inject(PebbleWorkbenchService) protected readonly service!: PebbleWorkbenchService;
    @inject(PebbleModel) readonly model!: PebbleModel;
    @inject(MessageService) protected readonly messages!: MessageService;
    @inject(CommandService) protected readonly commands!: CommandService;
    @inject(PebbleEnvironment) protected readonly environment!: PebbleEnvironment;

    /** The last answer to "check for versions", kept while the window lives. */
    available: AvailableVersions | undefined;
    availableAt = '';
    checking = false;
    /** What runs now, its output, and the result of the last one. */
    running: { action: Action; version: string; label: string } | undefined;
    log = '';
    /** The startup check's answer: a newer stable SDK or pebble-tool, if there is one. Undefined until it answered. */
    updates: VersionUpdates | undefined;
    protected updatesChecked = false;
    protected cancelled = false;
    last: { ok: boolean; text: string; action: Action; version: string } | undefined;
    protected dialog: VersionsDialog | undefined;

    @postConstruct()
    protected init(): void {
        this.model.onDidBuildOutput(text => {
            if (!this.running) { return; }
            // Download bars rewrite their line with \r; only the latest of each stays.
            const lines = (this.log + text).split('\n').map(line => line.replace(/^.*\r(?=.)/, ''));
            this.log = lines.slice(-40).join('\n').slice(-4000);
            this.model.fire();
        });
        // Once per window, after the installed versions were first read (so the runtime passed its checks).
        // Silent unless there is something newer; the backend logs a check that failed.
        const once = this.model.onDidChange(() => {
            if (this.updatesChecked || !this.model.versions?.versions) { return; }
            this.updatesChecked = true;
            once.dispose();
            // Only in the managed runtime (Pebble-Dev); a distribution the user selected is checked only on request.
            if (!this.model.versions.managed) { console.info('Update check skipped: the runtime is not the managed Pebble-Dev.'); return; }
            window.setTimeout(() => this.service.checkUpdates().then(updates => {
                this.updates = updates;
                this.model.fire();
            }, e => console.warn(`Update check failed: ${(e as Error).message}`)), UPDATE_CHECK_DELAY_MS);
        });
    }

    /** What the last checks said. The startup check runs only in the managed runtime, so only there it counts. */
    updateState(part: Part): UpdateState {
        const { versions, managed } = this.model.versions ?? {};
        if (!versions) { return { state: 'unchecked' }; }
        const { available, updates } = this;
        return part === 'sdk'
            ? updateState(versions.sdks.map(s => s.version), { listed: available?.sdks, listError: available?.sdkError, startup: managed && updates ? { version: updates.sdk, error: updates.sdkError } : undefined })
            : updateState(versions.tool.version ? [versions.tool.version] : [], { listed: available?.tools, listError: available?.toolError, startup: managed && updates ? { version: updates.tool, error: updates.toolError } : undefined });
    }

    /** The updates that can be installed from here, in the order they are installed. */
    get pending(): Change[] {
        return PARTS.flatMap(part => {
            const update = this.updateState(part);
            return update.state !== 'newer' || part === 'tool' && this.model.versions?.toolProblem ? [] : [{ action: part === 'sdk' ? 'install' as const : 'tool' as const, version: update.version }];
        });
    }

    /** The updates that the panel offers: only in the managed runtime (owner decision). */
    get offered(): Change[] { return this.model.versions?.managed ? this.pending : []; }

    /** Every pending update after one confirmation; a single one is the same confirmed change as in the lists. */
    async updateAll(): Promise<void> {
        const changes = this.pending;
        const runtime = this.model.versions?.runtime;
        if (changes.length < 2) { return changes[0] && this.change(changes[0].action, changes[0].version); }
        if (!runtime || this.busy || !await confirmAction(this.allQuestion(changes))) { return; }
        await this.runChanges(changes, runtime);
    }

    get busy(): boolean { return this.model.state.operation !== 'none' || !!this.running; }

    async openDialog(): Promise<void> {
        if (this.dialog) { return; }
        this.dialog = new VersionsDialog(this);
        try { await this.dialog.open(); } finally { this.dialog = undefined; }
    }

    async checkAvailable(): Promise<void> {
        if (this.checking) { return; }
        this.checking = true;
        this.model.fire();
        try {
            this.available = await this.service.availableVersions();
        } catch (e) {
            const message = (e as Error).message;
            this.available = { sdks: [], tools: [], sdkError: message, toolError: message };
        }
        this.availableAt = new Date().toLocaleTimeString();
        this.checking = false;
        this.model.fire();
    }

    protected question(action: Action, version: string): ConfirmOptions {
        const { versions, distribution, managed, runtime } = this.model.versions!;
        const where = managed || this.model.nativeRuntime ? distribution : `${distribution} (your own distribution, user ${runtime.split('@')[0]})`;
        const native = this.model.nativeRuntime;
        const emulators = this.model.state.emulators ?? [];
        const stop = emulators.length ? [`The running emulator${emulators.length > 1 ? 's' : ''} (${emulators.map(e => e.platform).join(', ')}) will be stopped first.`] : [];
        if (action === 'activate') {
            return { title: 'Activate SDK', question: `Activate SDK ${version}?`, ok: 'Activate', text: [`Builds, the emulator and C code intelligence ${native ? 'on' : 'in'} ${where} use it from then on.`, ...stop] };
        }
        if (action === 'remove') {
            return { title: 'Remove SDK', question: `Remove SDK ${version}?`, ok: 'Remove', danger: true, text: [`It is removed from ${where}. Its emulator storage (installed apps and settings) is kept.`, ...stop] };
        }
        if (action === 'install') {
            return {
                title: 'Install SDK', question: `Install SDK ${version}?`, icon: 'cloud-download', ok: 'Agree and install', details: 'It is installed with "pebble sdk install".', text: [
                    `SDK ${version} is a download of several hundred MB ${native ? 'to' : 'into'} ${where}, and pebble-tool makes it the active SDK.`,
                    `By installing it you agree to the ${TERMS}.`,
                    ...this.available?.sdks.includes(version) || this.updates?.sdk === version ? [] : ['This version is not in the list pebble-tool offers. It comes from pebble-tool\'s older download server, which publishes no checksum.'],
                    ...stop,
                ]
            };
        }
        const current = versions!.tool.version;
        const change = older(version, current ?? '') ? 'Downgrade' : 'Upgrade';
        return {
            title: `${change} pebble-tool`, question: `Replace pebble-tool ${current} with ${version}?`, ok: change,
            details: 'It is installed with "uv tool install", which resolves its Python packages again.', text: [
                `This changes ${where}. Only one version of pebble-tool is installed at a time.`,
                ...version === TESTED_TOOL ? [] : [`Pebble Workbench was tested with ${TESTED_TOOL}. With another version, parts such as the emulator panel can stop working.`],
                ...stop,
            ]
        };
    }

    /** The questions of all changes in one; what they share, such as the emulators that are stopped, is said once, at the end. */
    protected allQuestion(changes: readonly Change[]): ConfirmOptions {
        const questions = changes.map(c => this.question(c.action, c.version));
        const text = questions.flatMap(q => q.text);
        return {
            title: 'Update all', question: `Update to ${changes.map(changeName).join(' and ')}?`, icon: 'cloud-download', ok: 'Agree and update',
            details: questions.map(q => q.details).join(' '),
            text: [...text.filter((t, i) => text.lastIndexOf(t) === i), 'They are installed one after another. If one fails, the next is not started.'],
        };
    }

    /** Asks, then changes. */
    async change(action: Action, version: string): Promise<void> {
        const state = this.model.versions;
        if (!state?.versions || this.busy) { return; }
        if (!await confirmAction(this.question(action, version))) { return; }
        await this.runChanges([{ action, version }], state.runtime);
    }

    /** Runs confirmed changes in order up to the first that fails, then reads what is there now. */
    protected async runChanges(changes: readonly Change[], runtime: string): Promise<void> {
        this.log = '';
        this.last = undefined;
        this.cancelled = false;
        const { failed, ...result } = await runInOrder(changes, ({ action, version }, i) => {
            const doing = action === 'remove' ? 'Removing' : action === 'activate' ? 'Activating' : 'Installing';
            this.running = { action, version, label: `${doing} ${changeName({ action, version })}${changes.length > 1 ? ` (${i + 1} of ${changes.length})` : ''}` };
            this.model.fire();
            return this.apply({ action, version, runtime });
        }, changeName, () => this.cancelled);
        this.running = undefined;
        this.last = { ...result, ...failed ?? changes[changes.length - 1] };
        this.model.fire();
        if (result.ok) { void this.messages.info(result.text); } else { void this.messages.error(result.text); }
        // Runtime status (and with it targets, build state and C code intelligence) and the checks.
        await this.commands.executeCommand('pebble.checkRuntime', false);
        void this.environment.check();
    }

    /** One change; stops the emulators of this window first, if there are any. */
    protected async apply(request: VersionRequest): Promise<ChangeResult> {
        const { action, version } = request;
        try {
            // Before this window's emulators are stopped for nothing.
            const elsewhere = await this.service.busyElsewhere();
            if (elsewhere) { throw new Error(`${elsewhere} Nothing was changed. Stop it in that window first.`); }
            if ((this.model.state.emulators?.length ?? 0) > 0) {
                const stopped = await this.service.stopAll();
                if (!stopped.ok) { throw new Error(stopped.diagnostics.map(d => d.message).join(' ')); }
            }
            if (this.cancelled) { throw new Error('Cancelled.'); }
            const r = await this.service.changeVersion(request);
            const done = action === 'tool' ? `pebble-tool ${version} is installed.`
                : action === 'remove' ? `SDK ${version} was removed.` : `SDK ${version} is ${action === 'install' ? 'installed and ' : ''}active.`;
            return { ok: r.ok, text: r.ok ? done : r.diagnostics.map(d => d.action ? `${d.message} ${d.action}` : d.message).join(' ') };
        } catch (e) {
            return { ok: false, text: (e as Error).message };
        }
    }

    cancel(): void {
        this.cancelled = true;
        void this.service.cancelVersionChange().catch(e => this.messages.error(`Cancel failed: ${(e as Error).message}`));
    }
}

/** The Pebble panel's news about versions, shown only when there is some: updates, a running change, or why they cannot be read. */
export function VersionNews({ control }: { control: PebbleVersions }): React.ReactElement | null {
    const state = control.model.versions;
    const versions = state?.versions;
    if (!versions) { return state?.error ? <div className='pebble-diagnostic warning'>{state.error}</div> : null; }
    if (control.running) {
        const lastLine = control.log.split('\n').filter(line => line.trim()).pop();
        return <div className='pebble-card filled pebble-versions-running' aria-live='polite'>
            <span className='pebble-dot busy' />
            <span className='pebble-list-text'>{control.running.label}…
                {lastLine && <span className='pebble-muted pebble-small pebble-ellipsis pebble-versions-last' title={lastLine}>{lastLine}</span>}</span>
            <button className='pebble-link-button' onClick={() => control.openDialog()}>Show progress</button>
        </div>;
    }
    const updates = control.offered;
    return updates.length ? <div className='pebble-updates'>{updates.map(({ action, version }) => {
        const part: Part = action === 'tool' ? 'tool' : 'sdk';
        const name = `${PART_NAMES[part]} ${version}`;
        return <div key={part} className='pebble-update-row'>
            <span className='codicon codicon-arrow-circle-up' aria-hidden='true' />
            <span className='pebble-list-text'>{name} is available<span className='pebble-muted pebble-small'>Installed: {part === 'tool' ? versions.tool.version : versions.sdks.map(s => s.version).join(', ')}</span></span>
            <button className='theia-button secondary pebble-update-button' data-update={part} disabled={control.busy} aria-label={`Update to ${name}`}
                title='Asks first, then installs it in this runtime' onClick={() => control.change(action, version)}>Update</button>
        </div>;
    })}</div> : null;
}

/** The two version pickers of the Pebble panel. */
export function VersionPickers({ control }: { control: PebbleVersions }): React.ReactElement | null {
    const state = control.model.versions;
    const versions = state?.versions;
    if (!versions) { return null; }
    const { sdks, activeSdk, tool } = versions;
    const published = control.available?.tools.filter(v => v !== tool.version).slice(0, 12) ?? [];
    const pick = (action: Action) => (event: React.ChangeEvent<HTMLSelectElement>) => {
        const value = event.target.value;
        if (value === '') { void control.openDialog(); } else { void control.change(action, value); }
    };
    return <div className='pebble-versions'>
        <div className='pebble-row'><label className='pebble-label' htmlFor='pebble-sdk-version'>SDK</label>
            <select id='pebble-sdk-version' className='theia-select' title='Active SDK. Choosing another installed one activates it.' value={activeSdk ?? 'none'} disabled={control.busy} onChange={pick('activate')}>
                {!activeSdk && <option value='none' disabled>none active</option>}
                {sdks.map(s => <option key={s.version} value={s.version}>{s.version}{s.version === activeSdk ? ' (active)' : s.incomplete ? ' (incomplete)' : ' (installed)'}</option>)}
                <option value=''>Install or remove…</option>
            </select>
        </div>
        <div className='pebble-row'><label className='pebble-label' htmlFor='pebble-tool-version'>pebble-tool</label>
            <select id='pebble-tool-version' className='theia-select' title={state.toolProblem ?? 'Installed pebble-tool. Choosing another version replaces it.'} value={tool.version ?? 'none'} disabled={control.busy} onChange={pick('tool')}>
                <option value={tool.version ?? 'none'}>{tool.version ? `${tool.version} (installed)` : 'not installed'}</option>
                {!state.toolProblem && published.map(v => <option key={v} value={v}>Replace with {v}</option>)}
                <option value=''>Other versions…</option>
            </select>
        </div>
        <div className='pebble-row'><button className='pebble-link-button' data-command='pebble.manageVersions' onClick={() => control.openDialog()}>Manage versions…</button></div>
    </div>;
}

/** What is new at the top, with one button for it; the versions themselves and the rarer choices are folded under it. */
class VersionsDialog extends ReactDialog<void> {
    protected sdkInput = '';
    protected toolChoice = '';
    /** With an update there is one thing to do; without one the user came for the versions. Decided once, so that nothing folds while it is read. */
    protected readonly showInstalled: boolean;
    protected readonly checked = document.createElement('span');
    protected readonly checkButton = document.createElement('button');

    constructor(protected readonly control: PebbleVersions) {
        super({ title: 'SDK and pebble-tool versions' });
        this.showInstalled = !control.pending.length;
        this.addClass('pebble-dialog');
        this.addClass('pebble-versions-dialog');
        const block = this.contentNode.parentElement!;
        block.setAttribute('role', 'dialog');
        block.setAttribute('aria-modal', 'true');
        block.setAttribute('aria-label', 'SDK and pebble-tool versions');
        this.controlPanel.classList.add('pebble-footer');
        this.checked.className = 'pebble-muted pebble-small';
        this.checkButton.className = 'pebble-link-button';
        this.checkButton.addEventListener('click', () => { void control.checkAvailable(); });
        this.controlPanel.append(this.checked, this.checkButton);
        this.appendAcceptButton('Close');
        this.toDispose.push(control.model.onDidChange(() => this.update()));
    }

    get value(): void { return undefined; }

    protected override onAfterAttach(msg: Parameters<ReactDialog<void>['onAfterAttach']>[0]): void {
        super.onAfterAttach(msg);
        this.update();
    }

    protected override handleEnter(): boolean { return false; }

    protected button(label: string, onClick: () => void, disabled = false, name?: string): React.ReactNode {
        return <button className='theia-button secondary' disabled={disabled} aria-label={name} title={name} onClick={onClick}>{label}</button>;
    }

    protected renderFooter(): void {
        const { available, availableAt, checking, busy, model } = this.control;
        this.checked.textContent = availableAt && !checking ? `Checked ${availableAt}` : '';
        this.checkButton.textContent = checking ? 'Checking…' : available ? 'Check again' : 'Check for available versions';
        this.checkButton.disabled = checking || busy || !model.versions?.versions;
    }

    protected render(): React.ReactNode {
        this.renderFooter();
        const { control } = this;
        const state = control.model.versions;
        const versions = state?.versions;
        const emulators = control.model.state.emulators ?? [];
        const native = control.model.nativeRuntime;
        return <div className='pebble-panel pebble-versions-page'>
            <p className='pebble-muted'>{state ? <>{state.distribution} · user {state.runtime.split('@')[0]}{!native && <span className='pebble-setup-chip'>{state.managed ? 'Managed runtime' : 'Own distribution'}</span>}</> : 'No runtime'}</p>
            {!versions && <div className='pebble-diagnostic error'>{state?.error ?? 'The runtime is not ready, so its versions cannot be read. See the Pebble panel.'}</div>}
            {state && !state.managed && <div className='pebble-diagnostic warning'>{native ? 'These are your own Pebble tools.' : 'This is your own distribution.'} A change here also applies to what you do {native ? 'with them' : 'there'} outside the IDE.</div>}
            {control.running ? this.renderRunning() : versions && this.renderUpdates()}
            {control.last && <div className={`pebble-diagnostic pebble-versions-result ${control.last.ok ? 'info' : 'error'}`} role='status'>
                {control.last.text}
                {!control.last.ok && <span className='pebble-action'><button className='pebble-link-button' disabled={control.busy} onClick={() => control.change(control.last!.action, control.last!.version)}>Retry {changeName(control.last)}</button></span>}
            </div>}
            {emulators.length > 0 && <div className='pebble-diagnostic info'>Versions cannot change under a running emulator. A change asks first and then stops {emulators.map(e => e.platform).join(', ')}.</div>}
            {versions && this.renderInstalled()}
            {versions && this.renderOtherSdks()}
            {versions && this.renderOtherTools()}
        </div>;
    }

    protected renderRunning(): React.ReactNode {
        const { log, running } = this.control;
        return <div className='pebble-card'>
            <div className='pebble-versions-progress-head'>
                <span className='pebble-status' aria-live='polite'><span className='pebble-dot busy' />{running!.label}…</span>
                {(running!.action === 'install' || running!.action === 'tool') && this.button('Cancel', () => this.control.cancel(), false, `Cancel: ${running!.label}`)}
            </div>
            {log && <pre className='pebble-versions-progress' tabIndex={0} aria-label='Progress' ref={el => { if (el) { el.scrollTop = el.scrollHeight; } }}>{log}</pre>}
        </div>;
    }

    /** The updates with one button, or one quiet line; a part that was not or could not be checked is always named. */
    protected renderUpdates(): React.ReactNode {
        const { control } = this;
        const { pending } = control;
        const { versions, toolProblem } = control.model.versions!;
        const states = PARTS.map(part => ({ part, update: control.updateState(part) }));
        const line = (dot: string, text: string) => <div key={text} className='pebble-card filled' role='status'><span className={`pebble-dot ${dot}`} /><span className='pebble-list-text'>{text}</span></div>;
        const installed = { sdk: versions!.sdks.length > 0, tool: !!versions!.tool.version };
        const current = states.filter(s => s.update.state === 'current' && installed[s.part]).map(({ part }) => part === 'tool' ? `pebble-tool ${versions!.tool.version}` : 'SDK').reverse();
        const unchecked = states.filter(s => s.update.state === 'unchecked').map(s => PART_NAMES[s.part]);
        return <>
            {pending.length > 0 && <div className='pebble-card'><div className='pebble-summary'>
                <span className='pebble-summary-icon codicon codicon-arrow-circle-up' aria-hidden='true' />
                <div className='pebble-summary-text'><h2>{pending.length === 1 ? '1 update' : `${pending.length} updates`}</h2><p>{pending.map(changeName).join(' and ')}</p></div>
                <div className='pebble-summary-actions'>
                    <button className='theia-button main' data-action='update-all' disabled={control.busy} title='Asks first' onClick={() => control.updateAll()}>{pending.length === 1 ? 'Update' : 'Update all'}</button>
                </div>
            </div></div>}
            {control.checking ? line('busy', 'Checking for versions…') : <>
                {!pending.length && current.length > 0 && line('ok', `${current.join(' and ')} ${current.length > 1 ? 'are' : 'is'} up to date.`)}
                {unchecked.length > 0 && line('', `${unchecked.join(' and ')}: not checked for updates yet.`)}
                {states.map(({ part, update }) => update.state === 'failed' ? line('warn', `${PART_NAMES[part]}: could not check for updates. ${update.error}`)
                    : update.state === 'newer' && part === 'tool' && toolProblem ? line('warn', `pebble-tool ${update.version} is available. ${toolProblem}`) : undefined)}
            </>}
        </>;
    }

    protected renderInstalled(): React.ReactNode {
        const { control } = this;
        const { sdks, activeSdk, tool } = control.model.versions!.versions!;
        return <details className='pebble-disclosure' data-section='installed' open={this.showInstalled}>
            <summary>Installed versions</summary>
            <ul className='pebble-list'>
                {sdks.map(({ version, incomplete }) => {
                    const active = version === activeSdk;
                    const name = `SDK ${version}`;
                    return <li key={version} className='pebble-list-row' data-sdk={version}>
                        <span className={`codicon codicon-${active ? 'pass-filled' : incomplete ? 'warning' : 'circle-large-outline'}`} aria-hidden='true' />
                        <span className='pebble-list-text'>{name}<span className='pebble-muted pebble-small'>{[active ? 'Active' : incomplete ? '' : 'Installed', incomplete ? 'Incomplete: remove it and install it again' : ''].filter(Boolean).join('. ')}</span></span>
                        {!active && this.button('Use', () => control.change('activate', version), control.busy || incomplete, `Use ${name}`)}
                        {!active && <button className='pebble-icon-button codicon codicon-trash' title={`Remove ${name}`} aria-label={`Remove ${name}`} disabled={control.busy} onClick={() => control.change('remove', version)} />}
                    </li>;
                })}
                {!sdks.length && <li className='pebble-list-row pebble-muted'>No SDK is installed.</li>}
                <li className='pebble-list-row' data-tool={tool.version ?? 'none'}>
                    <span className='codicon codicon-tools' aria-hidden='true' />
                    <span className='pebble-list-text'>{tool.version ? `pebble-tool ${tool.version}` : 'pebble-tool'}<span className='pebble-muted pebble-small'>{!tool.version ? 'Not installed'
                        : `Installed${tool.manager === 'uv' ? ' with uv' : tool.manager === 'pipx' ? ' with pipx' : ''}. Only one version at a time.`}</span></span>
                </li>
            </ul>
        </details>;
    }

    protected renderOtherSdks(): React.ReactNode {
        const { control } = this;
        const { sdks } = control.model.versions!.versions!;
        const { available } = control;
        const offered = available?.sdks.filter(v => !sdks.some(s => s.version === v));
        const typed = this.sdkInput.trim();
        const valid = /^\d{1,3}(\.\d{1,3}){1,2}(-[A-Za-z0-9.]{1,20})?$/.test(typed) && !sdks.some(s => s.version === typed);
        return <details className='pebble-disclosure' data-section='other-sdk'>
            <summary>Install another SDK version{offered?.length ? ` (${offered.length} available)` : ''}</summary>
            {offered && offered.length > 0 && <ul className='pebble-list'>
                {offered.map(v => <li key={v} className='pebble-list-row' data-sdk={v}>
                    <span className='codicon codicon-cloud-download' aria-hidden='true' />
                    <span className='pebble-list-text'>SDK {v}</span>
                    {this.button('Install', () => control.change('install', v), control.busy, `Install SDK ${v}`)}
                </li>)}
            </ul>}
            {!available && <p className='pebble-muted pebble-small'>Check for available versions to see what pebble-tool offers, or type a version.</p>}
            {available?.sdkError && <div className='pebble-diagnostic warning'>{available.sdkError}</div>}
            {offered && !offered.length && !available?.sdkError && <p className='pebble-muted pebble-small'>pebble-tool offers no version that is not installed.</p>}
            <div className='pebble-versions-pick'>
                <input className='theia-input' value={this.sdkInput} placeholder='Another version, e.g. 4.33.1' aria-label='SDK version to install' spellCheck={false}
                    onChange={e => { this.sdkInput = e.target.value; this.update(); }}
                    onKeyDown={e => {
                        if (e.key !== 'Enter' || !valid) { return; }
                        // The question takes Enter and the focus at once: this same key press must not answer it.
                        e.preventDefault();
                        e.stopPropagation();
                        void control.change('install', typed);
                    }} />
                {this.button('Install', () => control.change('install', typed), control.busy || !valid, 'Install the typed SDK version')}
            </div>
        </details>;
    }

    protected renderOtherTools(): React.ReactNode {
        const { control } = this;
        const state = control.model.versions!;
        const { tool, sdks, activeSdk } = state.versions!;
        const needs = sdks.find(s => s.version === activeSdk)?.needsTool;
        const published = control.available?.tools.filter(v => v !== tool.version) ?? [];
        const choice = published.includes(this.toolChoice) ? this.toolChoice : '';
        return <details className='pebble-disclosure' data-section='other-tool'>
            <summary>Choose another pebble-tool version</summary>
            {state.toolProblem ? <div className='pebble-diagnostic warning'>{state.toolProblem}</div> : <>
                <div className='pebble-versions-pick'>
                    <select className='theia-select' aria-label='pebble-tool version to install' value={choice} disabled={!published.length}
                        onChange={e => { this.toolChoice = e.target.value; this.update(); }}>
                        <option value=''>{published.length ? 'Published on PyPI…' : 'Not checked yet'}</option>
                        {published.map(v => <option key={v} value={v} disabled={!!needs && older(v, needs)}>
                            {v}{needs && older(v, needs) ? ` (SDK ${activeSdk} needs ${needs}+)` : older(v, tool.version ?? '') ? ' (downgrade)' : ' (upgrade)'}
                        </option>)}
                    </select>
                    {this.button('Replace', () => control.change('tool', choice), control.busy || !choice, 'Replace the installed pebble-tool')}
                </div>
                {control.available?.toolError && <div className='pebble-diagnostic warning'>{control.available.toolError}</div>}
            </>}
        </details>;
    }
}
