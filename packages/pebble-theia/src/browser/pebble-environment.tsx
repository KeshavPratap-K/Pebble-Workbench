import { inject, injectable } from '@theia/core/shared/inversify';
import * as React from '@theia/core/shared/react';
import { ClipboardService } from '@theia/core/lib/browser/clipboard-service';
import { FrontendApplicationStateService } from '@theia/core/lib/browser/frontend-application-state';
import { WindowService } from '@theia/core/lib/browser/window/window-service';
import { CommandService } from '@theia/core/lib/common/command';
import { CheckReport, CheckRow, PebbleWorkbenchService, RuntimeSetupInfo } from '../common/pebble-runtime-protocol.js';
import { PebbleModel } from './pebble-model.js';
import { CheckSummaryLine, CommandBox, ORIGIN_TEXT, VALIDATION_TEXT } from './pebble-runtime-setup.js';
import { RuntimeSetupController } from './pebble-setup-controller.js';
import { OPEN_RUNTIME_TERMINAL } from './pebble-terminal.js';

/**
 * The runtime in use and Runtime Setup's read-only checks of it, shared by the Welcome page and the
 * Pebble panel: one run and one result for both. Changes are announced through PebbleModel.
 */
@injectable()
export class PebbleEnvironment {
    @inject(PebbleWorkbenchService) protected readonly service!: PebbleWorkbenchService;
    @inject(PebbleModel) readonly model!: PebbleModel;
    @inject(CommandService) protected readonly commands!: CommandService;
    @inject(FrontendApplicationStateService) protected readonly appState!: FrontendApplicationStateService;
    @inject(ClipboardService) readonly clipboard!: ClipboardService;
    @inject(WindowService) protected readonly windowService!: WindowService;
    @inject(RuntimeSetupController) readonly setup!: RuntimeSetupController;

    info: RuntimeSetupInfo | undefined;
    report: CheckReport | undefined;
    checkedAt = '';
    /** Why the last check did not finish. */
    message = '';
    protected running: Promise<void> | undefined;

    get busy(): boolean { return !!this.running || (!this.info && !this.message) || (this.model.nativeRuntime && (!this.model.runtime || this.model.runtimeChecking)); }

    /** The first view that shows the checks starts them, once the window can be used; later ones show the same result. */
    ensureChecked(): void {
        void this.appState.reachedState('ready').then(() => { if (!this.info) { void this.check(); } });
    }

    /** Runs the checks, or joins the run that is going on. */
    check(): Promise<void> {
        if (!this.running) {
            this.message = '';
            this.running = this.runChecks().finally(() => { this.running = undefined; this.model.fire(); });
            this.model.fire();
        }
        return this.running;
    }

    protected async runChecks(): Promise<void> {
        try {
            const info = await this.service.runtimeSetup();
            this.info = info;
            // An invalid saved choice means no runtime: nothing is checked in any distribution. A native runtime has no such checks yet: its status says what is missing.
            this.report = info.error || info.kind === 'native' ? undefined
                : await this.service.checkSetup(info.managed ? { mode: 'managed' } : { mode: 'custom', distribution: info.distribution, user: info.user });
            this.checkedAt = new Date().toLocaleTimeString();
        } catch (e) {
            this.report = undefined;
            this.message = `The check did not finish: ${(e as Error).message}`;
        }
    }

    refresh(): void {
        void this.check();
        // The rest of the IDE (toolbar, terminals) follows the runtime status.
        void this.commands.executeCommand('pebble.checkRuntime', false);
    }

    /** A shell is offered once the distribution and the user are known to be right. */
    get terminalAvailable(): boolean {
        if (this.model.nativeRuntime) { return true; }
        const passed = (id: CheckRow['id']) => this.report?.rows.find(r => r.id === id)?.state === 'ok';
        return !this.busy && passed('distro') && passed('user');
    }

    openTerminal(): void { void this.commands.executeCommand(OPEN_RUNTIME_TERMINAL); }
    /** Opens the wizard. The runtime in use stays active until the new one has passed its checks. */
    change(): void { void this.commands.executeCommand('pebble.runtimeSetup'); }
    /** Why the runtime cannot be switched now (builds, emulators, a watch); the user can stop them from the wizard. */
    get switchBlocked(): string | undefined { return this.setup.inUseReason(); }

    /** Only in the user's own browser. */
    openLink(url: string): void { this.windowService.openNewWindow(url, { external: true }); }
}

const plural = (count: number, one: string, many: string) => count === 1 ? `1 ${one}` : `${count} ${many}`;
/** A native runtime is this computer; a distribution has a name. */
const runtimeName = (info: RuntimeSetupInfo) => info.kind === 'native' ? 'Pebble tools' : info.distribution;
const needsAttention = (row: CheckRow) => row.state === 'fail' || row.state === 'warn';

