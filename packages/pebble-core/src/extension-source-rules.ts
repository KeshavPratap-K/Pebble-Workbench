/**
 * The extension source list as data and the rules for one entry. No Node APIs: the window uses it too.
 */
import { trimEndOf } from './trim-end.js';

export interface ExtensionSource {
    id: string;
    name: string;
    /** Only Open VSX compatible registries are implemented. */
    protocol: 'open-vsx';
    url: string;
    enabled: boolean;
}

export interface ExtensionSourcesConfig {
    version: 1;
    defaultSourceId: string;
    /** In priority order. */
    sources: ExtensionSource[];
}

export const SOURCE_PROTOCOLS: ReadonlyArray<{ id: ExtensionSource['protocol']; label: string }> = [{ id: 'open-vsx', label: 'Open VSX compatible' }];

export const OPEN_VSX_SOURCE: ExtensionSource = { id: 'open-vsx', name: 'Open VSX', protocol: 'open-vsx', url: 'https://open-vsx.org', enabled: true };

export const defaultSources = (): ExtensionSourcesConfig => ({ version: 1, defaultSourceId: OPEN_VSX_SOURCE.id, sources: [{ ...OPEN_VSX_SOURCE }] });

/** The base URL as it is stored and compared: no trailing slash. Throws with a message for the user. */
export function normalizeSourceUrl(value: string): string {
    let url: URL;
    try { url = new URL(value.trim()); } catch { throw new Error('Enter a complete URL, for example https://registry.example.com.'); }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') { throw new Error('The URL must start with https:// (or http:// for a local registry).'); }
    if (url.username || url.password) { throw new Error('Do not put credentials into the URL.'); }
    if (url.search || url.hash) { throw new Error('Use the base URL of the registry, without ? or #.'); }
    return url.origin + trimEndOf(url.pathname, '/');
}

export const isLoopbackHost = (host: string) => /^(localhost|127(\.\d+){3}|\[::1\])$/i.test(host);

/** What to tell the user about a valid URL, if anything. */
export function sourceUrlWarning(value: string): string | undefined {
    const url = new URL(value);
    return url.protocol === 'http:' && !isLoopbackHost(url.hostname) ? 'This source uses plain HTTP: others on the network can read and change what it sends. Use HTTPS if you can.' : undefined;
}

/** Why `source` cannot be saved next to `others`; empty when it can. */
export function sourceErrors(source: ExtensionSource, others: ExtensionSource[]): string[] {
    const errors: string[] = [];
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(source.id)) { errors.push('The source identifier is invalid.'); }
    if (others.some(o => o.id === source.id)) { errors.push(`The identifier ${source.id} is already used.`); }
    if (!source.name.trim()) { errors.push('Enter a name.'); }
    if (others.some(o => o.name.trim().toLowerCase() === source.name.trim().toLowerCase())) { errors.push('Another source already has this name.'); }
    if (!SOURCE_PROTOCOLS.some(p => p.id === source.protocol)) { errors.push(`The protocol "${source.protocol}" is not supported.`); }
    try {
        const url = normalizeSourceUrl(source.url);
        if (others.some(o => o.url.toLowerCase() === url.toLowerCase())) { errors.push('Another source already uses this URL.'); }
    } catch (e) {
        errors.push((e as Error).message);
    }
    return errors;
}

export function newSourceId(name: string, others: ExtensionSource[]): string {
    const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'source';
    let id = base;
    for (let n = 2; others.some(o => o.id === id); n++) { id = `${base}-${n}`; }
    return id;
}

/** The list with one source moved up (-1) or down (1); unchanged at the ends and for an unknown source. */
export function moveSource(config: ExtensionSourcesConfig, id: string, by: 1 | -1): ExtensionSourcesConfig {
    const from = config.sources.findIndex(s => s.id === id), to = from + by;
    if (from < 0 || to < 0 || to >= config.sources.length) { return config; }
    const sources = [...config.sources];
    [sources[from], sources[to]] = [sources[to], sources[from]];
    return { ...config, sources };
}
