import { inject, injectable } from '@theia/core/shared/inversify';
import * as React from '@theia/core/shared/react';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { ClipboardService } from '@theia/core/lib/browser/clipboard-service';
import { ReactDialog } from '@theia/core/lib/browser/dialogs/react-dialog';
import { PreferenceSchemaService } from '@theia/core/lib/common/preferences/preference-schema';
import { FALLBACK_LABEL, RECOVERY_LABEL, RowState, SetupView, StageRow, canImport, formatBytes } from '@pebble-workbench/core/lib/setup-view';
import {
    ArchiveInspection, CheckFix, CheckRow, ExistingList, PebbleWorkbenchService, PreflightCheck, RuntimeOrigin, RuntimeSetupInfo, SetupFallback, SetupMode, SetupPreflight, SetupResult
} from '../common/pebble-runtime-protocol.js';
import type { RuntimeSetupController } from './pebble-setup-controller.js';

const ICONS = { ok: 'pass-filled', warn: 'warning', fail: 'error', pending: 'circle-large-outline' } as const;
const STATE_NAMES = { ok: 'passed', warn: 'warning', fail: 'failed', pending: 'not checked' } as const;
const ROW_ICON: Record<RowState, string> = {
    ok: 'pass-filled', warn: 'warning', fail: 'error', pending: 'circle-large-outline', running: 'loading codicon-modifier-spin', skipped: 'circle-slash',
};
const ROW_CLASS: Record<RowState, string> = { ok: 'ok', warn: 'warn', fail: 'fail', pending: 'pending', running: 'running', skipped: 'pending' };
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const WSL_STEPS_URL = 'https://learn.microsoft.com/windows/wsl/install';
const ARCHIVE_FILTERS = { 'Linux root file system': ['tar', 'gz', 'xz', 'tgz', 'txz'] };
export const ORIGIN_TEXT: Record<RuntimeOrigin, string> = { fresh: 'Created by Pebble Workbench', 'remote-archive': 'Downloaded archive', 'local-archive': 'Imported from a local archive', existing: 'Your own distribution', unknown: 'Unknown' };
export const VALIDATION_TEXT: Record<RuntimeSetupInfo['validation']['state'], string> = { ready: 'Validated', failed: 'Last validation failed', 'not-checked': 'Not validated yet' };

export const SHELL_NAME: Record<CheckFix['shell'], string> = { wsl: 'WSL', powershell: 'PowerShell', terminal: 'Terminal' };

/** `text` that may also wrap after a dot inside a word, so that a narrow panel does not split "windows" in "2.56.0.windows.4". */
const breakable = (text?: string) => text?.split(/(?<=\w\.)(?=[a-z])/i).map((part, i) => <React.Fragment key={i}>{i > 0 && <wbr />}{part}</React.Fragment>);

/** State icon, name and detail of one check, here and on the Welcome page. */
export function CheckSummaryLine({ row }: { row: CheckRow }): React.ReactElement {
    return <>
        <span className={`codicon codicon-${ICONS[row.state]} ${row.state}`} role='img' aria-label={STATE_NAMES[row.state]} />
        <span className='pebble-setup-name' title={row.label}>{row.label}</span>
        <span className='pebble-setup-detail pebble-muted' title={row.detail}>{breakable(row.detail)}</span>
    </>;
}

/** A command to copy; `where` names the shell it is for. */
export function CommandBox({ text, where, clipboard }: { text: string; where?: string; clipboard: ClipboardService }): React.ReactElement {
    return <div className='pebble-setup-command'>{where && <span className='pebble-setup-chip'>{where}</span>}<code>{text}</code>
        <button className='pebble-icon-button codicon codicon-copy' title='Copy' aria-label='Copy command' onClick={() => clipboard.writeText(text)} />
    </div>;
}

/**
 * Keyboard users land on a new page's first control (or its heading), after the page is in the DOM. When only the `step`
 * of the page changed (its check finished), a control that has the focus keeps it.
 */
function PageFocus({ page, step }: { page: string; step?: string }): React.ReactElement {
    const ref = React.useRef<HTMLSpanElement>(null);
    const shown = React.useRef<string | undefined>(undefined);
    React.useEffect(() => {
        const node = ref.current?.closest('.pebble-setup-page');
        const same = shown.current === page;
        shown.current = page;
        if (same && document.activeElement?.matches('button, input, summary') && node?.contains(document.activeElement)) { return; }
        const target = node?.querySelector<HTMLElement>('[data-autofocus]:not([disabled])') ?? node?.querySelector<HTMLElement>('h1');
        target?.focus({ preventScroll: true });
    }, [page, step]);
    return <span ref={ref} hidden />;
}

type Page = 'loading' | 'choose' | 'preflight' | 'fresh' | 'archive' | 'existing';
type Method = SetupMode;
interface Screen {
    /** Names the page: a new one moves the focus. `step` is a change within the page. */
    focus: string;
    step?: string;
    title: string;
    /** Above the title: the logo, or a codicon in the colour of its tone. */
    icon: string;
    tone?: 'ok' | 'warning' | 'danger';
    /** The short text under the title. */
    text?: React.ReactNode;
    /** Replaces icon, title and text. It has to contain the h1. */
    head?: React.ReactNode;
    body?: React.ReactNode;
    footer: React.ReactNode;
    /** What a screen reader hears when it changes, after the title. */
    say?: string;
}

interface ButtonOptions { primary?: boolean; danger?: boolean; disabled?: boolean; icon?: string; autofocus?: boolean; title?: string }

const StateIcon = ({ state, stateText }: { state: RowState; stateText: string }) =>
    <span className={`codicon codicon-${ROW_ICON[state]} ${ROW_CLASS[state]}`} role='img' aria-label={stateText} />;

/** A result: an icon, a name and its detail below. The state is also written for screen readers. */
function ResultRow({ state, stateText, label, detail }: { state: RowState; stateText: string; label: string; detail?: string }): React.ReactElement {
    return <li className='pebble-list-row' data-state={state}>
        <StateIcon state={state} stateText={stateText} />
        <div className='pebble-list-text'>{label}{detail && <div className='pebble-muted pebble-small'>{breakable(detail)}</div>}</div>
    </li>;
}

const PreflightRow = ({ check: { state, label, detail } }: { check: PreflightCheck }) =>
    <ResultRow state={state} stateText={STATE_NAMES[state]} label={label} detail={detail} />;

