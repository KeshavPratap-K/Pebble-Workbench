import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { Emitter } from '@theia/core/lib/common/event';
import { MessageService } from '@theia/core/lib/common/message-service';
import { PreferenceService } from '@theia/core/lib/common/preferences';
import { WindowService } from '@theia/core/lib/browser/window/window-service';
import URI from '@theia/core/lib/common/uri';
import { PluginServer } from '@theia/plugin-ext/lib/common/plugin-protocol';
import { VSCodeExtensionUri } from '@theia/plugin-ext-vscode/lib/common/plugin-vscode-uri';
import {
    AUTO_CHECK_UPDATES, AUTO_UPDATE, ExtensionSource, ExtensionUpdate, PebbleExtensionsService, Provenance, SourceFailure, SourcesState, UpdateCheck
} from '../common/pebble-extensions-protocol.js';

export const OFFICIAL_ORIGIN = 'https://open-vsx.org';
export const PAGE_SIZE = 20;

/** What the Extensions view knows besides Theia's own model: sources, where results came from, and updates. */
@injectable()
export class PebbleMarketplace {
    @inject(PebbleExtensionsService) readonly service!: PebbleExtensionsService;
    @inject(PluginServer) protected readonly plugins!: PluginServer;
    @inject(PreferenceService) protected readonly preferences!: PreferenceService;
    @inject(MessageService) protected readonly messages!: MessageService;
    @inject(WindowService) protected readonly windows!: WindowService;

    protected readonly changed = new Emitter<void>();
    readonly onDidChange = this.changed.event;
    protected readonly searchAgain = new Emitter<void>();
    /** The source selection, the page size or the sources changed. */
    readonly onDidChangeSearch = this.searchAgain.event;

    sources: SourcesState | undefined;
    records: Record<string, Provenance> = {};
    /** '' means all enabled sources. */
    selected = '';
    size = PAGE_SIZE;
    searching = false;
    resultCount = 0;
    more = false;
    searchError: string | undefined;
    failures: SourceFailure[] = [];
    check: UpdateCheck | undefined;
    checking = false;
    updating = new Set<string>();
    /** Extension → the source a search listed it from, and the others that have it too. */
    readonly listed = new Map<string, { source: string; also: string[] }>();
    /** The user picked a source for an extension in its details. */
    readonly picked = new Map<string, string>();
    protected checkedOnce = false;
    protected ready!: Promise<void>;

    @postConstruct()
    protected init(): void { this.ready = this.reload().catch(e => console.warn(`Extension sources not loaded: ${(e as Error).message}`)); }

    fire(): void { this.changed.fire(); }

    async reload(): Promise<void> {
        [this.sources, this.records] = await Promise.all([this.service.getSources(), this.service.provenance()]);
        this.fire();
    }

    async reloadRecords(): Promise<void> {
        this.records = await this.service.provenance();
        this.fire();
    }

    get enabled(): ExtensionSource[] { return this.sources?.config.sources.filter(s => s.enabled) ?? []; }
    source(id: string | undefined): ExtensionSource | undefined { return this.sources?.config.sources.find(s => s.id === id); }

    sourcesChanged(state: SourcesState): void {
        this.sources = state;
        if (!this.enabled.some(s => s.id === this.selected)) { this.selected = ''; }
        this.listed.clear();
        this.picked.clear();
        this.failures = [];
        this.check = undefined;
        this.fire();
        this.searchAgain.fire();
    }

    select(sourceId: string): void {
        this.selected = sourceId;
        this.size = PAGE_SIZE;
        this.picked.clear();
        this.fire();
        this.searchAgain.fire();
    }

    loadMore(): void { this.size += PAGE_SIZE; this.searchAgain.fire(); }

    async retry(): Promise<void> {
        await this.service.refreshSources();
        this.searchAgain.fire();
    }

    /** The source an installation of `id` would use: picked, installed from, listed from, or selected. */
    sourceOf(id: string, installed: boolean): string | undefined {
        return this.picked.get(id) ?? (installed ? this.records[id]?.sourceId : undefined) ?? this.listed.get(id)?.source ?? (this.selected || undefined);
    }

