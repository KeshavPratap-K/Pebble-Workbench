import * as React from '@theia/core/shared/react';
import * as DOMPurify from '@theia/core/shared/dompurify';
import markdownit = require('@theia/core/shared/markdown-it');
import * as semver from 'semver';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { ConfirmDialog } from '@theia/core/lib/browser/dialogs';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { Message } from '@theia/core/lib/browser/widgets/widget';
import { codicon } from '@theia/core/lib/browser/widgets/widget';
import { TreeWidget } from '@theia/core/lib/browser/tree';
import { TreeElementNode } from '@theia/core/lib/browser/source-tree';
import { MessageService } from '@theia/core/lib/common/message-service';
import { CommandService } from '@theia/core/lib/common/command';
import URI from '@theia/core/lib/common/uri';
import { PluginDeployOptions } from '@theia/plugin-ext/lib/common/plugin-protocol';
import { VSXExtension, VSXExtensionComponent, VSXExtensionEditorComponent } from '@theia/vsx-registry/lib/browser/vsx-extension';
import { VSXExtensionEditor } from '@theia/vsx-registry/lib/browser/vsx-extension-editor';
import { ExtensionCard, ExtensionCardTrust } from '@theia/vsx-registry/lib/browser/extension-card';
import { VSXExtensionsSearchModel } from '@theia/vsx-registry/lib/browser/vsx-extensions-search-model';
import { VSXRegistryService } from '@theia/vsx-registry/lib/common/vsx-registry-service';
import { VSXExtensionRaw } from '@theia/ovsx-client';
import { CORE_EXTENSIONS } from '../common/pebble-extensions-protocol.js';
import { OFFICIAL_ORIGIN, PebbleMarketplace } from './pebble-marketplace.js';
import { CATEGORIES, PebbleExtensionsModel, PebbleSearchModel } from './pebble-extensions-model.js';

export const MANAGE_SOURCES = 'pebble.extensions.manageSources';
export const CHECK_UPDATES = 'pebble.extensions.checkUpdates';
const compact = new Intl.NumberFormat('en-US', { notation: 'compact' });
/** Sources the user has already agreed to install from in this window. */
const agreed = new Set<string>();

/** Theia's extension with its source, a warning for core extensions and visible installation failures. */
@injectable()
export class PebbleExtension extends VSXExtension {
    @inject(PebbleMarketplace) readonly marketplace!: PebbleMarketplace;
    @inject(MessageService) protected readonly messages!: MessageService;

    get sourceId(): string | undefined { return this.marketplace.sourceOf(this.id, this.installed); }

    override async install(options?: PluginDeployOptions): Promise<void> {
        const sourceId = this.sourceId;
        const source = this.marketplace.source(sourceId);
        if (source && source.url !== OFFICIAL_ORIGIN && !agreed.has(source.url)) {
            const ok = await new ConfirmDialog({
                title: `Install from ${source.name}?`,
                msg: `"${this.displayName}" comes from ${source.url}, a source you added. Extensions run with your user rights; install only from sources you trust.`,
                ok: 'Install',
            }).open();
            if (!ok) { return; }
            agreed.add(source.url);
        }
        await this.marketplace.service.chooseSource(this.id, sourceId);
        try {
            await super.install(options);
        } catch (e) {
            if (e !== 'busy') { void this.messages.error(`Could not install ${this.displayName}. ${(e as Error)?.message ?? e}`); }
        } finally {
            await this.marketplace.service.chooseSource(this.id, undefined);
            await this.marketplace.reloadRecords();
        }
    }

    override async uninstall(): Promise<void> {
        try {
            await super.uninstall();
        } catch (e) {
            if (e !== 'busy') { void this.messages.error(`Could not uninstall ${this.displayName}. ${(e as Error)?.message ?? e}`); }
        }
    }

    override async disable(): Promise<void> {
        if (CORE_EXTENSIONS.has(this.id)) {
            const ok = await new ConfirmDialog({
                title: `Disable ${this.displayName}?`,
                msg: 'Pebble Workbench relies on this bundled extension, for example for Source Control, C code or the project files. Those features stop working until you enable it again.',
                ok: 'Disable',
            }).open();
            if (!ok) { return; }
        }
        await super.disable();
    }

