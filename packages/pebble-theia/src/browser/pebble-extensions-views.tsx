import * as React from '@theia/core/shared/react';
import * as DOMPurify from '@theia/core/shared/dompurify';
import markdownit = require('@theia/core/shared/markdown-it');
import * as semver from 'semver';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { ContextMenuRenderer } from '@theia/core/lib/browser';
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
import { EXTENSION_CATEGORIES, LOCAL_VIEWS, REGISTRY_VIEWS, categoryView, extensionUpdatesText, extensionViewName, extensionViewQuery } from '@pebble-workbench/core/lib/extension-views';
import { CORE_EXTENSIONS, ExtensionUpdate } from '../common/pebble-extensions-protocol.js';
import { confirmAction } from './pebble-dialog.js';
import { OFFICIAL_ORIGIN, PebbleMarketplace } from './pebble-marketplace.js';
import { openMenu } from './pebble-menu.js';
import { PebbleExtensionsModel, PebbleSearchModel } from './pebble-extensions-model.js';

export const MANAGE_SOURCES = 'pebble.extensions.manageSources';
export const CHECK_UPDATES = 'pebble.extensions.checkUpdates';
const compact = new Intl.NumberFormat('en-US', { notation: 'compact' });
const isMajor = (u: ExtensionUpdate) => semver.major(u.available) > semver.major(u.current);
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
            const ok = await confirmAction({
                title: 'Install extension', question: `Install from ${source.name}?`, ok: 'Install',
                text: `"${this.displayName}" comes from ${source.url}, a source you added. Extensions run with your user rights; install only from sources you trust.`,
            });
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
            const ok = await confirmAction({
                title: 'Disable extension', question: `Disable ${this.displayName}?`, ok: 'Disable',
                text: 'Pebble Workbench relies on this bundled extension, for example for Source Control, C code or the project files. Those features stop working until you enable it again.',
            });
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
interface DetailState { raw?: VSXExtensionRaw; offers: Array<{ sourceId: string; version?: string; problem?: string }>; changelog?: string; loaded: boolean; }

/** Below the header of the details editor: an update, the state and source, what can be done, then the rarer facts and the changelog folded. */
class PebbleExtensionDetails extends React.Component<DetailProps & { registry: VSXRegistryService; commands: CommandService }, DetailState> {
    override state: DetailState = { offers: [], loaded: false };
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
        const { raw, offers, loaded, changelog } = this.state;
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
        const more = <>
            {engine && row('Requires VS Code API', engine)}
            {raw?.homepage && row('Homepage', <a href={raw.homepage} onClick={e => this.link(e, raw.homepage!)}>{raw.homepage}</a>)}
            {record?.sha256 && row('Package SHA-256', <code>{record.sha256}</code>)}
        </>;
        return <div className='pebble-extension-details'>
            {update && <div className='pebble-card filled'>
                <span className={codicon('arrow-circle-up')} aria-hidden='true' />
                <span className='pebble-list-text'>Version {update.available} is available{isMajor(update) && ' (major)'}<span className='pebble-muted'> · from {update.sourceName}</span></span>
                <button className='theia-button main' disabled={market.updating.has(id)} onClick={() => market.update(update)}>{market.updating.has(id) ? 'Updating…' : `Update to ${update.available}`}</button>
            </div>}
            <dl className='pebble-facts'>
                {row('State', status)}
                {label && row('Source', <span title={label.title}>{label.text}{source && !builtin ? ` — ${source.url}` : ''}</span>)}
                {installed && row('Installed version', `${extension.installedVersion}${record ? ` (${new Date(record.installedAt).toLocaleDateString()})` : ''}`)}
                {raw && !builtin && row('Available version', `${raw.version}${raw.preRelease ? ' (pre-release)' : ''}`)}
                {dependencies.length > 0 && row('Depends on', <span className='pebble-extension-ids'>{ids(dependencies)}</span>)}
                {bundled.length > 0 && row('Extension pack', <span className='pebble-extension-ids'>{ids(bundled)}</span>)}
            </dl>
            {builtin && <p>Built into Pebble Workbench. It cannot be uninstalled and is updated only with the application.</p>}
            {loaded && !builtin && !raw && <p>No details from a registry: {source ? `${source.name} does not offer this extension for this version of the IDE, or cannot be reached.` : 'no enabled source offers it.'}</p>}
            {offers.length > 1 && <label className='pebble-extension-offers'><span>Offered by several sources; equal names do not mean equal packages. Install from:</span>
                <select className='theia-select' value={extension.sourceId ?? ''} onChange={e => { market.picked.set(id, e.target.value); market.fire(); void this.load(); }}>
                    {offers.map(o => <option key={o.sourceId} value={o.sourceId}>{market.source(o.sourceId)?.name ?? o.sourceId} {o.version ? `(${o.version})` : '(not available)'}</option>)}
                </select></label>}
            {!installed && !builtin && <p className='pebble-muted'>Extensions run with your user rights. Install only what you trust.</p>}
            <div className='pebble-extension-buttons'>
                {!builtin && raw && <button className='theia-button secondary' onClick={() => commands.executeCommand('vsxExtensions.installAnotherVersion', extension)}>{installed ? 'Install another version…' : 'Install a specific version…'}</button>}
                {installed && !uninstalled && <button className='theia-button secondary' onClick={() => disabled ? extension.enable() : extension.disable()}>{disabled ? 'Enable' : 'Disable'}</button>}
            </div>
            {(engine || raw?.homepage || record?.sha256) && <details className='pebble-disclosure' data-fold='more'><summary>More details</summary><dl className='pebble-facts'>{more}</dl></details>}
            {changelogUrl && <details className='pebble-disclosure' data-fold='changelog' onToggle={e => { if (e.currentTarget.open) { void this.showChangelog(changelogUrl); } }}><summary>Changelog</summary>
                <div className='pebble-extension-changelog' onClick={e => { const a = (e.target as HTMLElement).closest('a'); if (a) { this.link(e, a.getAttribute('href') ?? ''); } }}
                    dangerouslySetInnerHTML={{ __html: changelog ?? 'Loading…' }} /></details>}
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

/**
 * Around Theia's search field: the filter button beside it, and below it the active filter, what the registries report
 * and one line about updates.
 */
@injectable()
export class PebbleMarketplaceBar extends ReactWidget {
    static ID = 'pebble-marketplace-bar';
    @inject(PebbleMarketplace) protected readonly market!: PebbleMarketplace;
    @inject(PebbleExtensionsModel) protected readonly model!: PebbleExtensionsModel;
    @inject(VSXExtensionsSearchModel) protected readonly search!: PebbleSearchModel;
    @inject(CommandService) protected readonly commands!: CommandService;
    @inject(ContextMenuRenderer) protected readonly menus!: ContextMenuRenderer;
    /** Shown after Theia's search field, which is a widget of its own. */
    readonly filterButton = document.createElement('button');
    protected updatesOpen = false;

