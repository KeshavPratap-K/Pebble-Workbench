import * as React from '@theia/core/shared/react';
import { ContextMenuRenderer } from '@theia/core/lib/browser';
import { ReactDialog } from '@theia/core/lib/browser/dialogs/react-dialog';
import { Message } from '@theia/core/lib/browser/widgets/widget';
import { codicon } from '@theia/core/lib/browser/widgets/widget';
import { SOURCE_PROTOCOLS, moveSource, newSourceId, sourceErrors, sourceUrlWarning, normalizeSourceUrl } from '@pebble-workbench/core/lib/extension-source-rules';
import { ExtensionSource, ExtensionSourcesConfig, SourceTestResult, VsixReport } from '../common/pebble-extensions-protocol.js';
import { confirmAction } from './pebble-dialog.js';
import { openMenu } from './pebble-menu.js';
import { PebbleMarketplace } from './pebble-marketplace.js';

interface Form { source: ExtensionSource; editing: boolean; errors: string[]; test?: SourceTestResult; testing?: boolean; }

const TITLE = 'Extension Sources';
/** `focus` for the Add source button; a source's own id stands for its menu button. */
const ADD = '+';

/** Manage Extension Sources: a switch and a menu for each source, or the form for one. Every change is checked and saved at once. */
export class PebbleSourcesDialog extends ReactDialog<void> {
    protected form: Form | undefined;
    protected readonly tests = new Map<string, SourceTestResult | 'testing'>();
    protected failure: string | undefined;
    /** What gets the focus when it is drawn next, because the control that had it is gone or has moved. */
    protected focus: string | undefined;
    protected readonly resetButton = this.link('Reset to defaults', () => this.reset());
    protected readonly testButton = this.link('Test connection', () => this.testForm());
    protected readonly cancelButton = document.createElement('button');
    protected readonly saveButton = document.createElement('button');

    constructor(protected readonly market: PebbleMarketplace, protected readonly menus: ContextMenuRenderer) {
        super({ title: TITLE });
        this.addClass('pebble-dialog');
        this.addClass('pebble-sources-dialog');
        const block = this.contentNode.parentElement!;
        block.setAttribute('role', 'dialog');
        block.setAttribute('aria-modal', 'true');
        block.setAttribute('aria-label', TITLE);
        this.controlPanel.classList.add('pebble-footer');
        this.controlPanel.append(this.resetButton, this.testButton);
        this.appendAcceptButton('Close');
        this.cancelButton.className = 'theia-button secondary';
        this.cancelButton.textContent = 'Cancel';
        this.cancelButton.addEventListener('click', () => this.endForm());
        this.saveButton.className = 'theia-button main';
        this.saveButton.addEventListener('click', () => { void this.submit(); });
        this.controlPanel.append(this.cancelButton, this.saveButton);
        this.updateFooter();
    }

    get value(): void { return undefined; }

    protected link(label: string, run: () => unknown): HTMLButtonElement {
        const button = document.createElement('button');
        button.className = 'pebble-link-button';
        button.textContent = label;
        button.addEventListener('click', () => { void run(); });
        return button;
    }

    /** The footer belongs to the list or to the form. */
    protected updateFooter(): void {
        const { form } = this;
        this.resetButton.hidden = this.acceptButton!.hidden = !!form;
        this.testButton.hidden = this.cancelButton.hidden = this.saveButton.hidden = !form;
        this.testButton.disabled = !!form?.testing;
        this.saveButton.textContent = form?.editing ? 'Save' : 'Add';
    }

    protected override onAfterAttach(message: Message): void {
        super.onAfterAttach(message);
        void this.market.reload().then(() => this.update());
    }

    protected override onUpdateRequest(message: Message): void {
        super.onUpdateRequest(message);
        this.updateFooter();
    }

    /** Enter in a field of the form saves it; it never closes the dialog. */
    protected override handleEnter(event: KeyboardEvent): boolean | void {
        if (this.form && event.target instanceof HTMLInputElement) { void this.submit(); }
        return false;
    }