/** The steps from top to bottom, each with its own state and bar. The running one is kept in view when it changes. */
function StepRail({ stages }: { stages: StageRow[] }): React.ReactElement {
    const list = React.useRef<HTMLOListElement>(null);
    const running = stages.find(s => s.state === 'running')?.id;
    React.useEffect(() => { list.current?.querySelector('[data-state=running]')?.scrollIntoView({ block: 'nearest' }); }, [running]);
    return <ol ref={list} className='pebble-setup-stages' aria-label='Setup steps'>
        {stages.map(s => <li key={s.id} data-state={s.state} aria-current={s.state === 'running' ? 'step' : undefined}>
            <StateIcon state={s.state} stateText={s.stateText} />
            <div className='pebble-setup-stage'>
                <div className='pebble-setup-stage-line'><span className='pebble-setup-name'>{s.label}</span><span className='pebble-muted pebble-small'>{s.status}</span></div>
                {/* Only the running bar tells a screen reader more than the words of its row. No value: it moves. */}
                <progress max={1} value={s.bar} aria-hidden={s.state === 'running' ? undefined : true}
                    aria-label={s.state !== 'running' ? undefined : s.bar === undefined ? `${s.label}, working` : `${s.label} progress`} />
                {s.progress?.text && <div className='pebble-muted pebble-small'>{s.progress.text}</div>}
                {s.progress?.detail && <code className='pebble-setup-lastline pebble-small' title={s.progress.detail}>{s.progress.detail}</code>}
                {(s.state === 'fail' || s.state === 'skipped') && s.message && <div className='pebble-muted pebble-small'>{s.message}</div>}
                {s.note && <div className='pebble-muted pebble-small'>{s.note}</div>}
            </div>
        </li>)}
    </ol>;
}

/** The redacted log, folded. New lines keep it at its end unless the user scrolled up. */
function LogBox({ lines, open, onToggle }: { lines: string[]; open: boolean; onToggle: (open: boolean) => void }): React.ReactElement {
    const pre = React.useRef<HTMLPreElement>(null);
    const atEnd = React.useRef(true);
    const text = lines.slice(-200).join('\n') || '(empty)';
    React.useEffect(() => { if (open && pre.current && atEnd.current) { pre.current.scrollTop = pre.current.scrollHeight; } }, [open, text]);
    // Only when the user opens it: an open log must not scroll a new page away from its title.
    const shown = React.useRef(open);
    React.useEffect(() => {
        if (open && !shown.current) { pre.current?.scrollIntoView({ block: 'nearest' }); }
        shown.current = open;
    }, [open]);
    return <details className='pebble-disclosure pebble-setup-log' open={open} onToggle={e => onToggle(e.currentTarget.open)}>
        <summary>{open ? 'Hide log' : 'Show log'}</summary>
        <pre ref={pre} role='log' aria-live='off' tabIndex={0} aria-label='Setup log, redacted'
            onScroll={e => { const p = e.currentTarget; atEnd.current = p.scrollHeight - p.scrollTop - p.clientHeight < 8; }}>{text}</pre>
    </details>;
}

/**
 * Pebble > Runtime Setup, the wizard: choose a way, check the PC, review, set up with the progress of every
 * step, and the result. Everything it shows about a setup is the backend's snapshot (RuntimeSetupController); it only calls the
 * allowlisted operations and never decides that a setup succeeded.
 */
export class RuntimeSetupDialog extends ReactDialog<void> {
    protected page: Page = 'loading';
    protected method: Method = 'fresh';
    protected info: RuntimeSetupInfo | undefined;
    protected preflight: SetupPreflight | undefined;
    protected checking = false;
    protected inspection: ArchiveInspection | undefined;
    protected inspecting = false;
    protected inspectToken = 0;
    protected trusted = false;
    protected list: ExistingList | undefined;
    protected listing = false;
    protected chosen = '';
    protected chosenUser = '';
    protected startAck = false;
    protected pickedUser = '';
    protected confirmingCancel = false;
    protected showLog = false;
    protected message = '';

    constructor(protected readonly controller: RuntimeSetupController) {
        super({ title: 'Pebble Workbench Setup' });
        this.addClass('pebble-setup');
        this.addClass('pebble-runtime-setup');
        this.node.setAttribute('role', 'dialog');
        this.node.setAttribute('aria-modal', 'true');
        this.node.setAttribute('aria-label', 'Pebble Workbench Setup');
        this.toDispose.push(controller.onDidChange(() => this.update()));
        this.toDispose.push(controller.model.onDidChange(() => this.update()));
        // While a step runs, the elapsed time and the time left move on between the backend's events.
        const tick = setInterval(() => { if (this.controller.view?.phase === 'running') { this.update(); } }, 1000);
        this.toDispose.push({ dispose: () => clearInterval(tick) });
        void this.load();
    }

    get value(): void { return undefined; }

    /** The tools run on this computer: there are no distributions, and only one way to set it up. */
    protected get native(): boolean { return this.controller.model.nativeRuntime; }

    protected get service(): PebbleWorkbenchService { return this.controller.service; }

    protected async load(): Promise<void> {
        const [info] = await Promise.all([this.service.runtimeSetup().catch(() => undefined), this.controller.refresh().catch(() => undefined)]);
        this.info = info;
        this.page = 'choose';
        // A setup that ended well earlier: here setup is also the way to check and repair what is installed.
        if (this.native && this.controller.snapshot?.state === 'ready') { this.controller.dismiss(); }
        this.update();
        // The first page shows the WSL check and the distributions; both only read (no distribution is started).
        void this.runPreflight();
        if (!this.native) { void this.loadExisting(); }
    }

    protected override onAfterAttach(msg: Parameters<ReactDialog<void>['onAfterAttach']>[0]): void {
        super.onAfterAttach(msg);
        this.update();
    }

    /** Enter must not close the dialog from a field; the buttons act themselves. */
    protected override handleEnter(): boolean { return false; }

    /** Closing (the X, Escape) during a setup is Cancel with its confirmation; during a cancel or cleanup nothing closes. */
    override close(): void {
        const view = this.controller.view;
        if (view?.closeBlocked || this.controller.starting) { return; }
        if (view?.closeMeansCancel) { this.confirmingCancel = true; this.update(); return; }
        this.leave();
    }

    protected leave(): void {
        super.close();
    }

    // ---- Navigation ----

    protected go(page: Page): void {
        this.page = page;
        this.message = '';
        this.update();
        if (page === 'preflight') { void this.runPreflight(); }
        if (page === 'existing') { void this.loadExisting(); }
    }

    protected choose(method: Method): void {
        this.controller.dismiss();
        this.method = method;
        this.confirmingCancel = false;
        this.go('preflight');
    }

    protected async runPreflight(): Promise<void> {
        if (this.checking) { return; }
        this.checking = true;
        this.update();
        try { this.preflight = await this.service.setupPreflight(); } catch (e) { this.message = `The check did not finish: ${(e as Error).message}`; }
        this.checking = false;
        this.update();
    }

    protected async loadExisting(): Promise<void> {
        if (this.listing) { return; }
        this.listing = true;
        this.update();
        try {
            this.list = await this.service.listExistingDistros();
            const selectable = this.list.distributions.filter(d => d.selectable);
            if (!selectable.some(d => d.name === this.chosen)) { this.chosen = (selectable.find(d => !d.isDefault) ?? selectable[0])?.name ?? ''; }
        } catch (e) { this.message = `The list did not load: ${(e as Error).message}`; }
        this.listing = false;
        this.update();
    }

