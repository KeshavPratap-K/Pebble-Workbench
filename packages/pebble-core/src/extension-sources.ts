import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Extension registries ("sources") of the IDE, and how a request is routed to them. The registry protocol
 * itself is Theia's own client (one per source); this only says which source is asked.
 *
 * Rules:
 * - Order of sources: the default source first, then the others as listed. Disabled sources are never asked.
 * - A search asks every enabled source (or the one chosen) at once. A source that fails is reported and the
 *   others still answer. The same identifier from several sources is listed once, from the first source in order.
 * - A request for one extension goes to one source only: the one it is pinned to (the user chose it, or the
 *   extension was installed from it), else the one it was last listed from, else the first in order that has it.
 *   It never moves to another source because that one has a newer version, or because the first one fails.
 */

import { ExtensionSource, ExtensionSourcesConfig, OPEN_VSX_SOURCE, defaultSources, normalizeSourceUrl, sourceErrors, sourceUrlWarning } from './extension-source-rules.js';
export * from './extension-source-rules.js';

/** Checks a whole configuration and returns a clean copy: the default is an enabled source while there is one. Throws. */
export function checkSources(value: unknown): ExtensionSourcesConfig {
    const config = value as Partial<ExtensionSourcesConfig> | undefined;
    if (!config || config.version !== 1 || !Array.isArray(config.sources)) { throw new Error('Not an extension source list of version 1.'); }
    const sources: ExtensionSource[] = [];
    for (const raw of config.sources) {
        const source: ExtensionSource = { id: String(raw?.id ?? ''), name: String(raw?.name ?? '').trim(), protocol: raw?.protocol, url: String(raw?.url ?? ''), enabled: raw?.enabled === true };
        const errors = sourceErrors(source, sources);
        if (errors.length) { throw new Error(`Source "${source.name || source.id}": ${errors.join(' ')}`); }
        sources.push({ ...source, url: normalizeSourceUrl(source.url) });
    }
    const named = sources.find(s => s.id === config.defaultSourceId);
    const chosen = named?.enabled ? named : sources.find(s => s.enabled) ?? named ?? sources[0];
    return { version: 1, defaultSourceId: chosen?.id ?? '', sources };
}

/** The enabled sources in the order they are asked. */
export function resolutionOrder(config: ExtensionSourcesConfig): ExtensionSource[] {
    const enabled = config.sources.filter(s => s.enabled);
    return [...enabled.filter(s => s.id === config.defaultSourceId), ...enabled.filter(s => s.id !== config.defaultSourceId)];
}

/**
 * No file means the default (Open VSX). A file that cannot be used means no source at all, with the reason:
 * a source the user removed or disabled must not come back because of a typing error.
 */
export function loadSources(file: string): { config: ExtensionSourcesConfig; error?: string } {
    let text: string;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') { return { config: defaultSources() }; }
        return { config: { version: 1, defaultSourceId: '', sources: [] }, error: `${file} cannot be read: ${(e as Error).message}` };
    }
    try {
        return { config: checkSources(JSON.parse(text.replace(/^\uFEFF/, ''))) };
    } catch (e) {
        return { config: { version: 1, defaultSourceId: '', sources: [] }, error: `${file} is not valid: ${(e as Error).message}` };
    }
}

export function writeJsonFile(file: string, value: unknown): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(value, undefined, 2) + '\n');
    fs.renameSync(temp, file);
}

export function saveSources(file: string, config: ExtensionSourcesConfig): ExtensionSourcesConfig {
    const checked = checkSources(config);
    writeJsonFile(file, checked);
    return checked;
}

// ---- provenance: extra facts about installed extensions. What is installed is Theia's business only. ----

export interface Provenance {
    method: 'registry' | 'vsix' | 'url';
    version: string;
    installedAt: string;
    sourceId?: string;
    sourceName?: string;
    sourceUrl?: string;
    sha256?: string;
}

export function loadProvenance(file: string): Record<string, Provenance> {
    try {
        const value = JSON.parse(fs.readFileSync(file, 'utf8'));
        const extensions = value?.version === 1 ? value.extensions : undefined;
        return extensions && typeof extensions === 'object' && !Array.isArray(extensions) ? extensions : {};
    } catch {
        return {};
    }
}

export const saveProvenance = (file: string, extensions: Record<string, Provenance>) => writeJsonFile(file, { version: 1, extensions });

// ---- routing ----

export interface SourceFailure { sourceId: string; sourceName: string; kind: FailureKind; message: string; }

interface Entry { namespace: string; name: string; }
export interface RegistryClient {
    search(options?: any): Promise<{ extensions: any[]; offset: number; totalSize?: number; error?: string }>;
    query(options?: any): Promise<{ extensions: any[]; offset: number; totalSize: number; error?: string }>;
}

export const extensionKey = (e: Entry) => `${e.namespace}.${e.name}`.toLowerCase();