    override async getRegistryLink(path = ''): Promise<URI> {
        return this.marketplace.registryLink(this.sourceId, this.id, path);
    }

    override render(host: TreeWidget): React.ReactNode {
        return <PebbleExtensionComponent extension={this} host={host} hoverService={this.hoverService} />;
    }
}

/** Theia's row, with the source in place of the "Extension" badge. */
class PebbleExtensionComponent extends VSXExtensionComponent {
    override render(): React.ReactNode {
        const extension = this.props.extension as PebbleExtension;
        const { iconUrl, publisher, displayName, description, version, downloadCount, averageRating, tooltip, verified, disabled, disabledByTrust, installed, builtin, id } = extension;
        const trust: ExtensionCardTrust = verified === true ? 'verified' : verified === false ? 'unverified' : 'unknown';
        const label = extension.marketplace.label(id, installed, builtin);
        const update = extension.marketplace.check?.updates.find(u => u.id === id);
        const focused = (this.props.host.model.getFocusedNode() as TreeElementNode)?.element === extension;
        return <ExtensionCard
            title={displayName ?? ''}
            version={VSXExtension.formatVersion(installed ? extension.installedVersion : version)}
            description={description ?? ''}
            iconUrl={iconUrl}
            icon={<i className={codicon('extensions')} />}
            typeBadge={label ? <span className='pebble-extension-source' title={label.title}>{label.text}</span> : undefined}
            titleLabels={<>
                {disabled && installed && <span className='disabled'>&nbsp;(disabled)</span>}
                {disabledByTrust && <span className='disabled' title='Disabled in Restricted Mode'>&nbsp;(Restricted Mode)</span>}
                {update && <span className='pebble-extension-update' title={`Version ${update.available} is available`}>&nbsp;→ v{update.available}</span>}
            </>}
            stat={<>
                {!!downloadCount && <span className='download-count'><i className={codicon('cloud-download')} />{compact.format(downloadCount)}</span>}
                {!!averageRating && <span className='average-rating'><i className={codicon('star-full')} />{averageRating.toFixed(1)}</span>}
            </>}
            publisher={publisher}
            publisherTitle={verified === true ? 'The registry marks this publisher as verified.' : verified === false ? 'The registry does not mark this publisher as verified.' : 'The registry says nothing about this publisher.'}
            trust={trust}
            actions={<div tabIndex={focused ? 0 : -1} className='pebble-extension-actions'>{this.renderAction(this.props.host)}</div>}
            extraClassName={disabledByTrust ? 'theia-vsx-extension-disabled-by-trust' : undefined}
            hover={{ content: tooltip, hoverService: this.props.hoverService }}
            onContextMenu={event => this.manage(event)}
        />;
    }
}

interface DetailProps { extension: PebbleExtension; }
interface DetailState { raw?: VSXExtensionRaw; offers: Array<{ sourceId: string; version?: string; problem?: string }>; changelog?: string; changelogOpen: boolean; loaded: boolean; }

/** The facts below the header of the details editor: source, state, requirements, dependencies and changelog. */
class PebbleExtensionDetails extends React.Component<DetailProps & { registry: VSXRegistryService; commands: CommandService }, DetailState> {
    override state: DetailState = { offers: [], changelogOpen: false, loaded: false };
    protected toDispose?: { dispose(): void };
    protected mounted = false;

    override componentDidMount(): void {
        this.mounted = true;
        this.toDispose = this.props.extension.marketplace.onDidChange(() => this.forceUpdate());
        void this.load();
    }
    override componentWillUnmount(): void { this.mounted = false; this.toDispose?.dispose(); }

    protected async load(): Promise<void> {
        const { extension, registry } = this.props;
        const market = extension.marketplace;
        if (extension.builtin) { this.setState({ loaded: true }); return; }
        const ask = async (sourceId: string | undefined) => registry.findLatestCompatibleExtension({ extensionId: extension.id, includeAllVersions: true, targetPlatform: 'win32-x64', pebbleSource: sourceId } as never);
        let raw: VSXExtensionRaw | undefined;
        try { raw = await ask(extension.sourceId); } catch { /* shown as "not available" */ }
        const offered = market.listed.get(extension.id);
        const offers: DetailState['offers'] = [];
        if (offered?.also.length) {
            for (const sourceId of [offered.source, ...offered.also]) {
                try { offers.push({ sourceId, version: (await ask(sourceId))?.version }); } catch (e) { offers.push({ sourceId, problem: (e as Error).message }); }
            }
        }
        if (this.mounted) { this.setState({ raw, offers, loaded: true }); }
    }

