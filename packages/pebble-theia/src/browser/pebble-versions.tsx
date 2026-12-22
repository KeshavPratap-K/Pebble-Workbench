/**
 * SDK and pebble-tool versions: the two rows of the Pebble panel and the dialog behind them. What is
 * installed comes from the backend's read-only probe; every change is confirmed here first.
 */
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { ConfirmDialog } from '@theia/core/lib/browser';
import { ReactDialog } from '@theia/core/lib/browser/dialogs/react-dialog';
import { CommandService } from '@theia/core/lib/common/command';
import { MessageService } from '@theia/core/lib/common/message-service';
import * as React from '@theia/core/shared/react';
import { AvailableVersions, PebbleWorkbenchService, VersionRequest, VersionUpdates } from '../common/pebble-runtime-protocol.js';
import { PebbleEnvironment } from './pebble-environment.js';
import { PebbleModel } from './pebble-model.js';

/** Workbench's own tested pair (core's EXPECTED_VERSIONS; the frontend does not import core). */
const TESTED_TOOL = '5.3.0';
const TERMS = 'Pebble Terms of Use (developer.repebble.com/legal/terms-of-use) and Developer License (developer.repebble.com/legal/sdk-license)';
const older = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true }) < 0;
/** After the rest of the startup work. */
const UPDATE_CHECK_DELAY_MS = 8000;

type Action = VersionRequest['action'];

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
    /** The startup check's answer: a newer stable SDK or pebble-tool, if there is one. */
    updates: VersionUpdates = {};
    protected updatesChecked = false;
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
                if (updates.sdk || updates.tool) { this.model.fire(); }
            }, e => console.warn(`Update check failed: ${(e as Error).message}`)), UPDATE_CHECK_DELAY_MS);
        });
    }

    /** The update to offer on a row, while it is still newer than what is installed. */
    updateFor(row: 'sdk' | 'tool'): string | undefined {
        const state = this.model.versions;
        const next = this.updates[row];
        if (!state?.versions || !state.managed || !next) { return undefined; }
        if (row === 'tool') { return !state.toolProblem && state.versions.tool.version && older(state.versions.tool.version, next) ? next : undefined; }
        return state.versions.sdks.every(s => older(s.version, next)) ? next : undefined;
    }

    /** The same confirmed change as in Manage versions: install the SDK (pebble-tool activates it) or replace pebble-tool. */
    update(row: 'sdk' | 'tool'): void {
        const next = this.updateFor(row);
        if (next) { void this.change(row === 'sdk' ? 'install' : 'tool', next); }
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

    protected question(action: Action, version: string): { title: string; ok: string; text: string[] } {
        const { versions, distribution, managed, runtime } = this.model.versions!;
        const where = managed ? distribution : `${distribution} (your own distribution, user ${runtime.split('@')[0]})`;
        const emulators = this.model.state.emulators ?? [];
        const stop = emulators.length ? [`The running emulator${emulators.length > 1 ? 's' : ''} (${emulators.map(e => e.platform).join(', ')}) will be stopped first.`] : [];
        if (action === 'activate') {
            return { title: `Activate SDK ${version}`, ok: 'Activate', text: [`Make SDK ${version} the active SDK in ${where}? Builds, the emulator and C code intelligence use it from then on.`, ...stop] };
        }
        if (action === 'remove') {
            return { title: `Remove SDK ${version}`, ok: 'Remove', text: [`Remove SDK ${version} from ${where}? Its emulator storage (installed apps and settings) is kept.`, ...stop] };
        }
        if (action === 'install') {
            return {
                title: `Install SDK ${version}`, ok: 'Agree and install', text: [
                    `Download and install SDK ${version} in ${where} with "pebble sdk install"? It is several hundred MB, and pebble-tool makes it the active SDK.`,
                    `By installing it you agree to the ${TERMS}.`,
                    ...this.available?.sdks.includes(version) || this.updates.sdk === version ? [] : ['This version is not in the list pebble-tool offers. It comes from pebble-tool\'s older download server, which publishes no checksum.'],
                    ...stop,
                ]
            };
        }
        const current = versions!.tool.version;
        return {
            title: `Replace pebble-tool ${current} with ${version}`, ok: older(version, current ?? '') ? 'Downgrade' : 'Upgrade', text: [
                `Replace pebble-tool ${current} with ${version} in ${where} with "uv tool install"? Only one version is installed at a time, and uv resolves its Python packages again.`,
                ...version === TESTED_TOOL ? [] : [`Pebble Workbench was tested with ${TESTED_TOOL}. With another version, parts such as the emulator panel can stop working.`],
                ...stop,
            ]
        };
    }

    /** Asks, stops the emulators of this window if there are any, changes, and reads what is there now. */
    async change(action: Action, version: string): Promise<void> {
        const state = this.model.versions;
        if (!state?.versions || this.busy) { return; }
        const question = this.question(action, version);
        const body = document.createElement('div');
        for (const text of question.text) { body.appendChild(Object.assign(document.createElement('p'), { textContent: text })); }
        if (!await new ConfirmDialog({ title: question.title, msg: body, ok: question.ok, cancel: 'Cancel', maxWidth: 520 }).open()) { return; }
        const label = action === 'tool' ? `Installing pebble-tool ${version}` : `${action === 'install' ? 'Installing' : action === 'remove' ? 'Removing' : 'Activating'} SDK ${version}`;
        this.running = { action, version, label };
        this.log = '';
        this.last = undefined;
        this.model.fire();
        let result: { ok: boolean; text: string };
        try {
            // Before this window's emulators are stopped for nothing.
            const elsewhere = await this.service.busyElsewhere();
            if (elsewhere) { throw new Error(`${elsewhere} Nothing was changed. Stop it in that window first.`); }
            if ((this.model.state.emulators?.length ?? 0) > 0) {
                const stopped = await this.service.stopAll();
                if (!stopped.ok) { throw new Error(stopped.diagnostics.map(d => d.message).join(' ')); }
            }
            const r = await this.service.changeVersion({ action, version, runtime: state.runtime });
            const done = action === 'tool' ? `pebble-tool ${version} is installed.`
                : action === 'remove' ? `SDK ${version} was removed.` : `SDK ${version} is ${action === 'install' ? 'installed and ' : ''}active.`;
            result = { ok: r.ok, text: r.ok ? done : r.diagnostics.map(d => d.action ? `${d.message} ${d.action}` : d.message).join(' ') };
        } catch (e) {
            result = { ok: false, text: (e as Error).message };
        }
        this.running = undefined;
        this.last = { ...result, action, version };
        this.model.fire();
        if (result.ok) { void this.messages.info(result.text); } else { void this.messages.error(result.text); }
        // Runtime status (and with it targets, build state and C code intelligence) and the checks.
        await this.commands.executeCommand('pebble.checkRuntime', false);
        void this.environment.check();
    }

    cancel(): void { void this.service.cancelVersionChange().catch(e => this.messages.error(`Cancel failed: ${(e as Error).message}`)); }
}