export interface RouterOptions {
    config: () => ExtensionSourcesConfig;
    client: (source: ExtensionSource) => RegistryClient;
    /** The source an extension is bound to, if any. A source that is gone or disabled is then not replaced. */
    pin?: (extensionId: string) => string | undefined;
    timeoutMs?: number;
    /** A source that just failed is not probed again this soon. */
    retryAfterMs?: number;
    now?: () => number;
}

/** Open VSX answers, with the source added to every extension. */
export class SourceRouter {
    protected readonly origins = new Map<string, string>();
    protected readonly down = new Map<string, { until: number; error: Error }>();

    constructor(protected readonly options: RouterOptions) { }

    /** Forgets what was learned, after the sources changed or on Refresh. */
    reset(): void { this.origins.clear(); this.down.clear(); }

    /** The source the last answer for this extension came from. */
    originOf(extensionId: string): string | undefined { return this.origins.get(extensionId.toLowerCase()); }

    async search(options: any = {}): Promise<any> {
        const { pebbleSource, ...rest } = options;
        const order = resolutionOrder(this.options.config());
        const asked = pebbleSource ? order.filter(s => s.id === pebbleSource) : order;
        if (!asked.length) { throw new Error(pebbleSource ? 'This extension source is disabled or was removed.' : 'No extension source is enabled. Enable one under Manage Extension Sources.'); }
        const answers = await Promise.allSettled(asked.map(source => this.ask(source, async client => {
            const answer = await client.search(rest);
            if (!Array.isArray(answer?.extensions)) { throw new Error(answer?.error ?? 'Unexpected response of the registry.'); }
            return answer;
        })));
        const failures: SourceFailure[] = [];
        const found = new Map<string, any>();
        const lists: any[][] = [];
        let more = false;
        answers.forEach((answer, i) => {
            const source = asked[i];
            if (answer.status === 'rejected') { failures.push(failureOf(source, answer.reason)); return; }
            const list: any[] = [];
            for (const extension of answer.value.extensions) {
                const key = extensionKey(extension);
                const first = found.get(key);
                if (first) { first.pebbleAlso.push(source.id); continue; }
                const entry = { ...extension, pebbleSource: source.id, pebbleAlso: [] as string[] };
                found.set(key, entry);
                this.origins.set(key, source.id);
                list.push(entry);
            }
            more ||= (answer.value.totalSize ?? 0) > (rest.offset ?? 0) + answer.value.extensions.length;
            lists.push(list);
        });
        if (!lists.length) { throw new Error(failures.map(f => `${f.sourceName}: ${f.message}`).join(' ')); }
        const merged: any[] = [];
        for (let i = 0; lists.some(l => i < l.length); i++) { for (const list of lists) { if (i < list.length) { merged.push(list[i]); } } }
        return { offset: rest.offset ?? 0, totalSize: merged.length, extensions: merged, pebbleFailures: failures, pebbleMore: more };
    }

    async query(options: any = {}): Promise<any> {
        const { pebbleSource, ...rest } = options;
        const id: string | undefined = (rest.extensionId ?? (rest.namespaceName && rest.extensionName ? `${rest.namespaceName}.${rest.extensionName}` : undefined))?.toLowerCase();
        const source = await this.sourceFor(id, pebbleSource);
        if (!source) { return { offset: 0, totalSize: 0, extensions: [] }; }
        const answer = await this.ask(source, client => client.query(rest));
        if (!Array.isArray(answer?.extensions)) { throw new Error(`${source.name}: ${answer?.error ?? 'unexpected response of the registry.'}`); }
        if (id && answer.extensions.length) { this.origins.set(id, source.id); }
        // Theia reads publishedBy.loginName, and treats the Open VSX publishing account "open-vsx" as verified;
        // from any other registry that name means nothing.
        const official = source.url === OPEN_VSX_SOURCE.url;
        return {
            ...answer,
            extensions: answer.extensions.map((e: any) => ({ ...e, pebbleSource: source.id, publishedBy: { ...e.publishedBy, loginName: official ? e.publishedBy?.loginName ?? '' : '' } })),
        };
    }

    /** The one source a request about `id` goes to; undefined when there is none. */
    async sourceFor(id: string | undefined, chosen?: string): Promise<ExtensionSource | undefined> {
        const order = resolutionOrder(this.options.config());
        const bound = chosen ?? (id ? this.options.pin?.(id) : undefined);
        if (bound) { return order.find(s => s.id === bound); }
        if (!id) { return order[0]; }
        const known = order.find(s => s.id === this.origins.get(id));
        if (known) { return known; }
        if (order.length < 2) { return order[0]; }
        for (const source of order) {
            // Without version or platform, so that "which source has it" does not depend on what is asked for.
            const answer = await this.ask(source, client => client.query({ extensionId: id, size: 1 }));
            if (answer?.extensions?.length) { this.origins.set(id, source.id); return source; }
        }
        return undefined;
    }

