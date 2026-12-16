import { inject, injectable } from '@theia/core/shared/inversify';
import * as React from '@theia/core/shared/react';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { ClipboardService } from '@theia/core/lib/browser/clipboard-service';
import { ReactDialog } from '@theia/core/lib/browser/dialogs/react-dialog';
import { PreferenceSchemaService } from '@theia/core/lib/common/preferences/preference-schema';
import { FALLBACK_LABEL, RECOVERY_LABEL, RowState, SetupView, canImport, formatBytes } from '@pebble-workbench/core/lib/setup-view';
import {
    ArchiveInspection, CheckRow, ExistingList, PebbleWorkbenchService, RuntimeOrigin, RuntimeSetupInfo, SetupFallback, SetupMode, SetupPreflight, SetupResult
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

/** State icon, name and detail of one check, here and on the Welcome page. */
export function CheckSummaryLine({ row }: { row: CheckRow }): React.ReactElement {
    return <>
        <span className={`codicon codicon-${ICONS[row.state]} ${row.state}`} role='img' aria-label={STATE_NAMES[row.state]} />
        <span className='pebble-setup-name'>{row.label}</span>
        <span className='pebble-setup-detail pebble-muted' title={row.detail}>{row.detail}</span>
    </>;
}

/** A command to copy; `where` names the shell it is for. */
export function CommandBox({ text, where, clipboard }: { text: string; where?: string; clipboard: ClipboardService }): React.ReactElement {
    return <div className='pebble-setup-command'>{where && <span className='pebble-setup-chip'>{where}</span>}<code>{text}</code>
        <button className='pebble-icon-button codicon codicon-copy' title='Copy' aria-label='Copy command' onClick={() => clipboard.writeText(text)} />
    </div>;
}

/** Keyboard users land on a new page's first control (or its heading); it runs once per page, after the page is in the DOM. */
function PageFocus(): React.ReactElement {
    const ref = React.useRef<HTMLSpanElement>(null);
    React.useEffect(() => {
        const page = ref.current?.closest('.pebble-setup-page');
        const target = page?.querySelector<HTMLElement>('[data-autofocus]:not([disabled])') ?? page?.querySelector<HTMLElement>('h1');
        target?.focus({ preventScroll: true });
    }, []);
    return <span ref={ref} hidden />;
}

type Page = 'loading' | 'choose' | 'preflight' | 'fresh' | 'archive' | 'existing';
type Method = SetupMode;
interface Screen { title: string; body: React.ReactNode; footer: React.ReactNode; step: number; focus?: string }

const STEPS = ['Choose', 'Check PC', 'Review', 'Set up', 'Finish'];

/** One line with an icon, a name and a detail; the state is also written for screen readers. */
function StateRow({ state, stateText, label, detail, children }: { state: RowState; stateText: string; label: string; detail?: string; children?: React.ReactNode }): React.ReactElement {
    return <li data-state={state}>
        <span className={`codicon codicon-${ROW_ICON[state]} ${ROW_CLASS[state]}`} role='img' aria-label={stateText} />
        <span className='pebble-setup-name'>{label}</span>
        {detail !== undefined && <span className='pebble-setup-detail pebble-muted' title={detail}>{detail}</span>}
        {children}
    </li>;
}

/**
 * Pebble > Runtime Setup, the wizard: Choose a method, check the PC, review, set up with real progress, and the
 * result. Everything it shows about a setup is the backend's snapshot (RuntimeSetupController); it only calls the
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

    protected get service(): PebbleWorkbenchService { return this.controller.service; }

    protected async load(): Promise<void> {
        const [info] = await Promise.all([this.service.runtimeSetup().catch(() => undefined), this.controller.refresh().catch(() => undefined)]);
        this.info = info;
        this.page = 'choose';
        this.update();
        // The first page shows the WSL check and the distributions; both only read (no distribution is started).
        void this.runPreflight();
        void this.loadExisting();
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
        if (snapMode === 'fresh') { return this.run(() => this.service.startFreshSetup()); }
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
        const screen = this.screen();
        return <div className='pebble-setup-page' data-page={screen.focus}>
            <PageFocus key={screen.focus} />
            <ol className='pebble-setup-steps' aria-label='Setup steps'>
                {STEPS.map((s, i) => <li key={s} className={i === screen.step ? 'current' : i < screen.step ? 'done' : ''} aria-current={i === screen.step ? 'step' : undefined}>{s}</li>)}
            </ol>
            <div className='pebble-setup-body'>
                <h1 tabIndex={-1}>{screen.title}</h1>
                {screen.body}
            </div>
            <div className='pebble-setup-footer'>{screen.footer}</div>
        </div>;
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
            default: return { title: 'Pebble Workbench Setup', body: <p className='pebble-muted' aria-live='polite'>Looking at this PC…</p>, footer: this.buttons(), step: 0, focus: 'loading' };
        }
    }

    protected button(label: string, onClick: () => void, options: { primary?: boolean; danger?: boolean; disabled?: boolean; icon?: string; autofocus?: boolean; title?: string } = {}): React.ReactNode {
        return <button className={`theia-button ${options.primary ? '' : 'secondary'} ${options.danger ? 'danger' : ''}`} disabled={options.disabled} title={options.title} data-autofocus={options.autofocus ? '' : undefined}
            onClick={() => { if (!options.disabled) { onClick(); } }}>
            {options.icon && <span className={`codicon codicon-${options.icon}`} aria-hidden='true' />}{label}
        </button>;
    }

    protected buttons(...items: React.ReactNode[]): React.ReactNode {
        return <>{items.map((item, i) => <React.Fragment key={i}>{item}</React.Fragment>)}</>;
    }

    protected grow = (<span className='pebble-grow' />);

    protected notice(kind: 'error' | 'warning' | 'info', text: React.ReactNode): React.ReactNode {
        return <div className={`pebble-diagnostic ${kind}`} role={kind === 'error' ? 'alert' : undefined}>{text}</div>;
    }

    protected linkButton(label: string, url: string): React.ReactNode {
        return <button key={url} className='pebble-link-button' title={url} onClick={() => this.openLink(url)}>{label}<span className='codicon codicon-link-external' aria-hidden='true' /></button>;
    }

    // -- A: choose --

    protected option(method: Method, title: string, text: string, chip?: string, extra?: React.ReactNode): React.ReactNode {
        const selected = this.method === method;
        return <label className={`pebble-setup-option ${selected ? 'selected' : ''}`}>
            <input type='radio' name='pebble-method' checked={selected} data-autofocus={selected ? '' : undefined} onChange={() => { this.method = method; this.update(); }} />
            <span><b>{title}{chip && <span className='pebble-setup-chip'>{chip}</span>}</b><span className='pebble-muted'>{text}</span>{extra}</span>
        </label>;
    }

    /** The distributions WSL has, under the third choice: names and chips only; picking one comes later. */
    protected distroSummary(): React.ReactNode {
        const list = this.list;
        if (!list) { return <span className='pebble-setup-found pebble-muted pebble-small'>{this.listing ? 'Looking for WSL distributions…' : ''}</span>; }
        if (list.error) { return <span className='pebble-setup-found pebble-muted pebble-small'>{list.error}</span>; }
        if (!list.distributions.length) { return <span className='pebble-setup-found pebble-muted pebble-small'>No WSL distributions were found.</span>; }
        return <ul className='pebble-setup-found' aria-label='Installed WSL distributions'>
            {list.distributions.map(d => <li key={d.name} className={d.selectable ? '' : 'unavailable'} title={d.selectable ? d.reason : `Cannot be used: ${d.reason}`}>
                <span className='codicon codicon-vm' aria-hidden='true' />{d.name}
                {d.isDefault && <span className='pebble-setup-chip'>default</span>}
                {d.wslVersion && <span className='pebble-setup-chip'>WSL {d.wslVersion}</span>}
                {!d.selectable && <span className='pebble-muted pebble-small'>cannot be used</span>}
            </li>)}
        </ul>;
    }

    /** This PC's WSL check (the same read-only preflight as the next page), below the choices. */
    protected pcSummary(): React.ReactNode {
        const p = this.preflight;
        const checks = p?.checks.filter(c => c.id !== 'name') ?? [];
        const problems = checks.filter(c => c.state !== 'ok');
        return <div className='pebble-setup-pc' aria-live='polite'>
            <span className='pebble-setup-pc-title'>This PC</span>
            {!p && <span className='pebble-muted'>{this.checking ? 'Checking WSL and this PC…' : ''}</span>}
            {checks.map(c => <span key={c.id} className={`pebble-setup-pc-check ${this.checking ? 'busy' : ''}`} title={c.detail}>
                <span className={`codicon codicon-${ROW_ICON[c.state === 'ok' ? 'ok' : c.state === 'warn' ? 'warn' : 'fail']} ${ROW_CLASS[c.state === 'ok' ? 'ok' : c.state === 'warn' ? 'warn' : 'fail']}`}
                    role='img' aria-label={c.state === 'ok' ? 'passed' : c.state === 'warn' ? 'warning' : 'failed'} />{c.label}
            </span>)}
            {problems.map(c => <span key={c.id} className='pebble-setup-pc-detail pebble-muted pebble-small'>{c.label}: {c.detail}</span>)}
        </div>;
    }

    protected chooseScreen(): Screen {
        const c = this.controller;
        const info = this.info;
        const inUse = c.inUseReason();
        const active = info && info.saved && !info.error;
        const body = <>
            <p className='pebble-muted'>Pebble Workbench builds and runs your apps inside WSL 2. Every environment is checked before it can build or run anything.</p>
            {active && this.notice('info', <>Active runtime: <b>{info.distribution}</b>, user {info.user} ({ORIGIN_TEXT[info.origin]}). It stays active until the new one has passed its checks.</>)}
            {info?.error && this.notice('error', info.error)}
            {inUse && <div className='pebble-diagnostic warning'>
                {inUse} The runtime cannot be switched while it is in use.
                <button className='pebble-link-button' onClick={() => void c.stopEverything()}>Stop emulators and operations</button>
            </div>}
            <div role='radiogroup' aria-label='Setup method' className='pebble-setup-options'>
                {this.option('fresh', 'Create a new development environment', 'Downloads Ubuntu Base and installs the Pebble tools. Creates its own WSL 2 distribution, Pebble-Dev. Nothing of yours is changed.', 'Recommended')}
                {this.option('import', 'Import a local archive', 'Use a .tar, .tar.gz or .tar.xz root file system that you already have. It becomes a new distribution.')}
                {this.option('existing', 'Use an existing WSL distribution', 'Check one of your own distributions. Setup only reads it; it installs and changes nothing in it.', undefined, this.distroSummary())}
            </div>
            {this.pcSummary()}
        </>;
        const footer = this.buttons(this.grow, this.button('Set up later', () => this.leave()), this.button('Continue', () => this.go('preflight'), { primary: true, disabled: !!inUse }));
        return { title: active ? 'Switch runtime' : 'Set up your Pebble environment', body, footer, step: 0, focus: 'choose' };
    }

    // -- B: PC check --

    protected preflightScreen(): Screen {
        const p = this.preflight;
        const method = this.method;
        const wslOk = p?.wsl === 'ok' && p.checks.find(c => c.id === 'cpu')?.state !== 'fail';
        const canContinue = !!p && !this.checking && (method === 'existing' ? wslOk : p.ready);
        const body = <>
            <p className='pebble-muted' aria-live='polite'>{this.checking ? 'Checking this PC…' : p ? (canContinue ? 'This PC can run the setup.' : 'Something needs attention before setup can start.') : ''}</p>
            <ul className={`pebble-setup-checks ${this.checking ? 'busy' : ''}`}>
                {p?.checks.filter(c => method !== 'existing' || c.id !== 'name').map(c => <StateRow key={c.id} state={c.state === 'ok' ? 'ok' : c.state === 'warn' ? 'warn' : 'fail'} stateText={c.state === 'ok' ? 'passed' : c.state === 'warn' ? 'warning' : 'failed'} label={c.label} detail={c.detail} />)}
            </ul>
            {p && p.wsl !== 'ok' && <div className='pebble-diagnostic warning'>
                <div>{p.wsl === 'missing' ? 'WSL 2 is required to run the Pebble tools and is not installed.' : 'WSL is installed but does not work as needed.'} Pebble Workbench does not install it:
                    follow Microsoft's steps (they need an administrator PowerShell and a restart), then choose Check again.</div>
                <div className='pebble-env-links'>{(p.links.length ? p.links : [{ label: 'Install WSL (Microsoft)', url: WSL_STEPS_URL }]).map(l => this.linkButton(l.label, l.url))}</div>
            </div>}
            {p?.nameInUse && method !== 'existing' && this.notice('warning', <>
                A distribution named <b>{p.distroName}</b> already exists. Setup never replaces or modifies it.
                {' '}<button className='pebble-link-button' onClick={() => { this.method = 'existing'; this.go('preflight'); }}>Use it as an existing distribution</button>
            </>)}
            {this.message && this.notice('error', this.message)}
        </>;
        const next: Page = method === 'fresh' ? 'fresh' : method === 'import' ? 'archive' : 'existing';
        const footer = this.buttons(
            this.button('Back', () => this.go('choose'), { icon: 'arrow-left' }), this.grow,
            this.button('Check again', () => void this.runPreflight(), { icon: 'refresh', disabled: this.checking, autofocus: !canContinue && !!p }),
            this.button('Continue', () => this.go(next), { primary: true, disabled: !canContinue, autofocus: canContinue }));
        return { title: 'System requirements', body, footer, step: 1, focus: 'preflight' };
    }

    // -- C: fresh review --

    protected freshScreen(): Screen {
        const p = this.preflight;
        const blocked = this.controller.inUseReason();
        const field = (label: string, value: React.ReactNode, note?: string) => <>
            <dt>{label}</dt><dd>{value}{note && <span className='pebble-muted pebble-small'> {note}</span>}</dd></>;
        const body = <>
            <dl className='pebble-setup-facts'>
                {field('Distribution name', <code>{p?.distroName ?? 'Pebble-Dev'}</code>)}
                {field('Linux base', 'Ubuntu Base 24.04 LTS (x64), pinned and verified by SHA-256')}
                {field('Development user', <><code>pebble</code> (non-root, no password, no sudo)</>)}
                {field('Storage', <code>{p?.storage ?? 'the Pebble Workbench runtime folder'}</code>, 'Fixed in this release.')}
                {field('Download', p?.downloadBytes ? `About ${formatBytes(p.downloadBytes)}` : 'Not measured', p?.downloadBytes ? 'Measured on one reference run; the SDK\'s npm packages are not counted, so it can be a little more.' : undefined)}
                {field('Time', 'About 17 minutes on a measured run', 'Most of it is downloading Ubuntu packages, so it can take 25 minutes or more on a slow connection. Each step shows its progress and the time left.')}
                {field('Disk space', p?.diskBytes ? `About ${formatBytes(p.diskBytes)} when finished` : 'Not measured',
                    `Setup needs at least ${formatBytes(p?.needBytes ?? 0)} free while it runs${p?.freeBytes !== undefined ? `; ${formatBytes(p.freeBytes)} are free now` : ''}.`)}
            </dl>
            {this.notice('info', 'Current Ubuntu package versions and the latest Pebble tool and SDK are installed. Your other distributions and projects are not modified. If setup fails, you can import an archive or use an existing distribution instead.')}
            {blocked && this.notice('warning', `${blocked} Stop it first.`)}
            {this.message && this.notice('error', this.message)}
        </>;
        const footer = this.buttons(
            this.button('Back', () => this.go('preflight'), { icon: 'arrow-left' }), this.grow,
            this.button('Set up later', () => this.leave()),
            this.button('Install', () => void this.run(() => this.service.startFreshSetup()), { primary: true, disabled: this.controller.starting || !!blocked, autofocus: true }));
        return { title: 'Create a new environment', body, footer, step: 2, focus: 'fresh' };
    }

    // -- D: local archive --

    protected archiveScreen(): Screen {
        const i = this.inspection;
        const importable = canImport(i, this.trusted) && !this.inspecting && !this.controller.starting && !this.controller.inUseReason();
        const body = <>
            <p className='pebble-muted'>Choose a <code>.tar</code>, <code>.tar.gz</code> or <code>.tar.xz</code> file that holds a Linux root file system (for example one exported from Pebble Workbench).
                It is imported as a new distribution; the file itself is only read.</p>
            <div className='pebble-setup-browse'>
                {this.button(i || this.inspecting ? 'Choose another file…' : 'Browse…', () => void this.browse(), { icon: 'folder-opened', disabled: this.inspecting, autofocus: !i })}
                {i && <span className='pebble-setup-detail' title={i.file}>{i.name}</span>}
            </div>
            {this.inspecting && <p className='pebble-muted' role='status'><span className='codicon codicon-loading codicon-modifier-spin' aria-hidden='true' /> Reading the file and computing its SHA-256. A large archive takes about a minute.</p>}
            {i && <dl className='pebble-setup-facts'>
                <dt>Size</dt><dd>{i.bytes !== undefined ? formatBytes(i.bytes) : 'unknown'}{i.uncompressedBytes ? ` (${formatBytes(i.uncompressedBytes)} unpacked)` : ''}</dd>
                <dt>Format</dt><dd>{i.format ?? 'not recognised'}</dd>
                <dt>SHA-256</dt><dd><code className='pebble-setup-hash'>{i.sha256 ?? 'not computed'}</code>
                    {i.sha256 && <button className='pebble-icon-button codicon codicon-copy' title='Copy SHA-256' aria-label='Copy SHA-256' onClick={() => this.controller.clipboard.writeText(i.sha256!)} />}</dd>
                <dt>Origin</dt><dd>Local file, unverified: Pebble Workbench cannot check who made it. Compare the SHA-256 with the source you got it from.</dd>
            </dl>}
            {i && !i.ok && i.problem && this.notice('error', i.problem.message)}
            {i?.notes.map(n => <div key={n} className='pebble-diagnostic info'>{n}</div>)}
            {i?.ok && <label className='pebble-setup-trust'>
                <input type='checkbox' checked={this.trusted} onChange={e => { this.trusted = e.target.checked; this.update(); }} />
                <span>I trust this archive. It can contain programs that run inside the new environment when you build or run an app, and WSL is not a security sandbox. Importing runs nothing from it.</span>
            </label>}
            {this.message && this.notice('error', this.message)}
        </>;
        const footer = this.buttons(
            this.button('Back', () => this.go('preflight'), { icon: 'arrow-left' }), this.grow,
            this.button('Set up later', () => this.leave()),
            this.button('Import', () => void this.startImport(), { primary: true, disabled: !importable, title: importable ? undefined : 'Choose a usable archive and confirm that you trust it' }));
        return { title: 'Import a local archive', body, footer, step: 2, focus: 'archive' };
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
            <p className='pebble-muted'>Pick one of your WSL 2 distributions. Setup only checks it (tools, build, emulator); it installs, configures and removes nothing in it.</p>
            {list?.error && this.notice('error', list.error)}
            <div role='radiogroup' aria-label='WSL distributions' className='pebble-setup-options pebble-setup-distros'>
                {list?.distributions.length === 0 && !list.error && <p className='pebble-muted'>No WSL distributions were found.</p>}
                {list?.distributions.map(d => <label key={d.name} className={`pebble-setup-option ${this.chosen === d.name ? 'selected' : ''} ${d.selectable ? '' : 'unavailable'}`}>
                    <input type='radio' name='pebble-distro' disabled={!d.selectable} checked={this.chosen === d.name} data-autofocus={this.chosen === d.name ? '' : undefined}
                        onChange={() => { this.chosen = d.name; this.startAck = false; this.update(); }} />
                    <span><b>{d.name}{d.isDefault && <span className='pebble-setup-chip'>default</span>}{d.wslVersion && <span className='pebble-setup-chip'>WSL {d.wslVersion}</span>}
                        <span className='pebble-setup-chip'>{d.running === true ? 'running' : d.running === false ? 'stopped' : 'state unknown'}</span></b>
                        {d.reason && <span className='pebble-muted'>{d.selectable ? d.reason : `Cannot be used: ${d.reason}`}</span>}</span>
                </label>)}
            </div>
            <label className='pebble-setup-field'><span>Linux user (optional)</span>
                <input className={`theia-input ${userProblem ? 'invalid' : ''}`} value={this.chosenUser} spellCheck={false} autoComplete='off' placeholder='chosen from the distribution when empty'
                    aria-invalid={!!userProblem} onChange={e => { this.chosenUser = e.target.value; this.update(); }} />
            </label>
            {userProblem && <div className='pebble-setup-problem' role='alert'>{userProblem}</div>}
            <div className='pebble-diagnostic info'>Builds run your project's code as this user, with that user's rights. No password is asked for or stored.</div>
            {chosen && stopped && <div className='pebble-diagnostic warning'>
                <label className='pebble-setup-trust'><input type='checkbox' checked={this.startAck} onChange={e => { this.startAck = e.target.checked; this.update(); }} />
                    <span><b>{chosen.name}</b> is {chosen.running === false ? 'stopped' : 'in a state that could not be read'}. Checking it starts it. Pebble Workbench does not stop it afterwards; WSL does that when it is idle. I agree that it is started.</span></label>
            </div>}
            {this.message && this.notice('error', this.message)}
        </>;
        const footer = this.buttons(
            this.button('Back', () => this.go('preflight'), { icon: 'arrow-left' }),
            this.button('Rescan', () => void this.loadExisting(), { icon: 'refresh', disabled: this.listing }), this.grow,
            this.button('Set up later', () => this.leave()),
            this.button('Check and use', () => void this.startExisting(), { primary: true, disabled: !ready }));
        return { title: 'Use an existing distribution', body, footer, step: 2, focus: 'existing' };
    }

    // -- G..I: progress, cancel, result, failure --

    protected stageList(view: SetupView): React.ReactNode {
        return <ul className='pebble-setup-checks pebble-setup-stages' aria-label='Setup steps'>
            {view.stages.map(s => <StateRow key={s.id} state={s.state} stateText={s.stateText} label={s.label} detail={s.state === 'running' ? undefined : s.message}>
                {s.note && <span className='pebble-setup-note pebble-muted pebble-small'>{s.note}</span>}
                {s.state === 'running' && s.progress && <span className='pebble-setup-progress'>
                    {s.progress.fraction !== undefined
                        ? <progress max={1} value={s.progress.fraction} aria-label={`${s.label} progress`} />
                        : <progress aria-label={`${s.label}, working`} />}
                    <span className='pebble-muted pebble-small' aria-live='off'>{s.progress.text}{s.progress.eta && <> · <b className='pebble-setup-eta'>{s.progress.eta}</b></>}</span>
                    {s.progress.detail && <code className='pebble-setup-lastline pebble-small' title={s.progress.detail}>{s.progress.detail}</code>}
                </span>}
            </StateRow>)}
        </ul>;
    }

    protected logBox(lines: string[]): React.ReactNode {
        return <div className='pebble-setup-log'>
            <button className='pebble-link-button' aria-expanded={this.showLog} onClick={() => { this.showLog = !this.showLog; this.update(); }}>
                <span className={`codicon codicon-chevron-${this.showLog ? 'down' : 'right'}`} aria-hidden='true' />{this.showLog ? 'Hide log' : 'Show log'}
            </button>
            {this.showLog && <pre role='log' tabIndex={0} aria-label='Setup log, redacted' ref={el => { if (el) { el.scrollTop = el.scrollHeight; } }}>{lines.slice(-200).join('\n') || '(empty)'}</pre>}
        </div>;
    }

    protected diagnosticsButton(): React.ReactNode {
        return this.button('Copy diagnostics', () => void this.controller.copyDiagnostics(), { icon: 'copy' });
    }

    protected runScreen(phase: SetupView['phase'] | 'elsewhere'): Screen {
        const c = this.controller;
        const snap = c.snapshot!;
        const view = c.view!;
        const close = this.button('Close', () => this.leave());
        if (phase === 'elsewhere') {
            return {
                title: 'A setup is already running', step: 3, focus: 'elsewhere',
                body: this.notice('warning', 'Another Pebble Workbench window or process holds the setup lock. Wait for it to finish, then check again. Nothing is changed from here.'),
                footer: this.buttons(this.grow, this.button('Check again', () => void c.refresh(), { autofocus: true }), close),
            };
        }
        if (phase === 'running' || phase === 'cancelling' || phase === 'cleanup') {
            const stage = view.current;
            const body = this.confirmingCancel && phase === 'running' ? <>
                {this.notice('warning', <>
                    <b>Cancel the setup?</b> The current step stops, then Pebble Workbench removes what this setup created, after checking that each item belongs to it. Your other distributions and files are not touched.
                </>)}
                {this.stageList(view)}
            </> : <>
                <p className='pebble-muted' aria-live='polite' role='status'>{view.summary}</p>
                {this.stageList(view)}
                {stage?.progress === undefined && phase === 'running' && null}
                {c.refusal && this.notice('error', c.refusal)}
                {this.logBox(snap.log)}
            </>;
            const footer = this.confirmingCancel && phase === 'running'
                ? this.buttons(this.grow, this.button('Keep setting up', () => { this.confirmingCancel = false; this.update(); }, { autofocus: true }),
                    this.button('Cancel setup', () => { this.confirmingCancel = false; void c.cancel(); }, { primary: true, danger: true, disabled: c.cancelling }))
                : this.buttons(this.diagnosticsButton(), this.grow,
                    this.button('Cancel', () => { this.confirmingCancel = true; this.update(); }, { disabled: !view.canCancel || c.cancelling, autofocus: view.canCancel, title: view.canCancel ? undefined : 'Cancelling cannot be interrupted' }));
            return { title: view.title, body, footer, step: 3, focus: `run-${phase}-${this.confirmingCancel}` };
        }
        if (phase === 'ready') {
            const body = <>
                <p role='status'>{view.summary}</p>
                {snap.installed && <p className='pebble-setup-installed'>
                    {snap.mode === 'fresh' ? 'Installed' : 'In this runtime'}: <b>pebble-tool {snap.installed.pebbleTool ?? 'unknown'}</b> · <b>SDK {snap.installed.sdk ?? 'unknown'}</b>
                </p>}
                <ul className='pebble-setup-checks'>
                    {view.validation.map(v => <StateRow key={v.id} state={v.state} stateText={v.stateText} label={v.label} detail={v.state === 'warn' ? `Warning only: ${v.detail}` : v.detail} />)}
                </ul>
                {view.warnings > 0 && this.notice('warning', 'A warning does not block building or running. The optional plugin check exercises the phone-side plugin round trip and can be repeated later.')}
                {snap.archive && this.notice('info', <>Imported from <b>{snap.archive.name}</b>, a local file whose origin was not verified (SHA-256 {snap.archive.sha256.slice(0, 12)}…).</>)}
                <p className='pebble-muted'>Finish reloads the window so terminals, the language server and the panels use the new runtime.</p>
                {this.logBox(snap.log)}
            </>;
            return { title: view.title, body, footer: this.buttons(this.diagnosticsButton(), this.grow, this.button('Finish', () => this.finish(), { primary: true, autofocus: true })), step: 4, focus: 'ready' };
        }
        if (phase === 'interrupted') {
            const i = snap.interrupted;
            const body = <>
                {this.notice('warning', i?.corrupt ? <>The setup record could not be read ({i.corrupt}). Nothing is removed automatically.</> : <>
                    A setup of <b>{i?.distroName ?? snap.distroName}</b> {i?.createdAt ? `started ${new Date(i.createdAt).toLocaleString()} ` : ''}did not finish{i?.lastStage ? ` (last step: ${i.lastStage})` : ''}.</>)}
                {i?.lastError && <p className='pebble-muted'>{i.lastError.message}</p>}
                <p>Pebble Workbench does not resume an interrupted setup. <b>Clean up</b> removes what that setup created, after checking that it belongs to it; your own distributions are not touched.</p>
                {view.recovery.includes('finish') && <p>This setup had already passed its checks. <b>Finish</b> uses it.</p>}
                {c.refusal && this.notice('error', c.refusal)}
            </>;
            const btn = (action: typeof view.recovery[number], primary: boolean) => this.button(RECOVERY_LABEL[action], () => void c.recover(action), { primary, disabled: c.starting, autofocus: primary });
            const footer = this.buttons(this.grow, this.button('Set up later', () => this.leave()),
                ...view.recovery.map((a, k) => btn(a, k === view.recovery.length - 1)));
            return { title: view.title, body, footer, step: 3, focus: 'interrupted' };
        }
        if (phase === 'cancelled' || phase === 'cleanup-incomplete') {
            const cleanup = view.cleanup;
            const body = <>
                <p role='status'>{c.recovered && phase === 'cancelled' ? 'Cleanup finished.' : view.summary}</p>
                {cleanup && <ul className='pebble-setup-checks'>
                    {cleanup.removed.map(r => <StateRow key={`r${r}`} state='ok' stateText='removed' label='Removed' detail={r} />)}
                    {cleanup.remaining.map(r => <StateRow key={`m${r}`} state='warn' stateText='still there' label='Still there' detail={r} />)}
                </ul>}
                {cleanup?.notes.map(n => <div key={n} className='pebble-diagnostic info'>{n}</div>)}
                {phase === 'cleanup-incomplete' && this.notice('warning', 'Pebble Workbench did not remove the items marked "Still there" because it could not prove that they are its own, or they are in use. It never claims them removed. Close what uses them, then clean up again, or remove them yourself.')}
                {c.refusal && this.notice('error', c.refusal)}
                {this.logBox(snap.log)}
            </>;
            const footer = this.buttons(this.diagnosticsButton(), this.grow,
                phase === 'cleanup-incomplete' ? this.button('Clean up again', () => void c.recover('clean-up'), { disabled: c.starting }) : null,
                this.button('Back to start', () => { c.dismiss(); this.go('choose'); }), this.button('Close', () => { c.dismiss(); this.leave(); }, { primary: true, autofocus: true }));
            return { title: c.recovered && phase === 'cancelled' ? 'Cleanup finished' : view.title, body, footer, step: 4, focus: phase };
        }
        return this.failureScreen(view, snap.mode);
    }

    protected failureScreen(view: SetupView, mode: SetupMode): Screen {
        const c = this.controller;
        const snap = c.snapshot!;
        const f = view.failure;
        const existing = snap.existing;
        const users = f?.choices?.kind === 'user' ? f.choices.users : [];
        if (users.length && !users.some(u => u.name === this.pickedUser)) { this.pickedUser = users[0].name; }
        const archiveProblem = mode === 'import' && !!f?.code.startsWith('archive-');
        const body = <>
            <div className='pebble-diagnostic error' role='alert'>{f?.message ?? 'Setup did not finish.'}</div>
            {view.failedCheck && <ul className='pebble-setup-checks'><StateRow state='fail' stateText='failed' label={view.failedCheck.label} detail={view.failedCheck.detail} /></ul>}
            {f?.detail && f.detail.length > 0 && <pre className='pebble-setup-detail-lines'>{f.detail.join('\n')}</pre>}
            {f?.links && f.links.length > 0 && <div className='pebble-env-links'>{f.links.map(l => this.linkButton(l.label, l.url))}</div>}
            {mode === 'existing' && existing && existing.missing.length > 0 && <>
                <h2>What is missing in {existing.distroName}</h2>
                <ul className='pebble-setup-checks'>{existing.missing.map(m => <StateRow key={m.id} state={m.required ? 'fail' : 'warn'} stateText={m.required ? 'missing' : 'warning'} label={m.label} detail={m.detail} />)}</ul>
                {existing.manual && <div className='pebble-setup-manual'>
                    <p>{existing.manual.intro}</p>
                    {existing.manual.steps.map(s => <div key={s.title}>
                        <p><b>{s.title}</b>{s.note && <span className='pebble-muted'> {s.note}</span>}</p>
                        {s.commands.map(cmd => <CommandBox key={cmd} text={cmd} where={s.shell === 'wsl' ? 'WSL' : 'PowerShell'} clipboard={c.clipboard} />)}
                    </div>)}
                    <div className='pebble-env-links'>{existing.manual.links.map(l => this.linkButton(l.label, l.url))}</div>
                </div>}
                <p className='pebble-muted'>Pebble Workbench does not install anything in your distribution. Run the steps yourself, then choose Rescan.</p>
            </>}
            {users.length > 0 && <fieldset className='pebble-setup-users'><legend>Which Linux user should be used?</legend>
                {users.map(u => <label key={u.name}><input type='radio' name='pebble-user' checked={this.pickedUser === u.name} onChange={() => { this.pickedUser = u.name; this.update(); }} /> <code>{u.name}</code> <span className='pebble-muted'>{u.home}</span></label>)}
            </fieldset>}
            {f?.cleanupNeeded && this.notice('warning', 'Something this setup created is still there. Clean up removes it, after checking that it belongs to this setup.')}
            {view.fallbacks.length > 0 && <>
                <h2>Other ways to get a runtime</h2>
                <div className='pebble-setup-fallbacks'>
                    {view.fallbacks.map(k => <button key={k} className='pebble-setup-fallback' onClick={() => this.choose(this.methodOf(k))}>
                        <b>{FALLBACK_LABEL[k].title}</b><span className='pebble-muted'>{FALLBACK_LABEL[k].text}</span></button>)}
                </div>
            </>}
            {c.refusal && this.notice('error', c.refusal)}
            {this.logBox(snap.log)}
        </>;
        const retry = users.length > 0
            ? this.button('Use this user', () => void this.startMethod(this.pickedUser), { primary: true, disabled: c.starting, autofocus: true })
            : f?.rescan ? this.button('Rescan', () => void this.startMethod(), { primary: true, icon: 'refresh', disabled: c.starting, autofocus: true })
                : archiveProblem ? this.button('Choose the archive again', () => { c.dismiss(); this.go('archive'); }, { primary: true, autofocus: true })
                    : view.retry ? this.button('Retry', () => void this.startMethod(), { primary: true, icon: 'debug-restart', disabled: c.starting, autofocus: true }) : null;
        const footer = this.buttons(this.diagnosticsButton(), this.grow,
            f?.cleanupNeeded ? this.button('Clean up', () => void c.recover('clean-up'), { disabled: c.starting }) : null,
            this.button('Back to start', () => { c.dismiss(); this.go('choose'); }),
            retry ?? this.button('Close', () => { c.dismiss(); this.leave(); }, { primary: true, autofocus: true }));
        return { title: view.title, body, footer, step: 4, focus: `failed-${f?.code}` };
    }

    protected methodOf(fallback: SetupFallback): Method {
        return fallback === 'fresh' ? 'fresh' : fallback === 'local-archive' ? 'import' : 'existing';
    }
}

/** Points clangd at the selected distribution: it replaces the app's defaults, so a user's own setting still wins. */
@injectable()
export class PebbleClangdRuntime implements FrontendApplicationContribution {
    @inject(PebbleWorkbenchService) protected readonly service!: PebbleWorkbenchService;
    @inject(PreferenceSchemaService) protected readonly schema!: PreferenceSchemaService;

    async onStart(): Promise<void> {
        await this.schema.ready;
        const defaults = this.schema.getDefaultValue('clangd.arguments', undefined);
        if (!Array.isArray(defaults)) { return; }
        const args = await this.service.clangdArguments(defaults.map(String));
        if (args) { this.schema.registerOverride('clangd.arguments', undefined, args); }
    }
}