    protected async browse(): Promise<void> {
        if (this.inspecting) { return; }
        const uri = await this.controller.fileDialogs.showOpenDialog({ title: 'Choose a Linux root file system archive', canSelectFiles: true, canSelectFolders: false, canSelectMany: false, filters: ARCHIVE_FILTERS });
        if (!uri) { return; }
        const token = ++this.inspectToken;
        this.inspecting = true;
        this.inspection = undefined;
        this.trusted = false;
        this.message = '';
        this.update();
        try {
            const result = await this.service.inspectArchive(uri.path.fsPath());
            if (token === this.inspectToken) { this.inspection = result; }
        } catch (e) {
            if (token === this.inspectToken) { this.message = `The archive could not be read: ${(e as Error).message}`; }
        }
        if (token === this.inspectToken) { this.inspecting = false; this.update(); }
    }

    // ---- Starting ----

    /** Every start goes through the controller, which refuses a second one while the first is in flight. */
    protected async run(call: () => Promise<SetupResult>): Promise<void> {
        // A cancel question left open from an earlier setup must not greet this one.
        this.confirmingCancel = false;
        const result = await this.controller.start(call);
        if (!result.ok && !result.transactionId) {
            // A refusal before anything started: the reason is shown where the user is.
            if (result.failure?.code === 'trust-required') { this.trusted = false; }
            this.message = this.controller.refusal;
        } else if (result.needs) {
            this.message = result.needs.message;
        }
        this.update();
    }

    protected startMethod(user?: string): Promise<void> {
        const snapMode = this.controller.snapshot?.mode ?? this.method;
        if (snapMode === 'fresh' || snapMode === 'native') { return this.run(() => this.service.startFreshSetup()); }
        if (snapMode === 'import') { return this.startImport(user); }
        return this.startExisting(user);
    }

    protected startImport(user?: string): Promise<void> {
        const inspection = this.inspection;
        if (!inspection?.ok || !inspection.sha256 || !this.trusted) {
            // A reopened wizard has no archive in hand (the digest the user approved must be shown again): back to the archive page.
            if (this.controller.snapshot) { this.controller.dismiss(); this.go('archive'); }
            return Promise.resolve();
        }
        return this.run(() => this.service.startImportSetup({ archivePath: inspection.file, expectedSha256: inspection.sha256!, trust: true, user }));
    }

    protected startExisting(user?: string): Promise<void> {
        const distro = this.list?.distributions.find(d => d.name === this.chosen);
        const name = this.controller.snapshot?.existing?.distroName ?? this.chosen;
        if (!name) {
            if (this.controller.snapshot) { this.controller.dismiss(); this.go('existing'); }
            return Promise.resolve();
        }
        const typed = (user ?? this.chosenUser).trim();
        return this.run(() => this.service.startExistingSetup({ distroName: name, user: typed || undefined, allowStart: this.startAck || distro?.running === true }));
    }

    protected finish(): void {
        this.controller.dismiss();
        this.leave();
        // Terminals, the language server and the panels read the runtime when the window loads.
        this.controller.windowService.reload();
    }

    protected openLink(url: string): void { this.controller.windowService.openNewWindow(url, { external: true }); }

    // ---- Rendering ----

    protected render(): React.ReactNode {
        const { focus, step, title, icon, tone, text, head, body, footer, say } = this.screen();
        return <>
            {/* It stays while the pages change, so that every change is announced. */}
            <div className='pebble-setup-announce' role='status'>{[title, say].filter(Boolean).join('. ')}</div>
            <div className='pebble-setup-page' data-page={focus}>
                <PageFocus page={focus} step={step} />
                <div className='pebble-setup-main' key={focus}>
                    {head ?? <div className='pebble-setup-head'>
                        {icon === 'logo' ? <span className='pebble-logo' aria-hidden='true' /> : <span className={`pebble-summary-icon codicon codicon-${icon} ${tone ?? ''}`} aria-hidden='true' />}
                        <h1 tabIndex={-1}>{title}</h1>
                        {text && <p className='pebble-muted'>{text}</p>}
                    </div>}
                    {body}
                </div>
                <div className='pebble-footer'>{footer}</div>
            </div>
        </>;
    }

    protected screen(): Screen {
        const c = this.controller;
        if (c.snapshot) { return this.runScreen(c.snapshot.busyElsewhere ? 'elsewhere' : c.view!.phase); }
        switch (this.page) {
            case 'preflight': return this.preflightScreen();
            case 'fresh': return this.freshScreen();
            case 'archive': return this.archiveScreen();
            case 'existing': return this.existingScreen();
            case 'choose': return this.chooseScreen();
            default: return { focus: 'loading', icon: 'logo', title: 'Pebble Workbench Setup', text: 'Looking at this PC…', footer: null };
        }
    }

    /** One of a page's buttons; at most one is `primary` (or `danger`, which is also prominent). */
    protected button(label: string, onClick: () => void, options: ButtonOptions = {}): React.ReactNode {
        return <button className={`theia-button ${options.danger ? 'main pebble-danger' : options.primary ? 'main' : 'secondary'}`} disabled={options.disabled} title={options.title}
            data-autofocus={options.autofocus ? '' : undefined} onClick={onClick}>
            {options.icon && <span className={`codicon codicon-${options.icon}`} aria-hidden='true' />}{label}
        </button>;
    }

    protected link(label: string, onClick: () => void, options: { icon?: string; disabled?: boolean } = {}): React.ReactNode {
        return <button className='pebble-link-button' disabled={options.disabled} onClick={onClick}>
            {options.icon && <span className={`codicon codicon-${options.icon}`} aria-hidden='true' />}{label}
        </button>;
    }

    protected back(page: Page): React.ReactNode { return this.link('Back', () => this.go(page), { icon: 'arrow-left' }); }
    protected later(): React.ReactNode { return this.button('Set up later', () => this.leave()); }

    protected notice(kind: 'error' | 'warning' | 'info', text: React.ReactNode): React.ReactNode {
        return <div className={`pebble-diagnostic ${kind}`} role={kind === 'error' ? 'alert' : undefined}>{text}</div>;
    }

    protected links(links: { label: string; url: string }[]): React.ReactNode {
        return links.length > 0 && <div className='pebble-env-links'>{links.map(({ label, url }) =>
            <button key={url} className='pebble-link-button' title={url} onClick={() => this.openLink(url)}>{label}<span className='codicon codicon-link-external' aria-hidden='true' /></button>)}</div>;
    }

    // -- A: choose --

