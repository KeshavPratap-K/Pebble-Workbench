import { CommandService } from '@theia/core/lib/common/command';
import { MessageService } from '@theia/core/lib/common/message-service';
import URI from '@theia/core/lib/common/uri';
import * as React from '@theia/core/shared/react';
import { Fields, LiveValue, LiveValues, ReadFields, isWhole } from '@pebble-workbench/core/lib/live-values';
import { FileDialogService } from '@theia/filesystem/lib/browser/file-dialog/file-dialog-service';
import type { LoadedPlugin, OperationResult, PebbleWorkbenchService, PluginField, PluginForm, PluginPackage } from '../common/pebble-runtime-protocol.js';
import { ConfirmOptions, confirmAction } from './pebble-dialog.js';
import type { PebbleModel } from './pebble-model.js';

export type SwitchInput = React.InputHTMLAttributes<HTMLInputElement> & { [data: `data-${string}`]: string };

/** What the Plugins tab needs from the emulator panel. */
export interface PluginsHost {
    model: PebbleModel;
    service: PebbleWorkbenchService;
    commands: CommandService;
    messages: MessageService;
    fileDialog: FileDialogService;
    update(): void;
    /** The panel's way to run one control: busy state, result line and error messages. */
    control(key: string, control: () => Promise<OperationResult>, label: string, emulator?: string): Promise<boolean>;
    busy(): boolean;
    /** "in Pebble-Dev", "on this computer". */
    runtimeWhere(): string;
    group(id: string, title: string, summary: React.ReactNode, body: React.ReactNode, footer?: React.ReactNode): React.ReactNode;
    /** The panel's values that are sent without a button, and its rows for them. */
    values: LiveValues;
    field(key: string, field: string, known: Fields, read: ReadFields, valid?: (text: string) => boolean): React.InputHTMLAttributes<HTMLInputElement>;
    toggle(key: string, change: Fields, known: Fields, read: ReadFields): void;
    switchRow(label: string, checked: boolean, change: (on: boolean) => void, input: SwitchInput): React.ReactNode;
}

/** Forms whose fields each mean something alone. The others describe one thing (an event, a track) together, so they have a button. */
const LIVE_FORMS = ['phone', 'units'];

/**
 * The Plugins tab of the emulator panel: test readings for the phone app's built-in plugins, and the
 * third-party plugins the user loaded. Everything is sent with the id of the emulator shown.
 */
export class PluginsView {
    protected formId = 'weather';
    /** Edited, not applied values, of the form shown. */
    protected draft: Record<string, string> = {};
    protected loading = 0;

    constructor(protected readonly host: PluginsHost) { }

    /** The emulator shown changed: edits belonged to the one before. */
    reset(): void {
        this.draft = {};
        void this.refresh();
    }

    async refresh(): Promise<void> {
        const call = ++this.loading;
        try {
            const info = await this.host.service.pluginData(this.host.model.state.activeEmulator);
            // A later call, or another emulator shown meanwhile, wins.
            if (call !== this.loading || info.emulator !== this.host.model.state.activeEmulator) { return; }
            this.host.model.pluginData = info;
            this.host.model.fire();
        } catch {
            // The tab keeps what it showed; the next change reads again.
        }
    }

    protected async run(label: string, action: (emulator: string | undefined) => Promise<OperationResult>): Promise<boolean> {
        const emulator = this.host.model.state.activeEmulator;
        const ok = await this.host.control('plugins', () => action(emulator), label, emulator);
        await this.refresh();
        return ok;
    }

    protected async apply(form: PluginForm, empty = false): Promise<void> {
        const values = empty ? null : Object.fromEntries(form.fields.map(f => [f.id, this.draft[f.id] ?? f.value]));
        if (await this.run(form.name, emulator => this.host.service.setPluginReading(form.id, values, emulator))) {
            this.draft = {};
            this.host.update();
        }
    }