    protected async showChangelog(url: string): Promise<void> {
        this.setState({ changelogOpen: !this.state.changelogOpen });
        if (this.state.changelog !== undefined) { return; }
        let text: string | undefined;
        try { text = await this.props.registry.fetchReadme(url); } catch { /* shown as "could not be loaded" */ }
        const html = text ? DOMPurify.sanitize(markdownit({ html: true }).render(text)) : 'The changelog could not be loaded.';
        if (this.mounted) { this.setState({ changelog: html }); }
    }

    protected link(event: React.MouseEvent, url: string): void {
        event.preventDefault();
        if (/^https?:/i.test(url)) { void this.props.extension.doOpen(new URI(url)); }
    }

    override render(): React.ReactNode {
        const { extension, commands } = this.props;
        const { raw, offers, loaded, changelog, changelogOpen } = this.state;
        const market = extension.marketplace;
        const model = extension.plugin?.metadata.model;
        const { id, installed, builtin, deployed, uninstalled, disabled } = extension;
        const record = installed ? market.records[id] : undefined;
        const label = market.label(id, installed, builtin);
        const source = market.source(extension.sourceId);
        const changelogUrl = (raw?.files as { changelog?: string } | undefined)?.changelog;
        const update = market.check?.updates.find(u => u.id === id);
        const engine = raw?.engines?.vscode ?? (model?.engine as { version?: string } | undefined)?.version;
        const dependencies = raw?.dependencies?.map(d => `${d.namespace}.${d.extension}`) ?? [];
        const bundled = raw?.bundledExtensions?.map(d => `${d.namespace}.${d.extension}`) ?? [];
        const status = !installed ? 'Not installed' : uninstalled ? 'Uninstalled; reload to remove it from this window'
            : disabled ? 'Installed, disabled' : model && deployed ? 'Installed and loaded in this window' : 'Installed; reload the window to load it';
        const row = (name: string, value: React.ReactNode) => <><dt>{name}</dt><dd>{value}</dd></>;
        const search = (term: string) => { extension.search.query = term; void commands.executeCommand('pebble.extensions.show'); };
        const ids = (list: string[]) => list.map(d => <a key={d} href='#' onClick={e => { e.preventDefault(); search(d); }}>{d}</a>);
        return <div className='pebble-extension-details'>
            <dl>
                {row('State', status)}
                {label && row('Source', <span title={label.title}>{label.text}{source && !builtin ? ` — ${source.url}` : ''}</span>)}
                {installed && row('Installed version', `${extension.installedVersion}${record ? ` (${new Date(record.installedAt).toLocaleDateString()})` : ''}`)}
                {raw && !builtin && row('Available version', `${raw.version}${raw.preRelease ? ' (pre-release)' : ''}`)}
                {engine && row('Requires VS Code API', engine)}
                {dependencies.length > 0 && row('Depends on', <span className='pebble-extension-ids'>{ids(dependencies)}</span>)}
                {bundled.length > 0 && row('Extension pack', <span className='pebble-extension-ids'>{ids(bundled)}</span>)}
                {raw?.homepage && row('Homepage', <a href={raw.homepage} onClick={e => this.link(e, raw.homepage!)}>{raw.homepage}</a>)}
                {record?.sha256 && row('Package SHA-256', <code title={record.sha256}>{record.sha256.slice(0, 16)}…</code>)}
            </dl>
            {builtin && <p>Built into Pebble Workbench. It cannot be uninstalled and is updated only with the application.</p>}
            {loaded && !builtin && !raw && <p>No details from a registry: {source ? `${source.name} does not offer this extension for this version of the IDE, or cannot be reached.` : 'no enabled source offers it.'}</p>}
            {offers.length > 1 && <p className='pebble-extension-offers'>Offered by several sources; equal names do not mean equal packages. Install from:
                <select className='theia-select' value={extension.sourceId ?? ''} onChange={e => { market.picked.set(id, e.target.value); market.fire(); void this.load(); }}>
                    {offers.map(o => <option key={o.sourceId} value={o.sourceId}>{market.source(o.sourceId)?.name ?? o.sourceId} {o.version ? `(${o.version})` : '(not available)'}</option>)}
                </select></p>}
            <div className='pebble-extension-buttons'>
                {update && <button className='theia-button' disabled={market.updating.has(id)} onClick={() => market.update(update)}>Update to {update.available}</button>}
                {!builtin && raw && <button className='theia-button secondary' onClick={() => commands.executeCommand('vsxExtensions.installAnotherVersion', extension)}>{installed ? 'Install Another Version...' : 'Install a Specific Version...'}</button>}
                {installed && !uninstalled && <button className='theia-button secondary' onClick={() => disabled ? extension.enable() : extension.disable()}>{disabled ? 'Enable' : 'Disable'}</button>}
                {changelogUrl && <button className='theia-button secondary' aria-expanded={changelogOpen} onClick={() => this.showChangelog(changelogUrl)}>{changelogOpen ? 'Hide Changelog' : 'Changelog'}</button>}
            </div>
            {changelogOpen && <div className='pebble-extension-changelog' onClick={e => { const a = (e.target as HTMLElement).closest('a'); if (a) { this.link(e, a.getAttribute('href') ?? ''); } }}
                dangerouslySetInnerHTML={{ __html: changelog ?? 'Loading…' }} />}
        </div>;
    }
}