    protected chooseScreen(): Screen {
        const c = this.controller;
        const { info, preflight } = this;
        const inUse = c.inUseReason();
        if (this.native) {
            return {
                focus: 'choose', icon: 'logo', title: 'Set up your Pebble environment', footer: this.later(),
                text: 'Installs the Pebble tool and SDK for your account on this computer. What is already installed is used as it is. It takes a few minutes.',
                body: <>
                    {inUse && this.notice('warning', <>{inUse} Setup cannot start while the tools are in use. {this.link('Stop emulators and operations', () => void c.stopEverything())}</>)}
                    <div className='pebble-setup-start'>{this.button('Set up', () => this.choose('native'), { primary: true, disabled: !!inUse, autofocus: true })}</div>
                </>,
            };
        }
        const active = info && info.saved && !info.error;
        // The same read-only check as the next page; here only what needs attention. The name matters only there.
        const problems = preflight?.checks.filter(check => check.id !== 'name' && check.state !== 'ok') ?? [];
        const body = <>
            {active && <div className='pebble-card filled'><span className='codicon codicon-server-environment' aria-hidden='true' />
                <span className='pebble-grow'><b>{info.distribution}</b> is active now (user {info.user}; {ORIGIN_TEXT[info.origin][0].toLowerCase()}{ORIGIN_TEXT[info.origin].slice(1)}). It stays active until the new one has passed its checks.</span></div>}
            {info?.error && this.notice('error', info.error)}
            {inUse && this.notice('warning', <>{inUse} The runtime cannot be switched while it is in use. {this.link('Stop emulators and operations', () => void c.stopEverything())}</>)}
            <div className='pebble-setup-start'>
                {this.button('Create environment', () => this.choose('fresh'), { primary: true, disabled: !!inUse, autofocus: true })}
                <div className='pebble-setup-ways'>
                    {this.link('Use an existing distribution', () => this.choose('existing'), { disabled: !!inUse })}
                    {this.link('Import an archive', () => this.choose('import'), { disabled: !!inUse })}
                </div>
                <p className='pebble-muted pebble-small'>Setup only reads an existing distribution. An archive (.tar, .tar.gz or .tar.xz) becomes a new one.</p>
            </div>
            {problems.length > 0 && <ul className='pebble-list' aria-label='This PC'>{problems.map(check => <PreflightRow key={check.id} check={check} />)}</ul>}
        </>;
        return {
            focus: 'choose', icon: 'logo', title: active ? 'Switch runtime' : 'Set up your Pebble environment', body, footer: this.later(),
            text: <>Creates a separate WSL distribution named {preflight?.distroName ?? 'Pebble-Dev'}. Your own distributions are not changed. It takes about 17 minutes.</>,
        };
    }

    // -- B: PC check --

    protected preflightScreen(): Screen {
        const p = this.preflight;
        const { method, checking } = this;
        if (this.native) { return this.nativePreflightScreen(); }
        const wslOk = p?.wsl === 'ok' && p.checks.find(c => c.id === 'cpu')?.state !== 'fail';
        const canContinue = !!p && !checking && (method === 'existing' ? wslOk : p.ready);
        const blocked = !!p && !checking && !canContinue;
        const virtualization = p?.checks.find(c => c.id === 'virtualization');
        const status = checking ? 'Checking this PC…' : !p ? '' : canContinue ? 'This PC can run the setup.' : 'Something needs attention before setup can start.';
        const body = <>
            {p && <ul className={`pebble-list ${checking ? 'busy' : ''}`} aria-label='This PC'>
                {p.checks.filter(c => method !== 'existing' || c.id !== 'name').map(c => <PreflightRow key={c.id} check={c} />)}
            </ul>}
            {p && p.wsl !== 'ok' && this.notice('warning', <>
                {p.wsl === 'missing' ? 'WSL 2 is required to run the Pebble tools and is not installed.' : 'WSL is installed but does not work as needed.'} Pebble Workbench does not install it:
                follow Microsoft's steps (they need an administrator PowerShell and a restart), then choose Check again.
                {this.links(p.links.length ? p.links : [{ label: 'Install WSL (Microsoft)', url: WSL_STEPS_URL }])}
            </>)}
            {p && p.wsl === 'ok' && virtualization?.state !== 'ok' && p.links.length > 0 && this.notice('warning', <>
                WSL 2 needs virtualization. Pebble Workbench does not change this setting or Windows features.
                {this.links(p.links)}
            </>)}
            {p?.nameInUse && method !== 'existing' && this.notice('warning', <>
                A distribution named <b>{p.distroName}</b> already exists. Setup never replaces or modifies it.{' '}
                {this.link('Use it as an existing distribution', () => { this.method = 'existing'; this.go('preflight'); })}
            </>)}
            {this.message && this.notice('error', this.message)}
            <p className='pebble-muted pebble-small'>Your apps are built and run inside WSL 2. Every environment is checked before it can build or run anything.</p>
        </>;
        const next: Page = method === 'fresh' ? 'fresh' : method === 'import' ? 'archive' : 'existing';
        const footer = <>
            {this.back('choose')}
            {this.button('Check again', () => void this.runPreflight(), { disabled: checking, primary: blocked, autofocus: blocked })}
            {this.button('Continue', () => this.go(next), { primary: !blocked, disabled: !canContinue, autofocus: canContinue })}
        </>;
        return { focus: 'preflight', step: String(checking), icon: 'checklist', title: 'System requirements', text: status, say: status, body, footer };
    }

    /** The same page for this computer: what it has, and the commands for what is missing. They need the administrator, so the user runs them. */
    protected nativePreflightScreen(): Screen {
        const { preflight: p, checking } = this;
        const canContinue = !!p?.ready && !checking;
        const blocked = !!p && !checking && !canContinue;
        const status = checking ? 'Checking this computer…' : !p ? '' : canContinue ? 'This computer can run the setup.' : 'Something is missing. Install it, then check again.';
        const missing = p?.native?.rows.filter(r => r.status !== 'passed' && r.fix) ?? [];
        const body = <>
            {p && <ul className={`pebble-list ${checking ? 'busy' : ''}`} aria-label='This computer'>
                {p.checks.map(c => <PreflightRow key={c.id} check={c} />)}
                {p.native?.rows.map(r => <ResultRow key={r.id} state={r.state} stateText={STATE_NAMES[r.state]} label={r.label} detail={r.detail} />)}
            </ul>}
            {missing.length > 0 && <div className='pebble-setup-manual'>
                {missing.map(r => <div key={r.id} data-check={r.id}>
                    <p><b>{r.label}</b>{r.fix!.note && <span className='pebble-muted'> {r.fix!.note}</span>}</p>
                    {r.fix!.commands.map(cmd => <CommandBox key={cmd} text={cmd} where={SHELL_NAME[r.fix!.shell]} clipboard={this.controller.clipboard} />)}
                    {this.links(r.fix!.links)}
                </div>)}
                <p className='pebble-muted'>Pebble Workbench does not run these commands. {this.link('Open a terminal', () => { this.leave(); this.controller.openTerminal(); }, { icon: 'terminal' })}</p>
            </div>}
            {this.message && this.notice('error', this.message)}
        </>;
        const footer = <>
            {this.back('choose')}
            {this.button('Check again', () => void this.runPreflight(), { disabled: checking, primary: blocked, autofocus: blocked })}
            {this.button('Continue', () => this.go('fresh'), { primary: !blocked, disabled: !canContinue, autofocus: canContinue })}
        </>;
        return { focus: 'preflight', step: String(checking), icon: 'checklist', title: 'System requirements', text: status, say: status, body, footer };
    }