    /** Short text for where an extension is from. */
    label(id: string, installed: boolean, builtin: boolean): { text: string; title: string } | undefined {
        if (builtin) { return { text: 'Built-in', title: 'Part of Pebble Workbench; updated with the application.' }; }
        const record = installed ? this.records[id] : undefined;
        if (record && record.method !== 'registry') {
            return { text: record.method === 'vsix' ? 'VSIX' : 'URL', title: record.method === 'vsix' ? 'Installed from a VSIX file.' : `Installed from ${record.sourceUrl}` };
        }
        const sourceId = this.sourceOf(id, installed);
        const source = this.source(sourceId);
        const also = this.listed.get(id)?.also.map(a => this.source(a)?.name ?? a) ?? [];
        if (source) { return { text: source.name + (also.length ? ` +${also.length}` : ''), title: `Source: ${source.name} (${source.url})${also.length ? `. Also offered by ${also.join(', ')}; the packages can differ.` : ''}` }; }
        return record?.sourceName ? { text: `${record.sourceName} (removed)`, title: `Installed from ${record.sourceUrl}. This source is no longer configured.` } : undefined;
    }

    /** Once per window, when the Extensions view is first shown. */
    async autoCheck(): Promise<void> {
        if (this.checkedOnce) { return; }
        this.checkedOnce = true;
        await this.ready;
        await this.preferences.ready;
        if (this.userSetting(AUTO_CHECK_UPDATES, true)) { await this.checkUpdates(false); }
    }

    /** The user's own value only: Theia would also hand out one from a project's settings file. */
    protected userSetting(name: string, fallback: boolean): boolean { return this.preferences.inspect<boolean>(name)?.globalValue ?? fallback; }

    async checkUpdates(report: boolean): Promise<void> {
        if (this.checking) { return; }
        this.checking = true;
        this.fire();
        try {
            this.check = await this.service.checkUpdates();
            const { updates, problems, checked, skipped } = this.check;
            if (problems.length) { void this.messages.warn(`Updates could not be checked for ${problems.length} extension(s). ${problems[0]}`); }
            else if (report && !updates.length) { void this.messages.info(`No updates found (${checked} checked${skipped.length ? `, ${skipped.length} without an update source` : ''}).`); }
            else if (report) { void this.messages.info(`${updates.length} extension update(s) available.`); }
            if (updates.length && this.userSetting(AUTO_UPDATE, false)) { await this.updateAll(); }
        } catch (e) {
            if (report) { void this.messages.error(`Could not check for updates. ${(e as Error).message}`); }
        } finally {
            this.checking = false;
            this.fire();
        }
    }

    async updateAll(): Promise<void> {
        const done: string[] = [];
        for (const update of [...this.check?.updates ?? []]) {
            if (await this.doUpdate(update)) { done.push(update.displayName); }
        }
        if (done.length) { await this.offerReload(`Updated ${done.join(', ')}.`); }
    }

    async update(update: ExtensionUpdate): Promise<void> {
        if (await this.doUpdate(update)) { await this.offerReload(`Updated ${update.displayName} to ${update.available}.`); }
    }

    protected async doUpdate(update: ExtensionUpdate): Promise<boolean> {
        if (this.updating.has(update.id)) { return false; }
        this.updating.add(update.id);
        this.fire();
        try {
            await this.installVersion(update.id, update.available, update.sourceId, `Updating ${update.displayName} to ${update.available}...`);
            if (this.check) { this.check = { ...this.check, updates: this.check.updates.filter(u => u.id !== update.id) }; }
            return true;
        } catch (e) {
            void this.messages.error(`Could not update ${update.displayName}; version ${update.current} stays installed. ${(e as Error).message}`);
            return false;
        } finally {
            this.updating.delete(update.id);
            this.fire();
        }
    }

    /** Installs one version from one source with Theia's deployment; the old version goes only after the new one is there. */
    async installVersion(id: string, version: string, sourceId: string | undefined, progressText: string): Promise<void> {
        await this.service.chooseSource(id, sourceId);
        const progress = await this.messages.showProgress({ text: progressText });
        try {
            await this.plugins.install(VSCodeExtensionUri.fromId(id).toString(), undefined, { version, ignoreOtherVersions: true });
        } finally {
            progress.cancel();
            await this.service.chooseSource(id, undefined);
            await this.reloadRecords();
        }
    }

    async offerReload(message: string): Promise<void> {
        const reload = 'Reload Window';
        if (await this.messages.info(`${message} Reload the window to use it.`, reload) === reload) { this.windows.reload(); }
    }

    registryLink(sourceId: string | undefined, id: string, rest: string): URI {
        const base = (this.source(sourceId) ?? this.enabled[0])?.url ?? OFFICIAL_ORIGIN;
        return new URI(`${base}/extension/${id.replace('.', '/')}${rest ? `/${rest}` : ''}`);
    }
}