    @postConstruct()
    protected init(): void {
        this.id = PebbleMarketplaceBar.ID;
        this.addClass('pebble-marketplace-bar');
        this.filterButton.setAttribute('aria-haspopup', 'menu');
        this.filterButton.addEventListener('click', () => this.openFilter());
        this.toDispose.push(this.market.onDidChange(() => this.update()));
        this.toDispose.push(this.search.onDidChangeQuery(() => this.update()));
        this.update();
    }

    protected override onAfterShow(message: Message): void {
        super.onAfterShow(message);
        void this.market.autoCheck();
        this.update();
    }

    /** The view of the current query, as a token of the filter menu. */
    protected get view(): string {
        const { browse, category, installed } = this.search.filters();
        const mode = this.search.query.split(/\s+/).find(t => t === '@installed' || t === '@builtin');
        return installed ? `@${installed}` : category ? categoryView(category) : browse ? `@${browse}` : mode ?? '';
    }

    protected showView(view: string): void {
        this.search.query = extensionViewQuery(view, this.search.parseQuery().freeText);
        // The search field shows the query; Theia updates it from this event.
        this.search.again();
    }

    protected openFilter(): void {
        const { market, view } = this;
        const show = ([token, name]: readonly [string, string]) => ({ label: name, toggled: view === token, run: () => this.showView(token) });
        const category = view.startsWith('@category:') ? extensionViewName(view) : undefined;
        openMenu(this.menus, this.filterButton, [
            [{
                label: `Source: ${market.source(market.selected)?.name ?? 'All sources'}`,
                items: [{ id: '', name: 'All sources' }, ...market.enabled].map(s => ({ label: s.name, toggled: market.selected === s.id, run: () => market.select(s.id) })),
            }],
            [
                ...REGISTRY_VIEWS.map(show),
                { label: category ? `Category: ${category}` : 'Category', items: EXTENSION_CATEGORIES.map(([token, name]) => show([categoryView(token), name])) },
            ],
            LOCAL_VIEWS.map(show),
            [
                { label: 'Clear Filter', enabled: !!view || !!market.selected, run: () => this.clear(true, true) },
                { label: 'Manage Extension Sources...', run: () => this.commands.executeCommand(MANAGE_SOURCES) },
            ],
        ]);
    }

    protected clear(view: boolean, source: boolean): void {
        if (view && this.view) { this.showView(''); }
        if (source && this.market.selected) { this.market.select(''); }
        // The label that was pressed goes away.
        this.filterButton.focus();
    }

    /** The active view and source by name. */
    protected get active(): { name?: string; source?: string } {
        return { name: extensionViewName(this.view), source: this.market.selected ? this.market.source(this.market.selected)?.name : undefined };
    }

