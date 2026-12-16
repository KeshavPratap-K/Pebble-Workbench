import * as React from '@theia/core/shared/react';
import { ConfirmDialog, DialogProps } from '@theia/core/lib/browser/dialogs';
import { ReactDialog } from '@theia/core/lib/browser/dialogs/react-dialog';
import { Message } from '@theia/core/lib/browser/widgets/widget';
import { codicon } from '@theia/core/lib/browser/widgets/widget';
import { SOURCE_PROTOCOLS, newSourceId, sourceErrors, sourceUrlWarning, normalizeSourceUrl } from '@pebble-workbench/core/lib/extension-source-rules';
import { ExtensionSource, ExtensionSourcesConfig, SourceTestResult, VsixReport } from '../common/pebble-extensions-protocol.js';
import { PebbleMarketplace } from './pebble-marketplace.js';

interface Form { source: ExtensionSource; editing: boolean; errors: string[]; test?: SourceTestResult; testing?: boolean; }

/** Manage Extension Sources: every change is checked and saved at once. */
export class PebbleSourcesDialog extends ReactDialog<void> {
    protected form: Form | undefined;
    protected readonly tests = new Map<string, SourceTestResult | 'testing'>();
    protected failure: string | undefined;

    constructor(protected readonly market: PebbleMarketplace, props: DialogProps = { title: 'Extension Sources' }) {
        super(props);
        this.addClass('pebble-sources-dialog');
        this.appendCloseButton('Close');
    }

    get value(): void { return undefined; }

    protected override onAfterAttach(message: Message): void {
        super.onAfterAttach(message);
        void this.market.reload().then(() => this.update());
    }

