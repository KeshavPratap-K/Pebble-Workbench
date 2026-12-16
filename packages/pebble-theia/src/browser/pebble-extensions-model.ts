import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { CancellationToken } from '@theia/core/lib/common/cancellation';
import { TreeElement } from '@theia/core/lib/browser/source-tree';
import { VSXAllVersions, VSXSearchEntry, VSXTargetPlatform } from '@theia/ovsx-client';
import { VSXExtensionsModel } from '@theia/vsx-registry/lib/browser/vsx-extensions-model';
import { ParsedQuery, VSXExtensionsSearchModel, VSXSearchMode } from '@theia/vsx-registry/lib/browser/vsx-extensions-search-model';
import { VSXExtensionsContributionAdapter } from '@theia/vsx-registry/lib/browser/vsx-extensions-contribution-adapter';
import { SearchContext, SearchResult } from '@theia/vsx-registry/lib/browser/extensions-source-contribution';
import { VSXExtension } from '@theia/vsx-registry/lib/browser/vsx-extension';
import { SourceFailure } from '../common/pebble-extensions-protocol.js';
import { OFFICIAL_ORIGIN, PAGE_SIZE, PebbleMarketplace } from './pebble-marketplace.js';

/** Categories of the Open VSX registry that matter here; the value is what the registry calls them. */
export const CATEGORIES: ReadonlyArray<[token: string, name: string]> = [
    ['programming-languages', 'Programming Languages'], ['formatters', 'Formatters'], ['linters', 'Linters'], ['themes', 'Themes'],
    ['snippets', 'Snippets'], ['scm-providers', 'SCM Providers'], ['debuggers', 'Debuggers'], ['testing', 'Testing'],
    ['visualization', 'Visualization'], ['extension-packs', 'Extension Packs'], ['ai', 'AI'], ['other', 'Other'],
];

export interface PebbleFilters {
    /** Search the registry without text: popular, recently updated or one category. */
    browse?: 'popular' | 'recent';
    category?: string;
    installed?: 'enabled' | 'disabled' | 'updates';
}

/** Adds the filters @popular, @recent, @category:…, @enabled, @disabled and @updates to Theia's query syntax. */
@injectable()
export class PebbleSearchModel extends VSXExtensionsSearchModel {
    filters(): PebbleFilters { return this.split().filters; }

    override parseQuery(): ParsedQuery {
        const parsed = super.parseQuery();
        const { filters, text } = this.split(parsed.freeText);
        let mode = parsed.mode;
        if (mode === VSXSearchMode.Search || mode === VSXSearchMode.None) {
            mode = filters.installed ? VSXSearchMode.Installed : filters.browse || filters.category || text ? VSXSearchMode.Search : VSXSearchMode.None;
        }
        return { mode, typeTokens: parsed.typeTokens, freeText: text };
    }

    protected split(query = this.query): { filters: PebbleFilters; text: string } {
        const filters: PebbleFilters = {}, text: string[] = [];
        for (const token of query.split(/\s+/).filter(Boolean)) {
            const category = /^@category:"?([a-z-]+)"?$/i.exec(token)?.[1].toLowerCase();
            if (token === '@popular') { filters.browse = 'popular'; }
            else if (token === '@recent') { filters.browse = 'recent'; }
            else if (token === '@enabled' || token === '@disabled' || token === '@updates') { filters.installed = token.slice(1) as PebbleFilters['installed']; }
            else if (category && CATEGORIES.some(c => c[0] === category)) { filters.category = category; }
            else { text.push(token); }
        }
        return { filters, text: text.join(' ') };
    }

    /** Runs the same query again. */
    again(): void { this.onDidChangeQueryEmitter.fire(this.query); }
}

@injectable()
export class PebbleExtensionsModel extends VSXExtensionsModel {
    @inject(PebbleMarketplace) readonly marketplace!: PebbleMarketplace;
    protected lastQuery = '';

    @postConstruct()
    protected override init(): void {
        super.init();
        this.marketplace.onDidChangeSearch(() => this.pebbleSearchAgain());
        this.marketplace.onDidChange(() => this.onDidChangeEmitter.fire());
    }

    pebbleSearchAgain(): void { void this.updateSearchResult(); }

    /**
     * Theia 1.77 asks its request service for the README of an installed extension, which refuses the address of
     * this window's own plugin server; the window can fetch it itself. It is sanitized like every README.
     */
    override async resolve(id: string): Promise<VSXExtension> {
        const extension = await super.resolve(id);
        const local = extension.localReadmeUrl;
        if (extension.readme === undefined && local) {
            try {
                const answer = await fetch(local);
                if (answer.ok) {
                    const readme = this.compileReadme(await answer.text());
                    await this.doChange(async () => extension.update({ readme }));
                }
            } catch (e) {
                console.warn(`No README for ${id}`, e);
            }
        }
        return extension;
    }

