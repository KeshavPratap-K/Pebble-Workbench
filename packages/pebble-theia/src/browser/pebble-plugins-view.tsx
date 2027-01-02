import { CommandService } from '@theia/core/lib/common/command';
import { MessageService } from '@theia/core/lib/common/message-service';
import URI from '@theia/core/lib/common/uri';
import * as React from '@theia/core/shared/react';
import { Fields, LiveValue, LiveValues, ReadFields, isWhole } from '@pebble-workbench/core/lib/live-values';
import { FORM_SITUATIONS, situationOf, withDefaults } from '@pebble-workbench/core/lib/situations';
import { FileDialogService } from '@theia/filesystem/lib/browser/file-dialog/file-dialog-service';
import type { LoadedPlugin, OperationResult, PebbleWorkbenchService, PluginField, PluginForm, PluginPackage } from '../common/pebble-runtime-protocol.js';
import { ConfirmOptions, confirmAction } from './pebble-dialog.js';
import type { PebbleModel } from './pebble-model.js';

export type SwitchInput = React.InputHTMLAttributes<HTMLInputElement> & { [data: `data-${string}`]: string };

/** What a group of controls has besides its rows: its exact fields behind "More", its links, and its summary while open. */
export interface GroupExtras { more?: React.ReactNode; footer?: React.ReactNode; openSummary?: React.ReactNode }
export interface Choice { value: string; label: string; action?: string; title?: string; /** Why this one cannot be chosen. */ unavailable?: string }
export interface SliderOptions { label: string; min: number; max: number; text: string; value: string; gate?: { disabled: boolean; title?: string } }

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
    group(id: string, title: string, summary: React.ReactNode, body: React.ReactNode, extras?: GroupExtras): React.ReactNode;
    /** The panel's values that are sent without a button, and its rows for them. */
    values: LiveValues;
    field(key: string, field: string, known: Fields, read: ReadFields, valid?: (text: string) => boolean): React.InputHTMLAttributes<HTMLInputElement>;
    toggle(key: string, change: Fields, known: Fields, read: ReadFields): void;
    /** One row of choices, of which one may be active; without a label it fills the row. */
    choices(label: string | undefined, name: string, options: readonly Choice[], active: string | undefined, pick: (value: string) => void, gate?: { disabled: boolean; title?: string }): React.ReactNode;
    sliderRow(key: string, field: string, known: Fields, read: ReadFields, options: SliderOptions): React.ReactNode;
}

/** The exact fields of each form behind "More", row by row; [field, unit] where the unit says what the second number is. */
const ROWS: Record<string, [label: string, ...fields: (string | [string, string])[]][]> = {
    weather: [['Place', 'place'], ['Condition', 'condition'], ['Now', 'temperature', ['feels', 'feels']], ['High, low', 'high', 'low'], ['Rain, UV', 'rain', ['uv', 'UV']]],
    music: [['Title', 'title'], ['Artist', 'artist'], ['Album', 'album'], ['Artwork', 'artwork']],
    units: [['Temperature', 'temperature'], ['Distance', 'distance'], ['Wind speed', 'wind'], ['Pressure', 'pressure'], ['Rain', 'precipitation'], ['Clock', 'clock'], ['Language', 'locale']],
    calendar: [['Event', 'name'], ['Location', 'location'], ['Starts, lasts', 'startsIn', 'duration']],
    notifications: [['From', 'sender'], ['Text', 'body'], ['App', 'app']],
    phone: [['Battery, cell', 'battery', 'cell']],
};
/** As many choices fit beside each other; more are a list. */
const CHOICES_MAX = 4;

/**
 * The Plugins tab of the emulator panel: test readings for the phone app's built-in plugins, and the
 * third-party plugins the user loaded. Everything is sent with the id of the emulator shown.
 */
export class PluginsView {
    /** The watch setting chosen. */
    protected setting = '';
    protected loading = 0;

    constructor(protected readonly host: PluginsHost) { }