    /** Escape leaves the form first. */
    protected override handleEscape(event: KeyboardEvent): boolean | void {
        if (this.form) { this.endForm(); return true; }
        return super.handleEscape(event);
    }

    protected endForm(): void {
        this.focus = this.form?.editing ? this.form.source.id : ADD;
        this.form = undefined;
        this.update();
    }

    /** For `ref`: takes the focus when this element is the one waited for. */
    protected focusable(name: string): (element: HTMLElement | null) => void {
        return element => { if (element && this.focus === name) { this.focus = undefined; element.focus(); } };
    }

    protected get config(): ExtensionSourcesConfig { return this.market.sources!.config; }

    protected async save(config: ExtensionSourcesConfig): Promise<boolean> {
        try {
            this.market.sourcesChanged(await this.market.service.saveSources(config));
            this.failure = undefined;
            return true;
        } catch (e) {
            this.failure = (e as Error).message;
            return false;
        } finally {
            this.update();
        }
    }

    protected change(id: string, patch: Partial<ExtensionSource>): void {
        void this.save({ ...this.config, sources: this.config.sources.map(s => s.id === id ? { ...s, ...patch } : s) });
    }

    protected move(id: string, by: 1 | -1): void {
        this.focus = id;
        void this.save(moveSource(this.config, id, by));
    }

    protected async remove(source: ExtensionSource): Promise<void> {
        const ok = await confirmAction({
            title: 'Remove source', question: `Remove ${source.name}?`, danger: true, ok: 'Remove',
            text: 'Extensions installed from it stay installed. They get no updates from other sources.',
        });
        if (ok) { this.focus = ADD; void this.save({ ...this.config, sources: this.config.sources.filter(s => s.id !== source.id) }); }
    }

    protected async reset(): Promise<void> {
        if (!await confirmResetSources()) { return; }
        try {
            this.market.sourcesChanged(await this.market.service.resetSources());
            this.form = undefined;
            this.tests.clear();
            this.failure = undefined;
        } catch (e) {
            this.failure = (e as Error).message;
        }
        this.update();
    }

    protected async test(source: ExtensionSource): Promise<void> {
        this.tests.set(source.id, 'testing');
        this.update();
        try {
            this.tests.set(source.id, await this.market.service.testSource(source.url));
        } catch (e) {
            this.tests.set(source.id, { ok: false, kind: 'network', message: `The test did not finish: ${(e as Error).message}` });
        }
        this.update();
    }

    protected edit(source?: ExtensionSource): void {
        this.form = { source: source ? { ...source } : { id: '', name: '', protocol: 'open-vsx', url: 'https://', enabled: true }, editing: !!source, errors: [] };
        this.update();
    }

    protected patch(patch: Partial<ExtensionSource>): void {
        if (!this.form) { return; }
        // A test of the earlier address says nothing about the new one, so nothing waits for it.
        this.form = { ...this.form, source: { ...this.form.source, ...patch }, errors: [], ...'url' in patch ? { test: undefined, testing: false } : {} };
        this.update();
    }

    protected async testForm(): Promise<void> {
        const form = this.form;
        if (!form) { return; }
        this.form = { ...form, testing: true, test: undefined };
        this.update();
        let test: SourceTestResult;
        try {
            test = await this.market.service.testSource(form.source.url);
        } catch (e) {
            test = { ok: false, kind: 'network', message: `The test did not finish: ${(e as Error).message}` };
        }
        if (this.form?.source.url === form.source.url) { this.form = { ...this.form, testing: false, test }; this.update(); }
    }

