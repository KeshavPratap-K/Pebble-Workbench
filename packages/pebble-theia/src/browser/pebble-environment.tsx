import { inject, injectable } from '@theia/core/shared/inversify';
import * as React from '@theia/core/shared/react';
import { ClipboardService } from '@theia/core/lib/browser/clipboard-service';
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
    @inject(ClipboardService) readonly clipboard!: ClipboardService;
    @inject(WindowService) protected readonly windowService!: WindowService;
    @inject(RuntimeSetupController) readonly setup!: RuntimeSetupController;

    info: RuntimeSetupInfo | undefined;
    report: CheckReport | undefined;
    checkedAt = '';
    /** Why the last check did not finish. */
    message = '';
    protected running: Promise<void> | undefined;

    get busy(): boolean { return !!this.running || (!this.info && !this.message); }

    /** The first view that shows the checks starts them; later ones show the same result. */
    ensureChecked(): void {
        if (!this.info) { void this.check(); }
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
            // An invalid saved choice means no runtime: nothing is checked in any distribution.
            this.report = info.error ? undefined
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
const needsAttention = (row: CheckRow) => row.state === 'fail' || row.state === 'warn';

function status(environment: PebbleEnvironment): { dot: string; text: string } {
    const { report, busy, checkedAt } = environment;
    if (busy) { return { dot: 'busy', text: 'Checking…' }; }
    if (!report) { return { dot: 'error', text: 'Not checked' }; }
    const count = (state: CheckRow['state']) => report.rows.filter(r => r.state === state).length;
    const failed = count('fail'), warnings = count('warn');
    const warned = warnings ? plural(warnings, 'warning', 'warnings') : '';
    const text = !report.ready ? [plural(failed, 'requirement missing', 'requirements missing'), warned].filter(Boolean).join(', ')
        : warned ? `Ready, with ${warned}` : 'All checks passed';
    return { dot: !report.ready ? 'error' : warned ? 'warn' : 'ok', text: `${text} · checked ${checkedAt}` };
}

/**
 * "Development environment": every row of the checks with how to fix it, and Refresh, Open WSL Terminal
 * and Change environment (Runtime Setup). Commands are shown and copied, never run. `compact`, for the
 * side panel, lists only the rows that need attention until all of them are asked for.
 */
export function EnvironmentView({ environment, compact, versions, children }: { environment: PebbleEnvironment; compact?: boolean; versions?: React.ReactNode; children?: React.ReactNode }): React.ReactElement {
    const [all, setAll] = React.useState(false);
    React.useEffect(() => environment.ensureChecked(), [environment]);

    const { info, report, busy, message, model } = environment;
    const state = status(environment);
    const runtime = model.runtime;
    const rows = report?.rows.filter(row => !compact || all || needsAttention(row)) ?? [];
    const button = (label: string, icon: string, onClick: () => void, disabled: boolean, title?: string) =>
        <button className='theia-button secondary' disabled={disabled} title={title} onClick={onClick}><span className={`codicon codicon-${icon}`} />{label}</button>;

    return <section className='pebble-section pebble-env'>
        <h3 className='pebble-section-title'>Development environment</h3>
        <div className='pebble-env-head'>
            <div className='pebble-env-summary'>
                <div className='pebble-env-name'>
                    <div>{!info ? 'Pebble runtime' : info.error ? 'No environment selected' : <>{info.distribution} · user {info.user}
                        <span className='pebble-setup-chip'>{info.managed ? 'Managed runtime' : 'Own distribution'}</span></>}</div>
                    <div className='pebble-status' aria-live='polite'><span className={`pebble-dot ${state.dot}`} /><span className='pebble-muted'>{state.text}</span></div>
                </div>
                {compact && <button className='pebble-icon-button codicon codicon-refresh' title='Revalidate (read-only tool checks)' aria-label='Revalidate' disabled={busy} onClick={() => environment.refresh()} />}
            </div>
            <div className='pebble-env-actions'>
                {!compact && button('Revalidate', 'refresh', () => environment.refresh(), busy, 'Runs the read-only tool checks again')}
                {button('Open WSL Terminal', 'terminal-linux', () => environment.openTerminal(), !environment.terminalAvailable,
                    environment.terminalAvailable ? `A shell in ${info!.distribution} as ${info!.user}` : 'Needs a passing Distribution and Linux user check')}
                {button('Switch runtime…', 'arrow-swap', () => environment.change(), false, environment.switchBlocked ? `${environment.switchBlocked} Stop it to switch (the wizard offers to).` : 'Set up another runtime; the current one stays active until the new one has passed its checks')}
            </div>
        </div>
        {info && !info.error && <dl className='pebble-env-facts' aria-label='Active runtime'>
            <dt>Origin</dt><dd>{ORIGIN_TEXT[info.origin]}</dd>
            <dt>Distribution</dt><dd>{info.distribution} · user {info.user}</dd>
            <dt>SDK</dt><dd>{runtime?.sdk ?? 'not detected'}</dd>
            <dt>pebble-tool</dt><dd>{runtime?.pebbleTool ?? 'not detected'}</dd>
            <dt>Validation</dt><dd>{VALIDATION_TEXT[info.validation.state]}{info.validation.validatedAt ? ` (${new Date(info.validation.validatedAt).toLocaleString()})` : ''}
                {info.validation.state === 'not-checked' && <span className='pebble-muted pebble-env-facts-hint'>Revalidate runs the tool checks; the build and emulator validation runs during setup.</span>}</dd>
        </dl>}
        {versions}
        {info?.error && <div className='pebble-diagnostic error'>{info.error}</div>}
        {message && <div className='pebble-diagnostic error' role='alert'>{message}</div>}
        {/* The checks only read; this is what running the tool itself reported. */}
        {!busy && report?.ready && runtime && !runtime.ready && runtime.diagnostics[0] &&
            <div className='pebble-diagnostic error'>{runtime.diagnostics[0].message}</div>}
        {rows.length > 0 && <ul className={`pebble-setup-checks ${busy ? 'busy' : ''}`}>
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
        </ul>}
        {compact && report && <button className='pebble-link-button pebble-env-toggle' aria-expanded={all} onClick={() => setAll(!all)}>
            <span className={`codicon codicon-chevron-${all ? 'up' : 'down'}`} />{all ? 'Show only what needs attention' : `Show all ${report.rows.length} checks`}
        </button>}
        {children}
    </section>;
}