    protected async load(): Promise<void> {
        const file = await this.host.fileDialog.showOpenDialog({
            title: 'Load a plugin (.pbw)', openLabel: 'Review', canSelectFiles: true, canSelectFolders: false, canSelectMany: false,
            filters: { 'Pebble plugin bundle': ['pbw'] },
        });
        if (!file) { return; }
        let r: Awaited<ReturnType<PebbleWorkbenchService['inspectPlugin']>>;
        try {
            r = await this.host.service.inspectPlugin(file.toString());
        } catch (e) {
            void this.host.messages.error(`The plugin could not be read: ${(e as Error).message}`);
            return;
        }
        if (!r.plugin) {
            r.diagnostics.forEach(d => this.host.messages.error(d.message));
            return;
        }
        const replaces = this.host.model.pluginData?.library.find(p => p.uuid === r.plugin!.uuid);
        if (!await confirmAction(this.review(r.plugin, file, replaces))) { return; }
        await this.run(`Load ${r.plugin.name}`, () => this.host.service.addPlugin(file.toString(), r.plugin!.sha256));
    }

    /** What the user decides about. The plugin's own text only ever becomes text content, never markup. */
    protected review(plugin: PluginPackage, file: URI, replaces: LoadedPlugin | undefined): ConfirmOptions {
        const named = (p: { name: string; version?: string }) => `${p.name}${p.version ? ` ${p.version}` : ''}`;
        return {
            title: 'Load plugin', question: `Load ${named(plugin)}?`, ok: 'Load plugin',
            text: [
                `This third-party plugin is code from its author${plugin.author ? ` (${plugin.author}, as it says)` : ''}. Installed on an emulator, it runs in the phone simulator ${this.host.runtimeWhere()} whenever an app uses it.`,
                'The emulator grants every permission and does not block network requests the plugin did not declare, so it is not a sandbox. Load only plugins you trust.',
                ...plugin.oauth.length ? [`It signs in to ${plugin.oauth.join(', ')} (through the Pebble app store, with your pebble login).`] : [],
                `Loading keeps a copy in Pebble Workbench and runs nothing.${replaces ? ` It replaces the loaded ${named(replaces)}.` : ''}`,
            ],
            details: [
                ['Author (as it says)', plugin.author ?? 'not given'],
                ['Source', 'A file on this PC'],
                ['Path', file.path.fsPath()],
                ['Id', plugin.uuid],
                ['SHA-256', plugin.sha256],
                ['Description', plugin.description ?? 'none'],
                ['Sources', plugin.sources.join(', ') || 'none'],
                ['Actions', plugin.actions.join(', ') || 'none'],
                ['Declares permissions', plugin.permissions.join('; ') || 'none'],
            ],
        };
    }

    protected async remove(plugin: LoadedPlugin): Promise<void> {
        const ok = await confirmAction({
            title: 'Remove plugin', question: `Remove ${plugin.name}?`, danger: true, ok: 'Remove',
            text: 'It is taken off every emulator, running or not, and Pebble Workbench’s copy is deleted. The file you loaded it from stays.',
        });
        if (ok) { await this.run(`Remove ${plugin.name}`, () => this.host.service.removePlugin(plugin.uuid)); }
    }

    /** A field of LIVE_FORMS: sent with the rest of its form as soon as it is finished. */
    protected liveField(form: PluginForm, f: PluginField): React.ReactNode {
        const key = `form-${form.id}`, known = Object.fromEntries(form.fields.map(x => [x.id, x.value])), emulator = this.host.model.state.activeEmulator;
        const valid = (text: string) => f.type !== 'number' || isWhole(text, f.min!, f.max!);
        const read = (values: Fields): LiveValue | string => {
            const wrong = form.fields.find(x => x.type === 'number' && !isWhole(values[x.id], x.min!, x.max!));
            return wrong ? `${wrong.label} not sent: enter a whole number from ${wrong.min} to ${wrong.max}.` : { fields: values, send: async () => {
                const ok = await this.host.control('plugins', () => this.host.service.setPluginReading(form.id, values, emulator), form.name, emulator);
                await this.refresh();
                return ok;
            } };
        };
        const value = this.host.values.fields(emulator ?? '', key, known)[f.id], className = `pebble-field-${f.id}`;
        if (f.type === 'check') { return <React.Fragment key={f.id}>{this.host.switchRow(f.label, value === 'true', on => this.host.toggle(key, { [f.id]: String(on) }, known, read), { className })}</React.Fragment>; }
        const input = f.type === 'select' ? <select className={`theia-select pebble-grow ${className}`} aria-label={f.label} value={value} onChange={e => this.host.toggle(key, { [f.id]: e.target.value }, known, read)}>
            {f.options!.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}</select>
            : <input className={`theia-input ${f.type === 'text' ? 'pebble-grow ' : ''}${className}`} type={f.type} aria-label={f.unit ? `${f.label} (${f.unit})` : f.label} title='Sent with Enter or when you leave it.'
                min={f.min} max={f.max} maxLength={f.maxLength} {...this.host.field(key, f.id, known, read, valid)} />;
        return <div className='pebble-row' key={f.id}><span className='pebble-label' title={f.label}>{f.label}</span>
            {f.unit ? <span className='pebble-with-unit'>{input}<span className='pebble-unit'>{f.unit}</span></span> : input}</div>;
    }