    protected async submit(): Promise<void> {
        const form = this.form;
        if (!form) { return; }
        const others = this.config.sources.filter(s => !form.editing || s.id !== form.source.id);
        const source = { ...form.source, name: form.source.name.trim(), id: form.editing ? form.source.id : newSourceId(form.source.name, others) };
        const errors = sourceErrors(source, others);
        if (errors.length) { this.form = { ...form, errors }; this.update(); return; }
        source.url = normalizeSourceUrl(source.url);
        const sources = form.editing ? this.config.sources.map(s => s.id === source.id ? source : s) : [...this.config.sources, source];
        if (await this.save({ ...this.config, sources })) {
            this.tests.delete(source.id);
            this.endForm();
        }
    }

    protected outcome(test: SourceTestResult | 'testing' | undefined): React.ReactNode {
        if (!test) { return undefined; }
        if (test === 'testing') { return <div className='pebble-source-test' role='status'><i className={`${codicon('loading')} codicon-modifier-spin`} /> Testing…</div>; }
        return <div className={`pebble-source-test ${test.ok ? 'ok' : 'error'}`} role='status'><i className={codicon(test.ok ? 'pass' : 'error')} /> {test.message}</div>;
    }

    protected warning(url: string): React.ReactNode {
        let text: string | undefined;
        try { text = sourceUrlWarning(normalizeSourceUrl(url)); } catch { /* reported when saving */ }
        return text && <div className='pebble-source-test warning'><i className={codicon('warning')} /> {text}</div>;
    }

    protected openActions(target: HTMLElement, source: ExtensionSource, index: number): void {
        const { sources, defaultSourceId } = this.config;
        openMenu(this.menus, target, [
            [
                { label: 'Test Connection', run: () => this.test(source) },
                { label: 'Edit...', run: () => this.edit(source) },
                { label: 'Make Default', enabled: source.enabled && source.id !== defaultSourceId, run: () => this.save({ ...this.config, defaultSourceId: source.id }) },
            ],
            [
                { label: 'Move Up', enabled: index > 0, run: () => this.move(source.id, -1) },
                { label: 'Move Down', enabled: index < sources.length - 1, run: () => this.move(source.id, 1) },
            ],
            [{ label: 'Remove...', run: () => this.remove(source) }],
        ]);
    }

    protected renderList(): React.ReactNode {
        const { sources, defaultSourceId } = this.config;
        return <>
            <p className='pebble-muted'>Extensions are searched in the sources that are on: the default one first, then from top to bottom.</p>
            {sources.length ? <ul className='pebble-list'>
                {sources.map((s, i) => <li key={s.id} className='pebble-list-row' data-source={s.id}>
                    <div className='pebble-list-text'>
                        <span className='pebble-source-name'>{s.name}</span>{s.id === defaultSourceId && <span className='pebble-extension-source'>Default</span>}{!s.enabled && <span className='pebble-muted pebble-small'>Off</span>}
                        <div className='pebble-muted pebble-small'>{s.url}</div>
                        {this.warning(s.url)}
                        {this.outcome(this.tests.get(s.id))}
                    </div>
                    <label className='pebble-switch' title={s.enabled ? 'On' : 'Off'}><input type='checkbox' role='switch' aria-label={`Use ${s.name}`} checked={s.enabled} onChange={e => this.change(s.id, { enabled: e.target.checked })} /></label>
                    <button type='button' ref={this.focusable(s.id)} className={`pebble-icon-button ${codicon('ellipsis')}`} title='Test, edit, move, remove' aria-label={`Actions for ${s.name}`} aria-haspopup='menu'
                        onClick={e => this.openActions(e.currentTarget, s, i)} />
                </li>)}
            </ul> : <p>No source is configured.</p>}
            <button type='button' ref={this.focusable(ADD)} className='pebble-link-button' onClick={() => this.edit()}><i className={codicon('add')} aria-hidden='true' />Add source</button>
        </>;
    }