    // -- C: fresh review --

    protected fact(label: string, value: React.ReactNode, note?: React.ReactNode): React.ReactNode {
        return <><dt>{label}</dt><dd>{value}{note && <div className='pebble-muted pebble-small'>{note}</div>}</dd></>;
    }

    protected nativeReviewScreen(): Screen {
        const p = this.preflight;
        const plan = p?.native;
        const blocked = this.controller.inUseReason();
        const nothing = !!plan && !plan.installTool && !plan.installSdk && !plan.uv;
        const again = plan?.installSdk && plan.installSdk !== 'latest' ? plan.installSdk : undefined;
        const { fact } = this;
        const body = <>
            {plan && <dl className='pebble-facts'>
                {plan.uv && fact('uv', <>{plan.uv.version}{plan.uv.bytes ? `, ${formatBytes(plan.uv.bytes)}` : ''}</>,
                    <>The installer of the Pebble tool. Downloaded from <code>{plan.uv.url}</code> to <code>{plan.uv.folder}</code>, checked against SHA-256 <code>{plan.uv.sha256}</code>.</>)}
                {plan.installTool && fact('Pebble tool', 'The latest release', 'Installed with uv, which checks every file. If there is no Python 3.10 to 3.13, uv also downloads one for itself.')}
                {plan.installSdk && fact('Pebble SDK', again ? `${again}, installed again` : 'The latest release', again ? `Files of SDK ${again} are missing. It is removed first; the data of its emulators stays.`
                    : plan.incomplete.length ? `Files of SDK ${plan.incomplete.join(', ')} are missing. If that is the latest release, it is removed first; the data of its emulators stays.` : undefined)}
                {plan.kept.length > 0 && fact('Already installed', plan.kept.join(', '), 'Used as it is.')}
                {fact('SDK folder', <code>{plan.sdkFolder}</code>)}
                {!nothing && p.freeBytes !== undefined && fact('Disk space', `${formatBytes(p.freeBytes)} free`, `Setup needs at least ${formatBytes(p.needBytes)}.`)}
            </dl>}
            <p className='pebble-muted'>Then a sample app is built in a temporary folder and started in the emulator.</p>
            {blocked && this.notice('warning', `${blocked} Stop it first.`)}
            {this.message && this.notice('error', this.message)}
        </>;
        const footer = <>
            {this.back('preflight')}
            {this.later()}
            {this.button(nothing ? 'Check' : 'Install', () => void this.run(() => this.service.startFreshSetup()), { primary: true, disabled: this.controller.starting || !plan || !!blocked, autofocus: true })}
        </>;
        return {
            focus: 'fresh', icon: 'add', title: nothing ? 'Check the Pebble tools' : 'Install the Pebble tools', body, footer,
            text: nothing ? 'Everything is installed already.' : 'Everything goes into your home folder. No administrator password is needed.',
        };
    }

    protected freshScreen(): Screen {
        if (this.native) { return this.nativeReviewScreen(); }
        const p = this.preflight;
        const blocked = this.controller.inUseReason();
        const { fact } = this;
        const body = <>
            <dl className='pebble-facts'>
                {fact('Distribution name', <code>{p?.distroName ?? 'Pebble-Dev'}</code>)}
                {fact('Linux base', 'Ubuntu Base 24.04 LTS (x64), pinned and verified by SHA-256')}
                {fact('Development user', <><code>pebble</code> (non-root, no password, no sudo)</>)}
                {fact('Storage', <code>{p?.storage ?? 'the Pebble Workbench runtime folder'}</code>, 'Fixed in this release.')}
                {fact('Download', p?.downloadBytes ? `About ${formatBytes(p.downloadBytes)}` : 'Not measured', p?.downloadBytes ? 'Measured on one reference run; the SDK\'s npm packages are not counted, so it can be a little more.' : undefined)}
                {fact('Time', 'About 17 minutes on a measured run', 'Most of it is downloading Ubuntu packages, so it can take 25 minutes or more on a slow connection. Each step shows its progress, and the time left when it can be estimated.')}
                {fact('Disk space', p?.diskBytes ? `About ${formatBytes(p.diskBytes)} when finished` : 'Not measured',
                    `Setup needs at least ${formatBytes(p?.needBytes ?? 0)} free while it runs${p?.freeBytes !== undefined ? `; ${formatBytes(p.freeBytes)} are free now` : ''}.`)}
            </dl>
            <p className='pebble-muted'>Current Ubuntu package versions and the latest Pebble tool and SDK are installed. If setup fails, you can import an archive or use an existing distribution instead.</p>
            {blocked && this.notice('warning', `${blocked} Stop it first.`)}
            {this.message && this.notice('error', this.message)}
        </>;
        const footer = <>
            {this.back('preflight')}
            {this.later()}
            {this.button('Install', () => void this.run(() => this.service.startFreshSetup()), { primary: true, disabled: this.controller.starting || !!blocked, autofocus: true })}
        </>;
        return { focus: 'fresh', icon: 'add', title: 'Create a new environment', text: 'Your other distributions and projects are not modified.', body, footer };
    }

    // -- D: local archive --

    protected archiveScreen(): Screen {
        const i = this.inspection;
        const importable = canImport(i, this.trusted) && !this.inspecting && !this.controller.starting && !this.controller.inUseReason();
        const body = <>
            {i && <div className='pebble-card'>
                <div className='pebble-setup-file'><span className='codicon codicon-file-zip' aria-hidden='true' /><b title={i.file}>{i.name}</b></div>
                <dl className='pebble-facts'>
                    <dt>Size</dt><dd>{i.bytes !== undefined ? formatBytes(i.bytes) : 'unknown'}{i.uncompressedBytes ? ` (${formatBytes(i.uncompressedBytes)} unpacked)` : ''}</dd>
                    <dt>Format</dt><dd>{i.format ?? 'not recognised'}</dd>
                    <dt>SHA-256</dt><dd className='pebble-setup-hash'><code>{i.sha256 ?? 'not computed'}</code>
                        {i.sha256 && <button className='pebble-icon-button codicon codicon-copy' title='Copy SHA-256' aria-label='Copy SHA-256' onClick={() => this.controller.clipboard.writeText(i.sha256!)} />}</dd>
                    <dt>Origin</dt><dd>Local file, unverified: Pebble Workbench cannot check who made it. Compare the SHA-256 with the source you got it from.</dd>
                </dl>
            </div>}
            {this.inspecting && <p className='pebble-setup-busy pebble-muted' role='status'><span className='codicon codicon-loading codicon-modifier-spin' aria-hidden='true' /> Reading the file and computing its SHA-256. A large archive takes about a minute.</p>}
            {i && !i.ok && i.problem && this.notice('error', i.problem.message)}
            {i?.notes.map(n => <div key={n} className='pebble-diagnostic info'>{n}</div>)}
            {i?.ok && <label className='pebble-setup-trust pebble-diagnostic warning'>
                <input type='checkbox' checked={this.trusted} onChange={e => { this.trusted = e.target.checked; this.update(); }} />
                <span>I trust this archive. It can contain programs that run inside the new environment when you build or run an app, and WSL is not a security sandbox. Importing runs nothing from it.</span>
            </label>}
            {this.message && this.notice('error', this.message)}
            <div className='pebble-setup-start'>
                {this.button(i || this.inspecting ? 'Choose another file…' : 'Browse…', () => void this.browse(), { primary: !i?.ok, disabled: this.inspecting, autofocus: !i })}
            </div>
        </>;
        const footer = <>
            {this.back('preflight')}
            {this.later()}
            {this.button('Import', () => void this.startImport(), { primary: i?.ok, disabled: !importable, title: importable ? undefined : 'Choose a usable archive and confirm that you trust it' })}
        </>;
        return {
            focus: 'archive', icon: 'file-zip', title: 'Import a local archive', body, footer,
            text: <>Choose a <code>.tar</code>, <code>.tar.gz</code> or <code>.tar.xz</code> file that holds a Linux root file system (for example one exported from Pebble Workbench).
                It is imported as a new distribution; the file itself is only read.</>,
        };
    }