    protected override onUpdateRequest(message: Message): void {
        super.onUpdateRequest(message);
        const { name, source } = this.active;
        const active = [name, source && `from ${source}`].filter(Boolean).join(', ');
        const button = this.filterButton;
        button.className = `pebble-icon-button pebble-filter-button ${codicon(active ? 'filter-filled' : 'filter')}`;
        button.dataset.active = String(!!active);
        button.title = active ? `Filter: ${active}` : 'Filter by source and category';
        button.setAttribute('aria-label', button.title);
    }

    protected renderActive(): React.ReactNode {
        const { name, source } = this.active;
        const chip = (text: string, run: () => void) => <button className='pebble-filter-chip' title={`Clear the filter ${text}`} aria-label={`${text}, clear this filter`} onClick={run}>
            <span className='pebble-ellipsis'>{text}</span><i className={codicon('close')} aria-hidden='true' /></button>;
        return (name || source) && <div className='pebble-filter-chips' role='group' aria-label='Active filters'>
            {name && chip(name, () => this.clear(true, false))}
            {source && chip(`Source: ${source}`, () => this.clear(false, true))}
        </div>;
    }

    protected note(text: React.ReactNode, kind = '', action?: React.ReactNode): React.ReactNode {
        return <div className={`pebble-marketplace-note ${kind}`} role={kind ? 'alert' : undefined}>
            {kind && <i className={codicon(kind)} aria-hidden='true' />}<span>{text}</span>{action}</div>;
    }

    protected busy(text: string): React.ReactNode {
        return <div className='pebble-marketplace-note' role='status'><i className={`${codicon('loading')} codicon-modifier-spin`} aria-hidden='true' /><span>{text}</span></div>;
    }

    protected renderUpdates(): React.ReactNode {
        const { market, updatesOpen } = this;
        const updates = market.check?.updates ?? [];
        if (!updates.length) { return undefined; }
        return <div className='pebble-marketplace-updates'>
            <div className='pebble-card filled'>
                <button className='pebble-updates-toggle' aria-expanded={updatesOpen} title={updatesOpen ? 'Hide the updates' : 'Show the updates'} onClick={() => { this.updatesOpen = !updatesOpen; this.update(); }}>
                    <i className={codicon(updatesOpen ? 'chevron-down' : 'chevron-right')} aria-hidden='true' /><span>{extensionUpdatesText(updates.length, market.updating.size > 0)}</span></button>
                <button className='pebble-link-button' disabled={market.updating.size > 0} onClick={() => market.updateAll()}>Update all</button>
            </div>
            {updatesOpen && <ul className='pebble-list'>{updates.map(u => <li key={u.id} className='pebble-list-row'>
                <span className='pebble-list-text' title={`${u.id} from ${u.sourceName}`}>{u.displayName}<span className='pebble-muted pebble-small'>{u.current} → {u.available}{isMajor(u) && ' (major)'}</span></span>
                <button className='theia-button secondary' aria-label={`Update ${u.displayName}`} disabled={market.updating.has(u.id)} onClick={() => market.update(u)}>{market.updating.has(u.id) ? 'Updating…' : 'Update'}</button>
            </li>)}</ul>}
        </div>;
    }

    protected render(): React.ReactNode {
        const market = this.market;
        const searching = this.search.getModeForQuery() === 2 /* Search */;
        const manage = <button className='theia-button secondary' onClick={() => this.commands.executeCommand(MANAGE_SOURCES)}>Manage sources…</button>;
        const retry = <button className='theia-button secondary' onClick={() => market.retry()}>Retry</button>;
        return <div>
            {this.renderActive()}
            {market.sources?.error && this.note(market.sources.error, 'error', manage)}
            {market.sources && !market.sources.error && !market.enabled.length && this.note('No extension source is enabled. Installed extensions keep working.', '', manage)}
            {searching && market.searching && this.busy('Searching…')}
            {searching && market.searchError && this.note(market.searchError, 'error', retry)}
            {searching && market.failures.map(f => <React.Fragment key={f.sourceId}>{this.note(`${f.sourceName}: ${f.message}`, 'warning', retry)}</React.Fragment>)}
            {searching && !market.searching && !market.searchError && !market.resultCount && this.note('No compatible extensions found.')}
            {searching && market.more && !market.searching && this.note(`${market.resultCount} shown`, '', <button className='pebble-link-button' onClick={() => market.loadMore()}>Show more</button>)}
            {market.checking && this.busy('Checking for updates…')}
            {this.renderUpdates()}
            {!this.search.query && market.enabled.length > 0 && <div className='pebble-marketplace-note'>
                <button className='theia-button secondary' onClick={() => this.showView('@popular')}>Browse popular extensions</button></div>}
        </div>;
    }
}