    protected field(form: PluginForm, f: PluginField): React.ReactNode {
        const value = this.draft[f.id] ?? f.value;
        const set = (v: string) => {
            this.draft[f.id] = v;
            // The value box belongs to the setting chosen.
            if (f.id === 'setting') { delete this.draft.value; }
            this.host.update();
        };
        const className = `pebble-field-${f.id}${f.id === 'place' || f.id === 'temperature' && form.id === 'weather' ? ` pebble-${f.id}` : ''}`;
        const control = f.type === 'select' ? <select className={`theia-select pebble-grow ${className}`} aria-label={f.label} value={value} onChange={e => set(e.target.value)}>
            {f.options!.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}</select>
            : f.type === 'check' ? <label className='pebble-check'><input type='checkbox' className={className} checked={value === 'true'} onChange={e => set(String(e.target.checked))} />{f.label}</label>
                : <input className={`theia-input ${f.type === 'text' ? 'pebble-grow ' : ''}${className}`} type={f.type} aria-label={f.unit ? `${f.label} (${f.unit})` : f.label}
                    min={f.min} max={f.max} maxLength={f.maxLength} value={value} onChange={e => set(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') { void this.apply(form); } }} />;
        return <div className='pebble-row' key={`${form.id}-${f.id}`}>
            <span className='pebble-label' title={f.label}>{f.type === 'check' ? '' : f.label}</span>
            {f.unit ? <span className={`pebble-with-unit${f.type === 'text' ? ' pebble-grow' : ''}`}>{control}<span className='pebble-unit'>{f.unit}</span></span> : control}
        </div>;
    }

    /** One built-in plugin's form; `label` heads its first row, which shows what apps get now. */
    renderForm(form: PluginForm, label = 'Now', note = form.note): React.ReactNode {
        const live = LIVE_FORMS.includes(form.id);
        return <div className='pebble-plugin-form' data-form={form.id}>
            <div className='pebble-row'><span className='pebble-label'>{label}</span>
                <span className='pebble-muted pebble-ellipsis pebble-weather-now' title={`${form.now}\nApps subscribe to: ${form.sources.join(', ') || 'nothing'}${form.permission ? `\nPermission on a phone: ${form.permission} (the emulator grants it)` : ''}`}>{form.now}</span>
            </div>
            {form.fields.map(f => live ? this.liveField(form, f) : this.field(form, f))}
            {!live && form.fields.length > 0 && <div className='pebble-row pebble-plugin-actions'><span className='pebble-label' />
                {form.emptyLabel && <button className='pebble-link-button' data-action={`empty-${form.id}`} disabled={this.host.busy()} title='Apps get an empty list from this source'
                    onClick={() => this.apply(form, true)}>{form.emptyLabel}</button>}
                <button className='theia-button secondary pebble-apply' data-action={`set-${form.id}`} disabled={this.host.busy()} onClick={() => this.apply(form)}>Set</button>
            </div>}
            {note && <p className='pebble-hint'><span className='codicon codicon-info' />{note}</p>}
        </div>;
    }

    /** The form with id `id`, once the plugin data is read. */
    form(id: string): PluginForm | undefined { return this.host.model.pluginData?.forms.find(f => f.id === id); }

    protected renderBuiltin(): React.ReactNode {
        const info = this.host.model.pluginData;
        const form = info?.forms.find(f => f.id === this.formId) ?? info?.forms[0];
        const platform = info?.platform;
        return this.host.group('plugin-data', 'Built-in plugins', form ? `${form.name}: ${form.now}` : 'Not read yet', <>
            <div className='pebble-row'><span className='pebble-label'>Plugin</span>
                <select className='theia-select pebble-grow pebble-builtin' aria-label='Built-in plugin' value={form?.id ?? ''}
                    onChange={e => { this.formId = e.target.value; this.draft = {}; this.host.update(); }}>
                    {info?.forms.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}</select>
            </div>
            {form && this.renderForm(form)}
            <p className='pebble-hint pebble-plugin-target'><span className='codicon codicon-info' />{platform
                ? `This made-up data goes to the ${platform} emulator only, until it stops. Editing or resetting the JSON file replaces it on every emulator.`
                : 'No emulator is running: this data is saved in the JSON file, which new emulators start with.'}</p>
        </>, <>
            <button className='pebble-link-button' data-command='pebble.editPluginData' onClick={() => this.host.commands.executeCommand('pebble.editPluginData')}>Edit all data (JSON)</button>
            <button className='pebble-link-button' data-command='pebble.resetPluginData' onClick={() => this.host.commands.executeCommand('pebble.resetPluginData')}>Reset to defaults</button>
        </>);
    }

    protected renderThirdParty(): React.ReactNode {
        const info = this.host.model.pluginData;
        const library = info?.library ?? [];
        const installed = info?.installed;
        const platform = info?.platform;
        const others = installed?.filter(p => !library.some(l => l.uuid === p.uuid)) ?? [];
        const button = (label: string, action: string, disabled: boolean, onClick: () => unknown, title?: string) =>
            <button className='pebble-link-button' data-action={action} disabled={disabled || this.host.busy()} title={title} onClick={onClick}>{label}</button>;
        return this.host.group('third-party', 'Third-party plugins', library.length ? `${library.length} loaded` : 'None loaded', <div className='pebble-third-party'>
            {library.length === 0 && others.length === 0 && <p className='pebble-muted pebble-small'>Load a plugin bundle (.pbw) to test it with your app.</p>}
            {library.map(p => {
                const on = !!installed?.some(i => i.uuid === p.uuid);
                return <div className='pebble-plugin' key={p.uuid} data-plugin={p.uuid}>
                    <div className='pebble-ellipsis' title={`${p.description ?? ''}\nSources: ${p.sources.join(', ') || 'none'}\nActions: ${p.actions.join(', ') || 'none'}`}>
                        <b>{p.name}</b> <span className='pebble-muted'>{p.version}</span></div>
                    <div className='pebble-muted pebble-small pebble-ellipsis' title={p.path}>From file {p.path}</div>
                    <div className='pebble-plugin-row'>
                        <span className='pebble-muted pebble-small pebble-grow pebble-plugin-state'>{!platform ? 'No emulator running' : !installed ? 'Unknown' : on ? `On ${platform}` : `Not on ${platform}`}</span>
                        {button(on ? 'Install again' : 'Install', 'install-plugin', !platform, () => this.run(`Install ${p.name}`, e => this.host.service.installPlugin(p.uuid, e)), platform ? undefined : 'Start an emulator first.')}
                        {on && button('Take off', 'unload-plugin', false, () => this.run(`Take ${p.name} off`, e => this.host.service.removeEmulatorPlugin(p.uuid, e)), `Off the ${platform} emulator only`)}
                        {button('Remove', 'remove-plugin', false, () => this.remove(p), 'Off every emulator, and out of Pebble Workbench')}
                    </div>
                </div>;
            })}
            {others.map(p => <div className='pebble-plugin' key={p.uuid} data-plugin={p.uuid}>
                <div className='pebble-ellipsis' title={`Sources: ${p.sources.join(', ') || 'none'}\nActions: ${p.actions.join(', ') || 'none'}`}><b>{p.name}</b></div>
                <div className='pebble-plugin-row'>
                    <span className='pebble-muted pebble-small pebble-grow'>{p.kind === 'app' ? `Came with an app on ${platform}` : `On ${platform}, not loaded here`}</span>
                    {p.kind === 'plugin' && button('Take off', 'unload-plugin', false, () => this.run(`Take ${p.name} off`, e => this.host.service.removeEmulatorPlugin(p.uuid, e)))}
                </div>
            </div>)}
        </div>, button('Load .pbw…', 'load-plugin', false, () => this.load(), 'Choose a plugin bundle on this PC; you see what it is before it is loaded'));
    }

    render(): React.ReactNode {
        const error = this.host.model.pluginData?.error;
        return <>
            {error && <p className='pebble-hint' role='alert'><span className='codicon codicon-warning' />{error}</p>}
            {this.renderBuiltin()}
            {this.renderThirdParty()}
        </>;
    }
}