class PebbleEditorComponent extends VSXExtensionEditorComponent {
    override render(): React.ReactNode {
        const { registry, commands } = this.props as VSXExtensionEditorComponent['props'] & { registry: VSXRegistryService; commands: CommandService };
        const [header, ...body] = React.Children.toArray((super.render() as React.ReactElement<React.PropsWithChildren>).props.children);
        return <>
            {header}
            <PebbleExtensionDetails key={this.props.extension.id} extension={this.props.extension as PebbleExtension} registry={registry} commands={commands} />
            {body}
        </>;
    }
}

@injectable()
export class PebbleExtensionEditor extends VSXExtensionEditor {
    @inject(VSXRegistryService) protected readonly registry!: VSXRegistryService;
    @inject(CommandService) protected readonly commands!: CommandService;

    @postConstruct()
    protected override init(): void {
        super.init();
        this.title.iconClass = codicon('extensions');
    }

    /** The whole editor scrolls, not only the README below the header and details. */
    protected override resolveScrollContainer = (): void => this.deferredScrollContainer.resolve(this.node);

    protected override render(): React.ReactNode {
        const props = { extension: this.extension, registry: this.registry, commands: this.commands };
        return <PebbleEditorComponent ref={this.resolveScrollContainer} {...props} />;
    }
}

/** Below Theia's search field: source and filter, what the registries report, and the available updates. */
@injectable()
export class PebbleMarketplaceBar extends ReactWidget {
    static ID = 'pebble-marketplace-bar';
    @inject(PebbleMarketplace) protected readonly market!: PebbleMarketplace;
    @inject(PebbleExtensionsModel) protected readonly model!: PebbleExtensionsModel;
    @inject(VSXExtensionsSearchModel) protected readonly search!: PebbleSearchModel;
    @inject(CommandService) protected readonly commands!: CommandService;

    @postConstruct()
    protected init(): void {
        this.id = PebbleMarketplaceBar.ID;
        this.addClass('pebble-marketplace-bar');
        this.toDispose.push(this.market.onDidChange(() => this.update()));
        this.toDispose.push(this.search.onDidChangeQuery(() => this.update()));
        this.update();
    }

    protected override onAfterShow(message: Message): void {
        super.onAfterShow(message);
        void this.market.autoCheck();
        this.update();
    }

    /** The value of the "Show" list for the current query. */
    protected get view(): string {
        const { browse, category, installed } = this.search.filters();
        const mode = this.search.query.split(/\s+/).find(t => t === '@installed' || t === '@builtin');
        return installed ? `@${installed}` : category ? `@category:${category}` : browse ? `@${browse}` : mode ?? '';
    }