/** The two version selectors of the Pebble panel. */
export function VersionRows({ control }: { control: PebbleVersions }): React.ReactElement | null {
    const state = control.model.versions;
    const versions = state?.versions;
    if (!state || !versions && !state.error) { return null; }
    if (!versions) { return <div className='pebble-diagnostic warning'>{state.error}</div>; }
    const { sdks, activeSdk, tool } = versions;
    const published = control.available?.tools.filter(v => v !== tool.version).slice(0, 12) ?? [];
    const pick = (action: Action) => (event: React.ChangeEvent<HTMLSelectElement>) => {
        const value = event.target.value;
        if (value === '') { void control.openDialog(); } else { void control.change(action, value); }
    };
    const updateButton = (row: 'sdk' | 'tool') => {
        const next = control.updateFor(row);
        return next && <button className='theia-button secondary pebble-update-button' data-update={row} disabled={control.busy}
            title={`${row === 'sdk' ? 'SDK' : 'pebble-tool'} ${next} is available. Asks first, then installs it in this runtime.`} onClick={() => control.update(row)}>
            <span className='codicon codicon-arrow-circle-up' />Update to {next}
        </button>;
    };
    const lastLine = control.log.split('\n').filter(line => line.trim()).pop();
    return <div className='pebble-versions'>
        <div className='pebble-row'><label className='pebble-label' htmlFor='pebble-sdk-version'>SDK</label>
            <select id='pebble-sdk-version' className='theia-select' title='Active SDK. Choosing another installed one activates it.' value={activeSdk ?? 'none'} disabled={control.busy} onChange={pick('activate')}>
                {!activeSdk && <option value='none' disabled>none active</option>}
                {sdks.map(s => <option key={s.version} value={s.version}>{s.version}{s.version === activeSdk ? ' (active)' : s.incomplete ? ' (incomplete)' : ' (installed)'}</option>)}
                <option value=''>Install or remove…</option>
            </select>
            {updateButton('sdk')}
        </div>
        <div className='pebble-row'><label className='pebble-label' htmlFor='pebble-tool-version'>pebble-tool</label>
            <select id='pebble-tool-version' className='theia-select' title={state.toolProblem ?? 'Installed pebble-tool. Choosing another version replaces it.'} value={tool.version ?? 'none'} disabled={control.busy} onChange={pick('tool')}>
                <option value={tool.version ?? 'none'}>{tool.version ? `${tool.version} (installed)` : 'not installed'}</option>
                {!state.toolProblem && published.map(v => <option key={v} value={v}>Replace with {v}</option>)}
                <option value=''>Other versions…</option>
            </select>
            {updateButton('tool')}
        </div>
        {control.running && <div className='pebble-row pebble-versions-running' aria-live='polite'>
            <span className='pebble-status'><span className='pebble-dot busy' />{control.running.label}…</span>
            {lastLine && <span className='pebble-muted pebble-small pebble-versions-last' title={lastLine}>{lastLine}</span>}
            <button className='pebble-link-button' onClick={() => control.openDialog()}>Show progress</button>
        </div>}
        <div className='pebble-row'><button className='pebble-link-button' data-command='pebble.manageVersions' onClick={() => control.openDialog()}>Manage versions…</button></div>
    </div>;
}