    protected async ask<T>(source: ExtensionSource, request: (client: RegistryClient) => Promise<T>): Promise<T> {
        const now = this.options.now ?? Date.now;
        const down = this.down.get(source.id + source.url);
        if (down && now() < down.until) { throw down.error; }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const answer = await Promise.race([
                request(this.options.client(source)),
                new Promise<never>((_, fail) => { timer = setTimeout(() => fail(Object.assign(new Error('no answer in time'), { name: 'TimeoutError' })), this.options.timeoutMs ?? 20000); }),
            ]);
            this.down.delete(source.id + source.url);
            return answer;
        } catch (e) {
            const failure = classifyError(e);
            const error = new Error(`${source.name}: ${failure.message}`, { cause: e });
            this.down.set(source.id + source.url, { until: now() + (this.options.retryAfterMs ?? 5000), error });
            throw error;
        } finally {
            clearTimeout(timer);
        }
    }
}

// ---- errors and the connection test ----

export type FailureKind = 'unsupported' | 'auth' | 'network' | 'url' | 'tls' | 'timeout' | 'rate' | 'response';

export function classifyError(error: unknown): { kind: FailureKind; message: string } {
    const codes: string[] = [], texts: string[] = [];
    for (let e: any = error, i = 0; e && i < 5; e = e.cause, i++) { codes.push(String(e.code ?? ''), String(e.name ?? '')); texts.push(String(e.message ?? e)); }
    const all = [...codes, ...texts].join(' ');
    if (/TimeoutError|AbortError|ETIMEDOUT|TIMEOUT|no answer in time/i.test(all)) { return { kind: 'timeout', message: 'Timeout: the registry did not answer in time.' }; }
    if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS|ERR_SSL|EPROTO|certificate|\bSSL\b/i.test(all)) { return { kind: 'tls', message: 'TLS failure: the secure connection or certificate was rejected.' }; }
    if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|UND_ERR_SOCKET|fetch failed|socket hang up/i.test(all)) { return { kind: 'network', message: 'Network unavailable: the registry cannot be reached.' }; }
    if (/Invalid URL|ERR_INVALID_URL/i.test(all)) { return { kind: 'url', message: 'Invalid URL.' }; }
    if (/\b40[13]\b/.test(all)) { return { kind: 'auth', message: 'Authentication required (private registries with sign-in are not supported).' }; }
    if (/\b429\b|rate limit|Failed to fetch data from OVSX/i.test(all)) { return { kind: 'rate', message: 'The registry refused the request: too many requests. Try again later.' }; }
    if (/JSON|Unexpected token|Unexpected response/i.test(all)) { return { kind: 'response', message: 'Unexpected response: it is not what a registry sends.' }; }
    return { kind: 'response', message: texts[0] || 'Unknown error.' };
}

const failureOf = (source: ExtensionSource, error: unknown): SourceFailure => ({ sourceId: source.id, sourceName: source.name, ...classifyError((error as Error)?.cause ?? error) });

export interface SourceTestResult { ok: boolean; kind: FailureKind | 'ok'; message: string; warning?: string; }

/** Two small requests of the Open VSX API, the ones the Extensions view needs: search and query. */
export async function testSource(url: string, get: (url: string) => Promise<{ status: number; body: string }>): Promise<SourceTestResult> {
    let base: string;
    try { base = normalizeSourceUrl(url); } catch (e) { return { ok: false, kind: 'url', message: `Invalid URL. ${(e as Error).message}` }; }
    const warning = sourceUrlWarning(base);
    const fail = (kind: FailureKind, message: string): SourceTestResult => ({ ok: false, kind, message, warning });
    for (const endpoint of ['/api/-/search?size=1', '/api/v2/-/query?size=1']) {
        let answer: { status: number; body: string };
        try { answer = await get(base + endpoint); } catch (e) { const f = classifyError(e); return fail(f.kind, f.message); }
        if (answer.status === 401 || answer.status === 403) { return fail('auth', `Authentication required (HTTP ${answer.status}). Registries with sign-in are not supported.`); }
        if (answer.status === 404) { return fail('unsupported', 'Unsupported registry API: this address does not answer as an Open VSX registry (HTTP 404).'); }
        if (answer.status === 429) { return fail('rate', 'The registry refused the request: too many requests. Try again later.'); }
        if (answer.status !== 200) { return fail('response', `Unexpected response: HTTP ${answer.status}.`); }
        let json: any;
        try { json = JSON.parse(answer.body); } catch { return fail('unsupported', 'Unsupported registry API: the answer is not JSON.'); }
        if (!Array.isArray(json?.extensions) || typeof json.offset !== 'number') { return fail('unsupported', 'Unsupported registry API: the answer is not an Open VSX result.'); }
    }
    return { ok: true, kind: 'ok', message: 'Connected: the registry answers search and query requests.', warning };
}