/** `problem`: something keeps the environment from being used, so it is shown without opening anything. */
function status(environment: PebbleEnvironment): { dot: string; text: string; problem: boolean } {
    const { report, busy, model } = environment;
    if (busy) { return { dot: 'busy', text: 'Checking…', problem: false }; }
    if (model.nativeRuntime && model.runtime) {
        const { ready, diagnostics } = model.runtime;
        return !ready ? { dot: 'error', text: 'Not ready', problem: true } : diagnostics.length ? { dot: 'warn', text: 'Ready, with a warning', problem: false } : { dot: 'ok', text: 'Ready', problem: false };
    }
    if (!report) { return { dot: 'error', text: 'Not checked', problem: true }; }
    const count = (state: CheckRow['state']) => report.rows.filter(r => r.state === state).length;
    const failed = count('fail'), warnings = count('warn');
    const warned = warnings ? plural(warnings, 'warning', 'warnings') : '';
    if (!report.ready) { return { dot: 'error', text: ['Not ready', failed ? plural(failed, 'requirement missing', 'requirements missing') : '', warned].filter(Boolean).join(', '), problem: true }; }
    // The checks only read; running the tool itself can still fail.
    if (model.runtime && !model.runtime.ready) { return { dot: 'error', text: 'Not ready', problem: true }; }
    return warned ? { dot: 'warn', text: `Ready, with ${warned}`, problem: false } : { dot: 'ok', text: 'Ready', problem: false };
}

/** Why the environment cannot be used, apart from the checks. */
function EnvironmentProblems({ environment }: { environment: PebbleEnvironment }): React.ReactElement {
    const { info, report, busy, message, model } = environment, { runtime } = model;
    return <>
        {info?.error && <div className='pebble-diagnostic error'>{info.error}</div>}
        {message && <div className='pebble-diagnostic error' role='alert'>{message}</div>}
        {!busy && report?.ready && runtime && !runtime.ready && runtime.diagnostics[0] &&
            <div className='pebble-diagnostic error'>{runtime.diagnostics[0].message}</div>}
        {!busy && model.nativeRuntime && runtime?.diagnostics.map(d => <div key={d.message} className={`pebble-diagnostic ${d.severity}`}>{d.message}{d.action && ` ${d.action}`}</div>)}
    </>;
}

/** Checks with how to fix them. Commands are shown and copied, never run. */
function CheckRows({ environment, rows }: { environment: PebbleEnvironment; rows: CheckRow[] }): React.ReactElement | null {
    return rows.length ? <ul className={`pebble-setup-checks ${environment.busy ? 'busy' : ''}`}>
        {rows.map(row => <li key={row.id} data-check={row.id} data-state={row.state}>
            <div className='pebble-env-line'><CheckSummaryLine row={row} /></div>
            {row.fix && <div className='pebble-env-fix'>
                {row.fix.note && <p className='pebble-muted pebble-small'>{row.fix.note}</p>}
                {row.fix.commands.map(command => <CommandBox key={command} text={command} where={row.fix!.shell === 'wsl' ? 'WSL' : 'PowerShell'} clipboard={environment.clipboard} />)}
                {row.fix.links.length > 0 && <div className='pebble-env-links'>
                    {row.fix.links.map(link => <button key={link.url} className='pebble-link-button' title={link.url} onClick={() => environment.openLink(link.url)}>
                        {link.label}<span className='codicon codicon-link-external' />
                    </button>)}
                </div>}
            </div>}
        </li>)}
    </ul> : null;
}

/** The active runtime. `versions`: also the SDK and pebble-tool, where no picker shows them. */
function EnvironmentFacts({ environment, versions }: { environment: PebbleEnvironment; versions: boolean }): React.ReactElement | null {
    const { info, model: { runtime } } = environment;
    return info && !info.error ? <dl className='pebble-facts' aria-label='Active runtime'>
        {info.kind === 'wsl' && <><dt>Origin</dt><dd>{ORIGIN_TEXT[info.origin]}</dd>
            <dt>Distribution</dt><dd>{info.distribution} ({info.managed ? 'managed runtime' : 'own distribution'})</dd></>}
        <dt>User</dt><dd>{info.user}</dd>
        {versions && <><dt>SDK</dt><dd>{runtime?.sdk ?? 'not detected'}</dd><dt>pebble-tool</dt><dd>{runtime?.pebbleTool ?? 'not detected'}</dd></>}
        {info.kind === 'wsl' && <><dt>Validation</dt><dd>{VALIDATION_TEXT[info.validation.state]}{info.validation.validatedAt ? ` (${new Date(info.validation.validatedAt).toLocaleString()})` : ''}
            {info.validation.state === 'not-checked' && <span className='pebble-muted pebble-small pebble-env-facts-hint'>Revalidate runs the tool checks; the build and emulator validation runs during setup.</span>}</dd></>}
    </dl> : null;
}

const REVALIDATE = 'Revalidate (read-only tool checks)';

/**
 * The environment in the Pebble panel: one line until it needs the user. What failed or warns, `news` (versions)
 * and errors are always shown; the version pickers, the facts and the other checks are folded.
 */