    // -- E: existing distribution --

    protected existingScreen(): Screen {
        const list = this.list;
        const chosen = list?.distributions.find(d => d.name === this.chosen);
        const stopped = !!chosen && chosen.running !== true;
        const user = this.chosenUser.trim();
        const userProblem = user && (user === 'root' ? 'root cannot be used.' : USER_RE.test(user) ? undefined : 'Lower-case letters, digits, "-" and "_", not starting with a digit.');
        const ready = !!chosen && !userProblem && (!stopped || this.startAck) && !this.listing && !this.controller.starting && !this.controller.inUseReason();
        const body = <>
            {list?.error && this.notice('error', list.error)}
            {!list && this.listing && <p className='pebble-setup-busy pebble-muted'>Looking for WSL distributions…</p>}
            {list?.distributions.length === 0 && !list.error && <p className='pebble-setup-busy pebble-muted'>No WSL distributions were found.</p>}
            {!!list?.distributions.length && <div role='radiogroup' aria-label='WSL distributions' className='pebble-list'>
                {list.distributions.map(d => <label key={d.name} className={`pebble-list-row ${d.selectable ? '' : 'unavailable'}`}>
                    <input type='radio' name='pebble-distro' disabled={!d.selectable} checked={this.chosen === d.name} data-autofocus={this.chosen === d.name ? '' : undefined}
                        onChange={() => { this.chosen = d.name; this.startAck = false; this.update(); }} />
                    <span className='pebble-list-text'>{d.name}{d.isDefault && <span className='pebble-setup-chip'>default</span>}{d.wslVersion && <span className='pebble-setup-chip'>WSL {d.wslVersion}</span>}
                        <span className='pebble-setup-chip'>{d.running === true ? 'running' : d.running === false ? 'stopped' : 'state unknown'}</span>
                        {d.reason && <span className='pebble-setup-reason pebble-muted pebble-small'>{d.selectable ? d.reason : `Cannot be used: ${d.reason}`}</span>}</span>
                </label>)}
            </div>}
            <label className='pebble-setup-field'><span>Linux user (optional)</span>
                <input className={`theia-input ${userProblem ? 'invalid' : ''}`} value={this.chosenUser} spellCheck={false} autoComplete='off' placeholder='chosen from the distribution when empty'
                    aria-invalid={!!userProblem} onChange={e => { this.chosenUser = e.target.value; this.update(); }} />
            </label>
            {userProblem && <div className='pebble-setup-problem' role='alert'>{userProblem}</div>}
            <p className='pebble-muted'>Builds run your project's code as this user, with that user's rights. No password is asked for or stored.</p>
            {chosen && stopped && <label className='pebble-setup-trust pebble-diagnostic warning'><input type='checkbox' checked={this.startAck} onChange={e => { this.startAck = e.target.checked; this.update(); }} />
                <span><b>{chosen.name}</b> is {chosen.running === false ? 'stopped' : 'in a state that could not be read'}. Checking it starts it. Pebble Workbench does not stop it afterwards; WSL does that when it is idle. I agree that it is started.</span></label>}
            {this.message && this.notice('error', this.message)}
        </>;
        const footer = <>
            {this.back('preflight')}
            {this.button('Rescan', () => void this.loadExisting(), { disabled: this.listing })}
            {this.later()}
            {this.button('Check and use', () => void this.startExisting(), { primary: true, disabled: !ready })}
        </>;
        return {
            focus: 'existing', step: String(this.listing), icon: 'server-environment', title: 'Use an existing distribution', body, footer,
            text: 'Pick one of your WSL 2 distributions. Setup only checks it (tools, build, emulator); it installs, configures and removes nothing in it.',
        };
    }

    // -- G..I: progress, cancel, result, failure --

    protected logBox(lines: string[]): React.ReactNode {
        return <LogBox lines={lines} open={this.showLog} onToggle={open => { if (open !== this.showLog) { this.showLog = open; this.update(); } }} />;
    }

    protected copyDiagnostics(): React.ReactNode {
        return this.link('Copy diagnostics', () => void this.controller.copyDiagnostics(), { icon: 'copy' });
    }

    protected backToStart(): React.ReactNode {
        return this.button('Back to start', () => { this.controller.dismiss(); this.go('choose'); });
    }

    protected closeResult(): React.ReactNode {
        return this.button('Close', () => { this.controller.dismiss(); this.leave(); }, { primary: true, autofocus: true });
    }

    /** Where the setup is: "Step 4 of 10" with one part per step, and the time left in the running step when there is an estimate. */
    protected overallHead(view: SetupView): React.ReactNode {
        const { overall, current } = view;
        // While it stops or cleans up there is no next step to count to.
        const at = view.phase === 'running' ? overall : undefined;
        const left = current?.progress?.eta;
        return <div className='pebble-setup-head pebble-setup-overall'>
            <h1 tabIndex={-1} className={at ? 'quiet' : ''}>{view.title}</h1>
            {at ? <>
                <div className='pebble-setup-count'>Step {at.step} of {at.total}</div>
                <div>{at.label}</div>
                <div className='pebble-setup-parts' role='progressbar' aria-label='Whole setup' aria-valuemin={0} aria-valuemax={at.total} aria-valuenow={at.step - 1} aria-valuetext={`Step ${at.step} of ${at.total}`}>
                    {view.stages.map(s => <span key={s.id} data-state={s.state}><i style={{ width: `${(s.bar ?? 0) * 100}%` }} /></span>)}
                </div>
                <p className='pebble-muted pebble-setup-left'>{left ? `${left[0].toUpperCase()}${left.slice(1)} in this step` : current?.progress?.noEta}</p>
            </> : <>
                <p className='pebble-muted'>{view.summary}</p>
                <progress className='pebble-setup-wait' aria-label={view.title} />
            </>}
        </div>;
    }