    protected showView(value: string): void {
        const text = value.startsWith('@category:') || value === '@popular' || value === '@recent' || !value ? this.search.parseQuery().freeText : '';
        this.search.query = [value, text].filter(Boolean).join(' ');
        // The search field shows the query; Theia updates it from this event.
        this.search.again();
    }

    protected render(): React.ReactNode {
        const market = this.market;
        const searching = this.search.getModeForQuery() === 2 /* Search */;
        const updates = market.check?.updates ?? [];
        const manage = <button className='theia-button secondary' onClick={() => this.commands.executeCommand(MANAGE_SOURCES)}>Manage Sources...</button>;
        return <div>
            <div className='pebble-marketplace-filters'>
                <select className='theia-select' aria-label='Extension source' title='Search this source' value={market.selected} onChange={e => market.select(e.target.value)}>
                    <option value=''>All sources</option>
                    {market.enabled.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
                <select className='theia-select' aria-label='Show' title='What to show' value={this.view} onChange={e => this.showView(e.target.value)}>
                    <option value=''>Search</option>
                    <optgroup label='Marketplace'>
                        <option value='@popular'>Popular</option>
                        <option value='@recent'>Recently updated</option>
                        {CATEGORIES.map(([token, name]) => <option key={token} value={`@category:${token}`}>{name}</option>)}
                    </optgroup>
                    <optgroup label='On this computer'>
                        <option value='@installed'>Installed</option>
                        <option value='@enabled'>Enabled</option>
                        <option value='@disabled'>Disabled</option>
                        <option value='@updates'>Updates available</option>
                        <option value='@builtin'>Built-in</option>
                    </optgroup>
                </select>
            </div>
            {market.sources?.error && <div className='pebble-marketplace-note error' role='alert'><span>{market.sources.error}</span>{manage}</div>}
            {market.sources && !market.sources.error && !market.enabled.length && <div className='pebble-marketplace-note'><span>No extension source is enabled. Installed extensions keep working.</span>{manage}</div>}
            {searching && market.searching && <div className='pebble-marketplace-note' role='status'><span><i className={`${codicon('loading')} codicon-modifier-spin`} /> Searching…</span></div>}
            {searching && market.searchError && <div className='pebble-marketplace-note error' role='alert'><span>{market.searchError}</span>
                <button className='theia-button secondary' onClick={() => market.retry()}>Retry</button></div>}
            {searching && market.failures.map(f => <div key={f.sourceId} className='pebble-marketplace-note warning' role='alert'><span>{f.sourceName}: {f.message}</span>
                <button className='theia-button secondary' onClick={() => market.retry()}>Retry</button></div>)}
            {searching && !market.searching && !market.searchError && !market.resultCount && <div className='pebble-marketplace-note'><span>No compatible extensions found.</span></div>}
            {searching && market.more && !market.searching && <div className='pebble-marketplace-note'><span>{market.resultCount} shown</span>
                <button className='theia-button secondary' onClick={() => market.loadMore()}>Show More</button></div>}
            {!this.search.query && market.enabled.length > 0 && <div className='pebble-marketplace-note'>
                <button className='theia-button secondary' onClick={() => this.showView('@popular')}>Browse Popular Extensions</button></div>}
            {market.checking && <div className='pebble-marketplace-note' role='status'><span><i className={`${codicon('loading')} codicon-modifier-spin`} /> Checking for updates…</span></div>}
            {updates.length > 0 && <div className='pebble-marketplace-updates'>
                <div className='pebble-marketplace-note'><strong>Available updates ({updates.length})</strong>
                    <button className='theia-button secondary' disabled={market.updating.size > 0} onClick={() => market.updateAll()}>Update All</button></div>
                {updates.map(u => <div key={u.id} className='pebble-marketplace-note'>
                    <span title={`${u.id} from ${u.sourceName}`}>{u.displayName} <small>{u.current} → {u.available}{semver.major(u.available) > semver.major(u.current) ? ' (major)' : ''}</small></span>
                    <button className='theia-button secondary' disabled={market.updating.has(u.id)} onClick={() => market.update(u)}>{market.updating.has(u.id) ? 'Updating…' : 'Update'}</button>
                </div>)}
            </div>}
        </div>;
    }
}