export function EnvironmentView({ environment, news, versions, openMenu }: { environment: PebbleEnvironment; news?: React.ReactNode; versions?: React.ReactNode; openMenu: (anchor: HTMLElement) => void }): React.ReactElement {
    React.useEffect(() => environment.ensureChecked(), [environment]);
    const { info, report, busy, checkedAt, model } = environment;
    const state = status(environment);
    const sdk = model.runtime?.sdk;
    const shown = report?.rows.filter(needsAttention) ?? [];
    const others = report?.rows.filter(row => !needsAttention(row)) ?? [];
    const passed = others.every(row => row.state === 'ok') ? ' passed' : '';

    return <section className='pebble-section pebble-env' aria-label='Development environment'>
        <div className='pebble-summary'>
            <span className={`pebble-summary-icon codicon codicon-server-environment ${state.problem ? 'danger' : ''}`} aria-hidden='true' />
            <div className='pebble-summary-text'>
                <h2>{!info ? 'Pebble runtime' : info.error ? 'No environment selected' : runtimeName(info)}</h2>
                <div className='pebble-status pebble-muted' aria-live='polite'><span className={`pebble-dot ${state.dot}`} /><span>{state.text}{sdk && !state.problem && ` · SDK ${sdk}`}</span></div>
            </div>
            <div className='pebble-summary-actions'>
                <button className='pebble-icon-button codicon codicon-refresh' title={REVALIDATE} aria-label='Revalidate' disabled={busy} onClick={() => environment.refresh()} />
                <button className='pebble-icon-button codicon codicon-ellipsis' data-menu='environment' title={model.nativeRuntime ? 'Terminal, versions' : 'Terminal, switch runtime, versions'} aria-label='Environment actions' aria-haspopup='menu' onClick={e => openMenu(e.currentTarget)} />
            </div>
        </div>
        <EnvironmentProblems environment={environment} />
        <CheckRows environment={environment} rows={shown} />
        {news}
        {info && !info.error && <details className='pebble-disclosure' data-section='versions'>
            <summary>Versions and runtime</summary>
            {versions}
            <EnvironmentFacts environment={environment} versions={!model.versions?.versions} />
        </details>}
        {report && others.length > 0 && <details className='pebble-disclosure' data-section='checks'>
            <summary>{shown.length ? `${plural(others.length, 'other check', 'other checks')}${passed}` : `All ${others.length} checks${passed}`}</summary>
            <p className='pebble-muted pebble-small'>Checked {checkedAt}</p>
            <CheckRows environment={environment} rows={others} />
        </details>}
    </section>;
}

/** The environment on the Welcome page: one line, opened by Details. With a problem, what failed and the actions are always shown. */
export function EnvironmentLine({ environment }: { environment: PebbleEnvironment }): React.ReactElement {
    const [open, setOpen] = React.useState(false);
    React.useEffect(() => environment.ensureChecked(), [environment]);
    const { info, report, busy, checkedAt, model } = environment;
    const state = status(environment);
    const sdk = model.runtime?.sdk;
    const native = model.nativeRuntime;
    const failed = (row: CheckRow) => row.state === 'fail';
    const button = (label: string, icon: string, onClick: () => void, disabled: boolean, title: string) =>
        <button className='theia-button secondary' disabled={disabled} title={title} onClick={onClick}><span className={`codicon codicon-${icon}`} />{label}</button>;

    return <section className='pebble-env pebble-env-welcome' aria-label='Development environment' data-problem={state.problem}>
        <div className='pebble-card filled'>
            <span className={`pebble-dot ${state.dot}`} />
            <span className='pebble-list-text' aria-live='polite'>{busy ? 'Checking the environment…' : `Environment ${state.text[0].toLowerCase()}${state.text.slice(1)}`}
                {info && !info.error && <span className='pebble-muted'> · {runtimeName(info)}{sdk && `, SDK ${sdk}`}</span>}</span>
            <button className='pebble-link-button' aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Hide details' : 'Details'}</button>
        </div>
        <EnvironmentProblems environment={environment} />
        {(open || state.problem) && <div className='pebble-env-actions'>
            {button('Revalidate', 'refresh', () => environment.refresh(), busy, 'Runs the read-only tool checks again')}
            {button(native ? 'Open Terminal' : 'Open WSL Terminal', 'terminal-linux', () => environment.openTerminal(), !environment.terminalAvailable,
                native ? 'Your own shell' : environment.terminalAvailable ? `A shell in ${info!.distribution} as ${info!.user}` : 'Needs a passing Distribution and Linux user check')}
            {!native && button('Switch runtime…', 'arrow-swap', () => environment.change(), false, environment.switchBlocked ? `${environment.switchBlocked} Stop it to switch (the wizard offers to).` : 'Set up another runtime; the current one stays active until the new one has passed its checks')}
        </div>}
        <CheckRows environment={environment} rows={report?.rows.filter(failed) ?? []} />
        {open && <>
            <EnvironmentFacts environment={environment} versions />
            {report && <p className='pebble-muted pebble-small'>Checked {checkedAt}</p>}
            <CheckRows environment={environment} rows={report?.rows.filter(row => !failed(row)) ?? []} />
        </>}
    </section>;
}