    protected runScreen(phase: SetupView['phase'] | 'elsewhere'): Screen {
        const c = this.controller;
        const snap = c.snapshot!;
        const view = c.view!;
        if (phase === 'elsewhere') {
            return {
                focus: 'elsewhere', icon: 'multiple-windows', tone: 'warning', title: 'A setup is already running',
                text: 'Another Pebble Workbench window or process holds the setup lock. Wait for it to finish, then check again. Nothing is changed from here.',
                footer: <>{this.button('Close', () => this.leave())}{this.button('Check again', () => void c.refresh(), { primary: true, autofocus: true })}</>,
            };
        }
        if (phase === 'running' || phase === 'cancelling' || phase === 'cleanup') { return this.progressScreen(view, phase, snap.log); }
        if (phase === 'ready') { return this.readyScreen(view); }
        if (phase === 'interrupted') {
            const i = snap.interrupted;
            const body = <>
                {i?.lastError && <p className='pebble-muted'>{i.lastError.message}</p>}
                <p>Pebble Workbench does not resume an interrupted setup. <b>Clean up</b> removes what that setup created, after checking that it belongs to it; your own distributions are not touched.</p>
                {view.recovery.includes('finish') && <p>This setup had already passed its checks. <b>Finish</b> uses it.</p>}
                {c.refusal && this.notice('error', c.refusal)}
            </>;
            return {
                focus: 'interrupted', icon: 'warning', tone: 'warning', title: view.title, body,
                text: i?.corrupt ? <>The setup record could not be read ({i.corrupt}). Nothing is removed automatically.</> : <>
                    A setup of <b>{i?.distroName ?? snap.distroName}</b> {i?.createdAt ? `started ${new Date(i.createdAt).toLocaleString()} ` : ''}did not finish{i?.lastStage ? ` (last step: ${i.lastStage})` : ''}.</>,
                footer: <>{this.later()}{view.recovery.map((action, k) => <React.Fragment key={action}>
                    {this.button(RECOVERY_LABEL[action], () => void c.recover(action), { primary: k === view.recovery.length - 1, disabled: c.starting, autofocus: k === view.recovery.length - 1 })}</React.Fragment>)}</>,
            };
        }
        if (phase === 'cancelled' || phase === 'cleanup-incomplete') {
            const cleanup = view.cleanup;
            const incomplete = phase === 'cleanup-incomplete';
            const recovered = c.recovered && !incomplete;
            const body = <>
                {cleanup && cleanup.removed.length + cleanup.remaining.length > 0 && <ul className='pebble-list' aria-label='Cleanup'>
                    {cleanup.remaining.map(r => <ResultRow key={`m${r}`} state='warn' stateText='still there' label='Still there' detail={r} />)}
                    {cleanup.removed.map(r => <ResultRow key={`r${r}`} state='ok' stateText='removed' label='Removed' detail={r} />)}
                </ul>}
                {cleanup?.notes.map(n => <div key={n} className='pebble-diagnostic info'>{n}</div>)}
                {incomplete && this.notice('warning', 'Pebble Workbench did not remove the items marked "Still there" because it could not prove that they are its own, or they are in use. It never claims them removed. Close what uses them, then clean up again, or remove them yourself.')}
                {c.refusal && this.notice('error', c.refusal)}
                {this.logBox(snap.log)}
            </>;
            return {
                focus: phase, icon: incomplete ? 'warning' : 'check', tone: incomplete ? 'warning' : undefined, title: recovered ? 'Cleanup finished' : view.title,
                text: recovered ? 'What the earlier setup created is no longer there.' : view.summary, body,
                footer: <>{this.copyDiagnostics()}{incomplete && this.button('Clean up again', () => void c.recover('clean-up'), { disabled: c.starting })}{this.backToStart()}{this.closeResult()}</>,
            };
        }
        return this.failureScreen(view, snap.mode);
    }

    protected progressScreen(view: SetupView, phase: 'running' | 'cancelling' | 'cleanup', log: string[]): Screen {
        const c = this.controller;
        const refusal = c.refusal && this.notice('error', c.refusal);
        // Once it stops, the steps that never ran are not waiting any more.
        const stages = phase === 'running' ? view.stages : view.stages.filter(s => s.state !== 'pending');
        const rail = stages.length > 0 && <StepRail stages={stages} />;
        if (this.confirmingCancel && phase === 'running') {
            return {
                focus: 'run-confirm', icon: 'warning', tone: 'warning', title: 'Cancel the setup?',
                text: this.native ? 'The current step stops. What is already installed stays, and the next setup goes on from there.' : 'The current step stops, then Pebble Workbench removes what this setup created, after checking that each item belongs to it. Your other distributions and files are not touched.',
                body: <>{rail}{refusal}</>,
                footer: <>{this.button('Keep setting up', () => { this.confirmingCancel = false; this.update(); }, { autofocus: true })}
                    {this.button('Cancel setup', () => { this.confirmingCancel = false; void c.cancel(); }, { danger: true, disabled: c.cancelling })}</>,
            };
        }
        const { overall } = view;
        return {
            focus: `run-${phase}`, icon: '', title: view.title, head: this.overallHead(view),
            say: phase === 'running' && overall ? `Step ${overall.step} of ${overall.total}: ${overall.label}` : view.summary,
            body: <>{refusal}{rail}{this.logBox(log)}</>,
            footer: <>{this.copyDiagnostics()}
                {this.button('Cancel', () => { this.confirmingCancel = true; this.update(); }, { disabled: !view.canCancel || c.cancelling, autofocus: view.canCancel, title: view.canCancel ? undefined : 'Cancelling cannot be interrupted' })}</>,
        };
    }