    /**
     * Replaces Theia's search: adds the source, category and page size, reports sources that did not answer,
     * and never lets an older answer replace a newer one.
     */
    protected override doUpdateSearchResult(param: { query?: string; includeAllVersions?: boolean }, token: CancellationToken): Promise<void> {
        const search = this.search as PebbleSearchModel;
        const { browse, category } = search.filters();
        const market = this.marketplace;
        const text = param.query?.trim() ?? '';
        const wanted = !!(text || browse || category) && search.getModeForQuery() === VSXSearchMode.Search;
        if (this.lastQuery !== search.query) { this.lastQuery = search.query; market.size = PAGE_SIZE; }
        market.searching = wanted;
        market.searchError = undefined;
        market.failures = [];
        market.more = false;
        this._searchError = undefined;
        market.fire();
        return this.doChange(async () => {
            const found = new Set<string>();
            if (!wanted) { this._searchResult = found; market.resultCount = 0; return; }
            try {
                const options = {
                    ...param, query: text || undefined, size: market.size, pebbleSource: market.selected || undefined,
                    category: CATEGORIES.find(c => c[0] === category)?.[1],
                    ...(browse || !text ? { sortBy: browse === 'recent' ? 'timestamp' as const : 'downloadCount' as const, sortOrder: 'desc' as const } : {}),
                };
                const [result, exact] = await Promise.all([this.vsxRegistryService.search(options), this.exact(text, market.selected)]);
                const filter = await this.vsxApiFilter();
                if (token.isCancellationRequested) { return; }
                const extra = result as unknown as { pebbleFailures?: SourceFailure[]; pebbleMore?: boolean };
                for (const data of [...exact ? [exact as unknown as VSXSearchEntry] : [], ...result.extensions]) {
                    const id = `${data.namespace}.${data.name}`.toLowerCase();
                    const versions = filter.getLatestCompatibleVersion(data) ?? (data === exact as unknown ? data as unknown as VSXAllVersions : undefined);
                    if (!versions || found.has(id)) { continue; }
                    const origin = data as unknown as { pebbleSource?: string; pebbleAlso?: string[] };
                    if (origin.pebbleSource) { market.listed.set(id, { source: origin.pebbleSource, also: origin.pebbleAlso ?? [] }); }
                    if (this.showSearchEntry(data, id, versions, origin.pebbleSource)) { found.add(id); }
                }
                market.failures = extra.pebbleFailures ?? [];
                market.more = !!extra.pebbleMore;
            } catch (error) {
                if (token.isCancellationRequested) { return; }
                market.searchError = this._searchError = (error as Error)?.message || String(error);
            }
            this._searchResult = found;
            market.resultCount = found.size;
            market.searching = false;
            market.fire();
        }, token) as Promise<void>;
    }

    /** `publisher.name` finds that extension even when the registry's text search does not list it first. */
    protected async exact(text: string, source: string): Promise<(VSXSearchEntry & { pebbleSource?: string }) | undefined> {
        if (!/^[a-z0-9_-]+\.[a-z0-9_.-]+$/i.test(text)) { return undefined; }
        try {
            const targetPlatform = await this.applicationServer.getApplicationPlatform() as VSXTargetPlatform;
            const found = await this.vsxRegistryService.findLatestCompatibleExtension({ extensionId: text, includeAllVersions: true, targetPlatform, pebbleSource: source || undefined } as never);
            return found && !found.error ? found as unknown as VSXSearchEntry : undefined;
        } catch {
            return undefined;
        }
    }

    protected showSearchEntry(data: VSXSearchEntry, id: string, versions: VSXAllVersions, sourceId: string | undefined): boolean {
        const onlyVerified = !!this.preferences.get('extensions.onlyShowVerifiedExtensions');
        const official = this.marketplace.source(sourceId)?.url === OFFICIAL_ORIGIN;
        // Open VSX says it in the search result; otherwise one more request asks, as Theia does.
        const said = (data as unknown as { verified?: boolean }).verified;
        const add = (verified: boolean | undefined) => {
            if (onlyVerified && !verified) { return false; }
            this.addExtensions(data, id, versions, verified);
            return true;
        };
        if (typeof said === 'boolean') { return add(said); }
        if (!official) { return add(undefined); }
        void this.fetchVerifiedStatus(id, versions).then(verified => this.doChange(async () => {
            if (add(verified)) { this._searchResult.add(id); }
        }));
        return onlyVerified ? false : add(undefined);
    }
}

@injectable()
export class PebbleExtensionsAdapter extends VSXExtensionsContributionAdapter {
    @inject(VSXExtensionsSearchModel) protected readonly query!: PebbleSearchModel;
    @inject(PebbleMarketplace) protected readonly marketplace!: PebbleMarketplace;

    override *resolveInstalled(): IterableIterator<VSXExtension> {
        const filter = this.query.filters().installed;
        // "Enabled", "Disabled" and "Updates" look at all user extensions.
        for (const extension of super.resolveInstalled() as Iterable<VSXExtension>) {
            if (filter === 'enabled' && extension.disabled || filter === 'disabled' && !extension.disabled) { continue; }
            if (filter === 'updates' && !this.marketplace.check?.updates.some(u => u.id === extension.id)) { continue; }
            yield extension;
        }
    }

    /** The registry has already matched and ordered them; Theia's second, fuzzy filter would drop or reorder some. */
    override *resolveSearchResults(query?: string, _context?: SearchContext): IterableIterator<SearchResult> {
        for (const id of this.model.searchResult) {
            const extension = this.model.getExtension(id);
            if (extension && !extension.builtin) { yield { element: extension as unknown as TreeElement, searchableText: query ?? '' }; }
        }
    }
}