class VersionsDialog extends ReactDialog<void> {
    protected sdkInput = '';
    protected toolChoice = '';

    constructor(protected readonly control: PebbleVersions) {
        super({ title: 'SDK and pebble-tool versions' });
        this.addClass('pebble-setup');
        this.toDispose.push(control.model.onDidChange(() => this.update()));
    }

    get value(): void { return undefined; }

    protected override onAfterAttach(msg: Parameters<ReactDialog<void>['onAfterAttach']>[0]): void {
        super.onAfterAttach(msg);
        this.update();
    }

    protected override handleEnter(): boolean { return false; }

    protected button(label: string, onClick: () => void, disabled = false, primary = false, title?: string): React.ReactNode {
        return <button className={`theia-button ${primary ? '' : 'secondary'}`} disabled={disabled} title={title} onClick={onClick}>{label}</button>;
    }

    protected render(): React.ReactNode {
        const { control } = this;
        const state = control.model.versions;
        const versions = state?.versions;
        const emulators = control.model.state.emulators ?? [];
        return <div className='pebble-setup-page pebble-versions-page'>
            <p className='pebble-muted'>{state ? <>{state.distribution} · user {state.runtime.split('@')[0]}<span className='pebble-setup-chip'>{state.managed ? 'Managed runtime' : 'Own distribution'}</span></> : 'No runtime'}</p>
            {!versions && <div className='pebble-diagnostic error'>{state?.error ?? 'The runtime is not ready, so its versions cannot be read. See the Pebble panel.'}</div>}
            {state && !state.managed && <div className='pebble-diagnostic warning'>This is your own distribution. A change here also applies to what you do there outside the IDE.</div>}
            {emulators.length > 0 && <div className='pebble-diagnostic info'>Versions cannot change under a running emulator. A change asks first and then stops {emulators.map(e => e.platform).join(', ')}.</div>}
            {versions && this.renderSdks()}
            {versions && this.renderTool()}
            {control.running && <>
                <div className='pebble-status' aria-live='polite'><span className='pebble-dot busy' />{control.running.label}…</div>
                {control.log && <pre className='pebble-versions-progress' ref={el => { if (el) { el.scrollTop = el.scrollHeight; } }}>{control.log}</pre>}
            </>}
            {control.last && <div className={`pebble-diagnostic pebble-versions-result ${control.last.ok ? 'info' : 'error'}`} role='status'>
                {control.last.text}
                {!control.last.ok && <span className='pebble-action'><button className='pebble-link-button' disabled={control.busy} onClick={() => control.change(control.last!.action, control.last!.version)}>Retry</button></span>}
            </div>}
            <div className='pebble-setup-footer'>
                {this.button(control.checking ? 'Checking…' : 'Check for available versions', () => control.checkAvailable(), control.checking || control.busy || !versions)}
                {control.availableAt && !control.checking && <span className='pebble-muted pebble-small'>Checked {control.availableAt}</span>}
                <span className='pebble-grow' />
                {control.running && (control.running.action === 'install' || control.running.action === 'tool') && this.button('Cancel', () => control.cancel())}
                {this.button('Close', () => this.close(), false, true)}
            </div>
        </div>;
    }