    /** The emulator shown changed: edits belonged to the one before. */
    reset(): void {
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
            title: 'Load Plugin', question: `Load ${named(plugin)}?`, ok: 'Load plugin',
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
            title: 'Remove Plugin', question: `Remove ${plugin.name}?`, danger: true, ok: 'Remove',
            text: 'It is taken off every emulator, running or not, and Pebble Workbench’s copy is deleted. The file you loaded it from stays.',
        });
        if (ok) { await this.run(`Remove ${plugin.name}`, () => this.host.service.removePlugin(plugin.uuid)); }
    }

    /** Sends a form's values, or an empty list, as one live value of the emulator shown now. */
    protected send(form: PluginForm, fields: Fields, values: Record<string, string> | null): LiveValue {
        const emulator = this.host.model.state.activeEmulator;
        return { fields, send: async () => {
            const ok = await this.host.control('plugins', () => this.host.service.setPluginReading(form.id, values, emulator), form.name, emulator);
            await this.refresh();
            return ok;
        } };
    }

    /** What apps get now of a form, and how its edited fields are sent: together, as they describe one thing. */
    protected live(form: PluginForm): { key: string; known: Fields; now: Fields; read: ReadFields } {
        const key = `form-${form.id}`, known: Fields = { ...Object.fromEntries(form.fields.map(f => [f.id, f.value])), count: String(form.count ?? 1) };
        const read = (values: Fields): LiveValue | string => {
            if (values.count === '0' && known.count !== '0') { return this.send(form, values, null); }
            // Typed after an empty list: what was not typed gets a default.
            const all: Fields = { ...known.count === '0' ? withDefaults(form.id, values) : values, count: values.count === '0' ? '1' : values.count };
            const wrong = form.fields.find(f => !this.valid(f, all[f.id] ?? '', f.value));
            return wrong ? `${wrong.label} not sent: enter a whole number from ${wrong.min} to ${wrong.max}.` : this.send(form, all, all);
        };
        return { key, known, now: this.host.values.fields(this.host.model.state.activeEmulator ?? '', key, known), read };
    }

    /** A number in its limits; one that the data does not have may stay empty. */
    protected valid(f: PluginField, text: string, known = f.value): boolean {
        return f.type !== 'number' || !text.trim() && !known || /^-?\d+$/.test(text.trim()) && Number(text) >= f.min! && Number(text) <= f.max!;
    }

    protected input(form: PluginForm, f: PluginField, unit = f.unit): React.ReactNode {
        const { key, known, now, read } = this.live(form), value = now[f.id] ?? '', className = `pebble-field-${f.id}`;
        if (f.type === 'select') {
            const pick = (v: string) => this.host.toggle(key, { [f.id]: v }, known, read);
            return f.options!.length <= CHOICES_MAX ? <React.Fragment key={f.id}>{this.segments(f.label, f.options!, value, pick)}</React.Fragment>
                : <select key={f.id} className={`theia-select pebble-grow ${className}`} aria-label={f.label} value={value} onChange={e => pick(e.target.value)}>
                    {f.options!.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}</select>;
        }
        const input = <input key={f.id} className={`theia-input ${f.type === 'text' ? 'pebble-grow ' : ''}${className}`} type={f.type} aria-label={unit ? `${f.label} (${f.unit ?? unit})` : f.label} title={`${f.hint ? `${f.hint}\n` : ''}Sent with Enter or when you leave these fields.`}
            min={f.min} max={f.max} maxLength={f.maxLength} {...this.host.field(key, f.id, known, read, text => this.valid(f, text))} />;
        return unit ? <span key={f.id} className={`pebble-with-unit${f.type === 'text' ? ' pebble-grow' : ''}`}>{input}<span className='pebble-unit'>{unit}</span></span> : input;
    }

    protected segments(name: string, options: { value: string; label: string }[], active: string, pick: (value: string) => void): React.ReactNode {
        return <span className='pebble-segmented' role='group' aria-label={name}>{options.map(o =>
            <button key={o.value} className={o.value === active ? 'active' : ''} aria-pressed={o.value === active} onClick={() => pick(o.value)}>{o.label}</button>)}</span>;
    }

    /** The exact fields of a form, behind its "More". */
    protected fields(form: PluginForm): React.ReactNode {
        const by = (id: string) => form.fields.find(f => f.id === id)!;
        return <div className='pebble-plugin-form' data-form={form.id} data-live={`form-${form.id}`}>
            {ROWS[form.id].map(([label, ...fields]) => <div className='pebble-row' key={label}><span className='pebble-label' title={label}>{label}</span>
                {fields.map(f => typeof f === 'string' ? this.input(form, by(f)) : this.input(form, by(f[0]), f[1]))}</div>)}
        </div>;
    }

    /** One built-in plugin as a group: its situations, and its exact fields behind "More". */
    protected renderForm(id: string, form: PluginForm, title: string, label?: string, before?: React.ReactNode): React.ReactNode {
        const { key, known, now, read } = this.live(form), { situations } = FORM_SITUATIONS[form.id];
        const pick = (chosen: string) => {
            const { values } = situations.find(s => s.id === chosen)!;
            this.host.toggle(key, values ? { ...withDefaults(form.id, { ...now, ...values }), count: '1' } : { count: '0' }, known, read);
        };
        return this.host.group(id, title, <span title={this.about(form)}>{form.now}</span>, <>
            {before}
            {this.host.choices(label, label ?? title, situations.map(s => ({ value: s.id, label: s.label, action: `${form.id}-${s.id}` })), situationOf(form.id, now), pick)}
        </>, { more: this.fields(form) });
    }

    protected about(form: PluginForm): string {
        return [form.now, `Apps subscribe to: ${form.sources.join(', ') || 'nothing'}`, ...form.permission ? [`Permission on a phone: ${form.permission} (the emulator grants it)`] : [], ...form.note ? [form.note] : []].join('\n');
    }

    /** The form with id `id`, once the plugin data is read. */
    form(id: string): PluginForm | undefined { return this.host.model.pluginData?.forms.find(f => f.id === id); }

    /** The Phone plugin's reading, which is in the Phone tab: what the simulated phone itself has. */
    renderPhoneData(): React.ReactNode {
        const form = this.form('phone');
        if (!form) { return undefined; }
        const { key, known, now, read } = this.live(form), battery = form.fields.find(f => f.id === 'battery')!;
        return this.renderForm('phone-data', form, 'Phone battery, network', 'Network',
            this.host.sliderRow(key, 'battery', known, read, { label: 'Battery', min: 0, max: 100, value: isWhole(now.battery, 0, 100) ? now.battery : battery.value, text: `${now.battery} %` }));
    }

    /** One setting of the watch at a time: a switch, or a number with its limits checked by the backend. */
    protected renderSettings(form: PluginForm): React.ReactNode {
        const all = form.fields.find(f => f.id === 'setting')!.options!, chosen = all.find(o => o.value === this.setting) ?? all[0];
        if (!chosen) { return undefined; }
        const key = `setting-${chosen.value}`, known = { value: chosen.now ?? '' }, emulator = this.host.model.state.activeEmulator ?? '';
        const read = (values: Fields) => this.send(form, values, { setting: chosen.value, value: values.value });
        const value = this.host.values.fields(emulator, key, known).value;
        const input = ['on', 'off'].includes(known.value)
            ? this.segments(chosen.label, [{ value: 'on', label: 'On' }, { value: 'off', label: 'Off' }], value, v => this.host.toggle(key, { value: v }, known, read))
            : <input className='theia-input pebble-grow pebble-field-value' type='number' aria-label={chosen.label} title='A whole number. Sent with Enter or when you leave it.' {...this.host.field(key, 'value', known, read)} />;
        return this.host.group('plugin-watch', 'Watch settings', <span title={this.about(form)}>{form.now}</span>, <div className='pebble-row'>
            <select className='theia-select pebble-grow pebble-field-setting' aria-label='Watch setting' value={chosen.value} onChange={e => { this.setting = e.target.value; this.host.update(); }}>
                {all.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}</select>{input}
        </div>);
    }

    protected renderBuiltin(): React.ReactNode {
        const settings = this.form('watch');
        return <>
            {([['weather', 'Weather'], ['music', 'Music'], ['units', 'Units'], ['calendar', 'Calendar'], ['notifications', 'Notifications']] as const).map(([id, title]) => {
                const form = this.form(id);
                return form && <React.Fragment key={id}>{this.renderForm(`plugin-${id}`, form, title)}</React.Fragment>;
            })}
            {settings && this.renderSettings(settings)}
            <div className='pebble-group-foot pebble-plugin-data'>
                <button className='pebble-link-button' data-command='pebble.editPluginData' onClick={() => this.host.commands.executeCommand('pebble.editPluginData')}>Edit all data (JSON)</button>
                <button className='pebble-link-button' data-command='pebble.resetPluginData' onClick={() => this.host.commands.executeCommand('pebble.resetPluginData')}>Reset to defaults</button>
            </div>
        </>;
    }

    /** Where this tab's made-up data goes: the one line of text the tab has. */
    get info(): string {
        const platform = this.host.model.pluginData?.platform;
        return platform ? `This made-up data goes to the ${platform} emulator only, until it stops.` : 'No emulator is running: this data is saved in the JSON file, which new emulators start with.';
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
        </div>, { footer: button('Load .pbw…', 'load-plugin', false, () => this.load(), 'Choose a plugin bundle (.pbw) on this PC to test it with your app; you see what it is before it is loaded') });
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