    /** Enter in a field of the form must not close the dialog. */
    protected override handleEnter(event: KeyboardEvent): boolean | void {
        if (this.form && event.target instanceof HTMLInputElement) { void this.submit(); }
        return false;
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

    protected move(index: number, by: number): void {
        const sources = [...this.config.sources];
        const [moved] = sources.splice(index, 1);
        sources.splice(index + by, 0, moved);
        void this.save({ ...this.config, sources });
    }

    protected async remove(source: ExtensionSource): Promise<void> {
        const ok = await new ConfirmDialog({ title: `Remove ${source.name}?`, msg: 'Extensions installed from it stay installed. They get no updates from other sources.', ok: 'Remove' }).open();
        if (ok) { void this.save({ ...this.config, sources: this.config.sources.filter(s => s.id !== source.id) }); }
    }

    protected async reset(): Promise<void> {
        const ok = await new ConfirmDialog({ title: 'Reset extension sources?', msg: 'The list is replaced by the official Open VSX registry. Installed extensions stay installed.', ok: 'Reset' }).open();
        if (!ok) { return; }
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
        this.form = { ...this.form, source: { ...this.form.source, ...patch }, errors: [], test: 'url' in patch ? undefined : this.form.test };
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
            this.form = undefined;
            this.tests.delete(source.id);
            this.update();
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

    protected button(label: string, icon: string, run: () => void, disabled = false): React.ReactNode {
        return <button type='button' className='pebble-icon-button' title={label} aria-label={label} disabled={disabled} onClick={run}><i className={codicon(icon)} /></button>;
    }

    protected render(): React.ReactNode {
        const state = this.market.sources;
        if (!state) { return <p>Loading…</p>; }
        const { sources, defaultSourceId } = state.config;
        const form = this.form;
        return <div className='pebble-sources'>
            <p>Extensions are searched in the enabled sources: the default one first, then from top to bottom.</p>
            {state.error && <div className='pebble-source-test error' role='alert'>{state.error} Reset to Defaults replaces it.</div>}
            {this.failure && <div className='pebble-source-test error' role='alert'>{this.failure}</div>}
            <ul>
                {sources.map((s, i) => <li key={s.id} data-source={s.id}>
                    <label title='Enabled'><input type='checkbox' className='theia-input' checked={s.enabled} onChange={e => this.change(s.id, { enabled: e.target.checked })} /></label>
                    <div className='pebble-source-text'>
                        <div><strong>{s.name}</strong>{s.id === defaultSourceId && <span className='pebble-extension-source'>Default</span>}{!s.enabled && <small> disabled</small>}</div>
                        <small title={s.url}>{s.url}</small>
                        {this.warning(s.url)}
                        {this.outcome(this.tests.get(s.id))}
                    </div>
                    <div className='pebble-source-actions'>
                        {this.button('Make default', s.id === defaultSourceId ? 'star-full' : 'star-empty', () => this.save({ ...state.config, defaultSourceId: s.id }), !s.enabled || s.id === defaultSourceId)}
                        {this.button('Move up', 'arrow-up', () => this.move(i, -1), i === 0)}
                        {this.button('Move down', 'arrow-down', () => this.move(i, 1), i === sources.length - 1)}
                        {this.button('Test connection', 'plug', () => this.test(s))}
                        {this.button('Edit', 'edit', () => this.edit(s))}
                        {this.button('Remove', 'trash', () => this.remove(s))}
                    </div>
                </li>)}
                {!sources.length && <li>No source is configured.</li>}
            </ul>
            {form ? <fieldset>
                <legend>{form.editing ? 'Edit source' : 'Add source'}</legend>
                <label>Name<input className='theia-input' autoFocus value={form.source.name} onChange={e => this.patch({ name: e.target.value })} /></label>
                <label>Protocol<select className='theia-select' value={form.source.protocol} onChange={e => this.patch({ protocol: e.target.value as ExtensionSource['protocol'] })}>
                    {SOURCE_PROTOCOLS.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
                </select></label>
                <label>Registry URL<input className='theia-input' spellCheck={false} value={form.source.url} onChange={e => this.patch({ url: e.target.value })} /></label>
                <label className='pebble-source-check'><input type='checkbox' className='theia-input' checked={form.source.enabled} onChange={e => this.patch({ enabled: e.target.checked })} />Enabled</label>
                <p><small>Only configure extension sources you trust and are authorized to access.</small></p>
                {this.warning(form.source.url)}
                {form.errors.map(e => <div key={e} className='pebble-source-test error' role='alert'>{e}</div>)}
                {this.outcome(form.testing ? 'testing' : form.test)}
                <div className='pebble-extension-buttons'>
                    <button type='button' className='theia-button secondary' disabled={form.testing} onClick={() => this.testForm()}>Test Connection</button>
                    <button type='button' className='theia-button secondary' onClick={() => { this.form = undefined; this.update(); }}>Cancel</button>
                    <button type='button' className='theia-button' onClick={() => this.submit()}>{form.editing ? 'Save' : 'Add'}</button>
                </div>
            </fieldset> : <div className='pebble-extension-buttons'>
                <button type='button' className='theia-button' onClick={() => this.edit()}>Add Source...</button>
                <button type='button' className='theia-button secondary' onClick={() => this.reset()}>Reset to Defaults</button>
            </div>}
        </div>;
    }
}

/** What a package is, before anything is installed. Returns true to install it. */
export async function confirmVsix(report: VsixReport): Promise<boolean> {
    const info = report.info!;
    const node = document.createElement('div');
    node.className = 'pebble-vsix-confirm';
    const line = (name: string, value: string) => {
        const row = node.appendChild(document.createElement('div'));
        row.appendChild(document.createElement('span')).textContent = name;
        row.appendChild(document.createElement('span')).textContent = value;
    };
    const older = report.installed && compareVersions(info.version, report.installed) < 0;
    line('Extension', `${info.displayName} (${info.id})`);
    line('Publisher', info.publisher);
    line('Version', info.version + (info.preRelease ? ' (pre-release)' : '') + (report.installed ? ` — replaces ${report.installed}${older ? ' (downgrade)' : ' (upgrade)'}` : ''));
    line('Requires VS Code API', info.engine!);
    if (info.targetPlatform) { line('Platform', info.targetPlatform); }
    if (info.dependencies.length) { line('Depends on', info.dependencies.join(', ')); }
    if (info.packed.length) { line('Also installs', info.packed.join(', ')); }
    if (info.license) { line('License', info.license); }
    line('Size', `${(info.size / 1048576).toFixed(2)} MB`);
    line('SHA-256', info.sha256);
    if (report.from) { line('Downloaded from', report.from); }
    const warn = node.appendChild(document.createElement('p'));
    warn.textContent = (info.hasCode ? 'This extension contains code that runs with your user rights. ' : '')
        + 'Pebble Workbench cannot check who made this package. Install it only if you trust where it came from.'
        + (info.dependencies.length || info.packed.length ? ' Dependencies are taken from your extension sources.' : '');
    if (report.warning) { node.appendChild(document.createElement('p')).textContent = report.warning; }
    return !!await new ConfirmDialog({
        title: report.installed ? (older ? 'Downgrade extension?' : 'Upgrade extension?') : 'Install extension from package?',
        msg: node, ok: 'Install',
    }).open();
}

function compareVersions(a: string, b: string): number {
    const parts = (v: string) => v.split(/[-+]/)[0].split('.').map(Number);
    const [x, y] = [parts(a), parts(b)];
    return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}