    protected renderSdks(): React.ReactNode {
        const { control } = this;
        const { sdks, activeSdk } = control.model.versions!.versions!;
        const offered = control.available?.sdks.filter(v => !sdks.some(s => s.version === v));
        const typed = this.sdkInput.trim();
        const valid = /^\d{1,3}(\.\d{1,3}){1,2}(-[A-Za-z0-9.]{1,20})?$/.test(typed) && !sdks.some(s => s.version === typed);
        return <>
            <h2>Pebble SDK</h2>
            <ul className='pebble-setup-checks pebble-sdk-list'>
                {sdks.map(s => <li key={s.version} data-sdk={s.version}>
                    <span className='pebble-setup-name'>{s.version}</span>
                    <span className='pebble-setup-detail'>{s.version === activeSdk ? 'active' : s.incomplete ? 'incomplete' : 'installed'}</span>
                    {s.version !== activeSdk && this.button('Activate', () => control.change('activate', s.version), control.busy || s.incomplete)}
                    {s.version !== activeSdk && this.button('Remove', () => control.change('remove', s.version), control.busy)}
                </li>)}
                {offered?.map(v => <li key={v} data-sdk={v}>
                    <span className='pebble-setup-name'>{v}</span>
                    <span className='pebble-setup-detail'>available, not installed</span>
                    {this.button('Install', () => control.change('install', v), control.busy)}
                </li>)}
            </ul>
            {!control.available && <p className='pebble-muted pebble-small'>Installed versions are listed. Check for available versions to see what pebble-tool offers.</p>}
            {control.available?.sdkError && <div className='pebble-diagnostic warning'>{control.available.sdkError} Installed versions are listed.</div>}
            {offered && !offered.length && !control.available?.sdkError && <p className='pebble-muted pebble-small'>pebble-tool offers no version that is not installed.</p>}
            <div className='pebble-versions-pick'>
                <input className='theia-input' value={this.sdkInput} placeholder='Another version, e.g. 4.33.1' aria-label='SDK version to install' spellCheck={false}
                    onChange={e => { this.sdkInput = e.target.value; this.update(); }}
                    onKeyDown={e => { if (e.key === 'Enter' && valid) { void control.change('install', typed); } }} />
                {this.button('Install', () => control.change('install', typed), control.busy || !valid)}
            </div>
        </>;
    }

    protected renderTool(): React.ReactNode {
        const { control } = this;
        const state = control.model.versions!;
        const { tool, sdks, activeSdk } = state.versions!;
        const needs = sdks.find(s => s.version === activeSdk)?.needsTool;
        const published = control.available?.tools.filter(v => v !== tool.version) ?? [];
        const choice = published.includes(this.toolChoice) ? this.toolChoice : '';
        return <>
            <h2>pebble-tool</h2>
            <p>Installed: <b>{tool.version ?? 'none'}</b>{tool.manager === 'uv' ? ' (uv tool)' : tool.manager === 'pipx' ? ' (pipx)' : ''}.
                <span className='pebble-muted'> One version is installed at a time; choosing another replaces it.</span></p>
            {state.toolProblem ? <div className='pebble-diagnostic warning'>{state.toolProblem}</div> : <>
                <div className='pebble-versions-pick'>
                    <select className='theia-select' aria-label='pebble-tool version to install' value={choice} disabled={!published.length}
                        onChange={e => { this.toolChoice = e.target.value; this.update(); }}>
                        <option value=''>{published.length ? 'Published on PyPI…' : 'Not checked yet'}</option>
                        {published.map(v => <option key={v} value={v} disabled={!!needs && older(v, needs)}>
                            {v}{needs && older(v, needs) ? ` (SDK ${activeSdk} needs ${needs}+)` : older(v, tool.version ?? '') ? ' (downgrade)' : ' (upgrade)'}
                        </option>)}
                    </select>
                    {this.button('Replace installed version', () => control.change('tool', choice), control.busy || !choice)}
                </div>
                {control.available?.toolError && <div className='pebble-diagnostic warning'>{control.available.toolError}</div>}
            </>}
        </>;
    }
}