    protected readyScreen(view: SetupView): Screen {
        const { installed, mode, archive, log } = this.controller.snapshot!;
        const rows = (list: SetupView['validation']) => list.map(v => <ResultRow key={v.id} state={v.state} stateText={v.stateText} label={v.label} detail={v.state === 'warn' ? `Warning only: ${v.detail}` : v.detail} />);
        const passed = view.validation.filter(v => v.state === 'ok');
        const others = view.validation.filter(v => v.state !== 'ok');
        const body = <>
            {installed && <div className='pebble-setup-installed'>{mode === 'fresh' ? 'Installed' : mode === 'native' ? 'On this computer' : 'In this runtime'}: <b>pebble-tool {installed.pebbleTool ?? 'unknown'}</b> · <b>SDK {installed.sdk ?? 'unknown'}</b></div>}
            {others.length > 0 && <ul className='pebble-list' aria-label='Checks that did not pass'>{rows(others)}</ul>}
            {view.warnings > 0 && this.notice('warning', 'A warning does not block building or running. The optional plugin check exercises the phone-side plugin round trip and can be repeated later.')}
            {archive && this.notice('info', <>Imported from <b>{archive.name}</b>, a local file whose origin was not verified (SHA-256 {archive.sha256.slice(0, 12)}…).</>)}
            {passed.length > 0 && <details className='pebble-disclosure pebble-setup-passed'>
                <summary>{others.length ? `${passed.length} ${passed.length === 1 ? 'check' : 'checks'} passed` : `All ${passed.length} checks passed`}</summary>
                <ul className='pebble-list'>{rows(passed)}</ul>
            </details>}
            {this.logBox(log)}
            <p className='pebble-muted'>Finish reloads the window so terminals, the language server and the panels use the new runtime.</p>
        </>;
        return {
            focus: 'ready', icon: 'check', tone: 'ok', title: view.title, text: view.summary, say: view.summary, body,
            footer: <>{this.copyDiagnostics()}{this.button('Finish', () => this.finish(), { primary: true, autofocus: true })}</>,
        };
    }

    protected failureScreen(view: SetupView, mode: SetupMode): Screen {
        const c = this.controller;
        const snap = c.snapshot!;
        const f = view.failure;
        const existing = snap.existing;
        const users = f?.choices?.kind === 'user' ? f.choices.users : [];
        if (users.length && !users.some(u => u.name === this.pickedUser)) { this.pickedUser = users[0].name; }
        const archiveProblem = mode === 'import' && !!f?.code.startsWith('archive-');
        const reached = view.stages.filter(s => s.state !== 'pending');
        const body = <>
            <div className='pebble-diagnostic error' role='alert'>{f?.message ?? 'Setup did not finish.'}</div>
            {view.failedCheck && <ul className='pebble-list' aria-label='Failed check'><ResultRow state='fail' stateText='failed' label={view.failedCheck.label} detail={view.failedCheck.detail} /></ul>}
            {f?.detail && f.detail.length > 0 && <pre className='pebble-setup-detail-lines'>{f.detail.join('\n')}</pre>}
            {f?.links && this.links(f.links)}
            {mode === 'existing' && existing && existing.missing.length > 0 && <>
                <h2>What is missing in {existing.distroName}</h2>
                <ul className='pebble-list'>{existing.missing.map(m => <ResultRow key={m.id} state={m.required ? 'fail' : 'warn'} stateText={m.required ? 'missing' : 'warning'} label={m.label} detail={m.detail} />)}</ul>
                {existing.manual && <div className='pebble-setup-manual'>
                    <p>{existing.manual.intro}</p>
                    {existing.manual.steps.map(s => <div key={s.title}>
                        <p><b>{s.title}</b>{s.note && <span className='pebble-muted'> {s.note}</span>}</p>
                        {s.commands.map(cmd => <CommandBox key={cmd} text={cmd} where={SHELL_NAME[s.shell]} clipboard={c.clipboard} />)}
                    </div>)}
                    {this.links(existing.manual.links)}
                </div>}
                <p className='pebble-muted'>Pebble Workbench does not install anything in your distribution. Run the steps yourself, then choose Rescan.</p>
            </>}
            {users.length > 0 && <fieldset className='pebble-setup-users'><legend>Which Linux user should be used?</legend>
                {users.map((u, k) => <label key={u.name}><input type='radio' name='pebble-user' checked={this.pickedUser === u.name} data-autofocus={k === 0 ? '' : undefined} onChange={() => { this.pickedUser = u.name; this.update(); }} /> <code>{u.name}</code> <span className='pebble-muted'>{u.home}</span></label>)}
            </fieldset>}
            {f?.cleanupNeeded && this.notice('warning', 'Something this setup created is still there. Clean up removes it, after checking that it belongs to this setup.')}
            {c.refusal && this.notice('error', c.refusal)}
            {view.fallbacks.length > 0 && <>
                <h2>Other ways to get a runtime</h2>
                <div className='pebble-list'>
                    {view.fallbacks.map(k => <button key={k} className='pebble-list-row pebble-setup-fallback' onClick={() => this.choose(this.methodOf(k))}>
                        <span className='pebble-list-text'>{FALLBACK_LABEL[k].title}<span className='pebble-setup-reason pebble-muted pebble-small'>{FALLBACK_LABEL[k].text}</span></span>
                        <span className='codicon codicon-chevron-right' aria-hidden='true' /></button>)}
                </div>
            </>}
            {reached.length > 0 && <details className='pebble-disclosure pebble-setup-reached'><summary>Steps until then</summary><StepRail stages={reached} /></details>}
            {this.logBox(snap.log)}
        </>;
        const retry = users.length > 0
            ? this.button('Use this user', () => void this.startMethod(this.pickedUser), { primary: true, disabled: c.starting })
            : f?.rescan && mode === 'native' ? this.button('Check again', () => { c.dismiss(); this.go('preflight'); }, { primary: true, autofocus: true })
            : f?.rescan ? this.button('Rescan', () => void this.startMethod(), { primary: true, disabled: c.starting, autofocus: true })
                : archiveProblem ? this.button('Choose the archive again', () => { c.dismiss(); this.go('archive'); }, { primary: true, autofocus: true })
                    : view.retry ? this.button('Retry', () => void this.startMethod(), { primary: true, disabled: c.starting, autofocus: true }) : null;
        const stopped = view.overall && view.stages.some(s => s.state === 'fail') ? `Stopped at step ${view.overall.step} of ${view.overall.total}: ${view.overall.label}` : undefined;
        return {
            focus: `failed-${f?.code}`, icon: 'error', tone: 'danger', title: view.title, text: stopped, body,
            footer: <>{this.copyDiagnostics()}{f?.cleanupNeeded && this.button('Clean up', () => void c.recover('clean-up'), { disabled: c.starting })}{this.backToStart()}{retry ?? this.closeResult()}</>,
        };
    }

    protected methodOf(fallback: SetupFallback): Method {
        return fallback === 'fresh' ? 'fresh' : fallback === 'local-archive' ? 'import' : 'existing';
    }
}

/** Points clangd at the selected distribution, or at this computer's own clangd: it replaces the app's defaults, so a user's own setting still wins. */
@injectable()
export class PebbleClangdRuntime implements FrontendApplicationContribution {
    @inject(PebbleWorkbenchService) protected readonly service!: PebbleWorkbenchService;
    @inject(PreferenceSchemaService) protected readonly schema!: PreferenceSchemaService;

    async onStart(): Promise<void> {
        await this.schema.ready;
        const defaults = this.schema.getDefaultValue('clangd.arguments', undefined);
        if (!Array.isArray(defaults)) { return; }
        const settings = await this.service.clangdSettings(defaults.map(String));
        if (!settings) { return; }
        if (settings.path) { this.schema.registerOverride('clangd.path', undefined, settings.path); }
        this.schema.registerOverride('clangd.arguments', undefined, settings.arguments);
    }
}