    protected renderForm(form: Form): React.ReactNode {
        const { source, errors } = form;
        return <div className='pebble-source-form' role='group' aria-labelledby='pebble-source-form-title'>
            <h2 id='pebble-source-form-title'>{form.editing ? 'Edit source' : 'Add source'}</h2>
            <label>Name<input className='theia-input' autoFocus value={source.name} onChange={e => this.patch({ name: e.target.value })} /></label>
            <label>Registry URL<input className='theia-input' spellCheck={false} value={source.url} onChange={e => this.patch({ url: e.target.value })} /></label>
            <label>Protocol<select className='theia-select' value={source.protocol} onChange={e => this.patch({ protocol: e.target.value as ExtensionSource['protocol'] })}>
                {SOURCE_PROTOCOLS.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select></label>
            <label className='pebble-switch'><span>Enabled</span><input type='checkbox' role='switch' checked={source.enabled} onChange={e => this.patch({ enabled: e.target.checked })} /></label>
            {this.warning(source.url)}
            {errors.map(e => <div key={e} className='pebble-source-test error' role='alert'><i className={codicon('error')} aria-hidden='true' /> {e}</div>)}
            {this.outcome(form.testing ? 'testing' : form.test)}
            <p className='pebble-muted pebble-small'>Only configure extension sources you trust and are authorized to access.</p>
        </div>;
    }

    protected render(): React.ReactNode {
        const state = this.market.sources;
        if (!state) { return <p>Loading…</p>; }
        return <div className='pebble-panel pebble-sources'>
            {state.error && <div className='pebble-diagnostic error' role='alert'>{state.error} Reset to defaults replaces it.</div>}
            {this.failure && <div className='pebble-diagnostic error' role='alert'>{this.failure}</div>}
            {this.form ? this.renderForm(this.form) : this.renderList()}
        </div>;
    }
}

/** Asks before the list of sources goes back to Open VSX. */
export const confirmResetSources = (): Promise<boolean> => confirmAction({
    title: 'Reset sources', question: 'Reset extension sources?', icon: 'discard', danger: true, ok: 'Reset',
    text: 'The list is replaced by the official Open VSX registry. Installed extensions stay installed.',
});

/** What a package is, before anything is installed. Returns true to install it. */
export function confirmVsix(report: VsixReport): Promise<boolean> {
    const info = report.info!;
    const older = report.installed && compareVersions(info.version, report.installed) < 0;
    const version = info.version + (info.preRelease ? ' (pre-release)' : '');
    const change = !report.installed ? 'Install' : older ? 'Downgrade' : 'Upgrade';
    const facts: [string, string][] = [
        ['Extension', info.id],
        ['Publisher', info.publisher],
        ['Version', version],
        ['Requires VS Code API', info.engine!],
    ];
    if (info.targetPlatform) { facts.push(['Platform', info.targetPlatform]); }
    if (info.license) { facts.push(['License', info.license]); }
    facts.push(['Size', `${(info.size / 1048576).toFixed(2)} MB`], ['SHA-256', info.sha256]);
    const also = [
        info.dependencies.length ? `It depends on ${info.dependencies.join(', ')}.` : '',
        info.packed.length ? `It also installs ${info.packed.join(', ')}.` : '',
        info.dependencies.length || info.packed.length ? 'Dependencies are taken from your extension sources.' : '',
    ].filter(Boolean).join(' ');
    return confirmAction({
        title: `${change} extension`,
        question: report.installed ? `${change} ${info.displayName} from ${report.installed} to ${version}?` : `Install ${info.displayName} ${version}?`,
        text: [
            `The package is from ${info.publisher}${report.from ? `, downloaded from ${report.from}` : ''}. ${info.hasCode ? 'It contains code that runs with your user rights. ' : ''}`
                + 'Pebble Workbench cannot check who made it. Install it only if you trust where it came from.',
            ...also ? [also] : [],
            ...report.warning ? [report.warning] : [],
        ],
        details: facts, icon: 'package', ok: change,
    });
}

function compareVersions(a: string, b: string): number {
    const parts = (v: string) => v.split(/[-+]/)[0].split('.').map(Number);
    const [x, y] = [parts(a), parts(b)];
    return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}
