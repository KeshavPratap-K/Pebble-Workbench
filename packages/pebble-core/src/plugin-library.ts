import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readZip } from './artifact.js';

/**
 * Third-party plugins the user loaded. The only format is the one of the official guide
 * (developer.repebble.com/guides/plugins): a .pbw whose package.json had a `pebble.plugin` block, which
 * `pebble build` writes into the bundle's appinfo.json. Workbench takes plugin-only bundles (no watch
 * binary), the kind `pebble plugins remove` can take out again.
 *
 * Nothing here runs a plugin. Workbench keeps a copy of the file the user reviewed (checked by SHA-256
 * before every install) in its own data folder, outside projects and the runtime:
 * %USERPROFILE%\.pebble-workbench\plugins (PEBBLE_WORKBENCH_DATA_DIR overrides the base).
 */
export interface PluginPackage {
    uuid: string;
    name: string;
    version?: string;
    author?: string;
    description?: string;
    /** "<category>/<item>". */
    sources: string[];
    actions: string[];
    /** Declared permissions, each as one line. */
    permissions: string[];
    /** OAuth connectors: signing in goes through the Pebble app store with the `pebble login` account. */
    oauth: string[];
    /** Whether it has its own settings page. */
    settingsPage: boolean;
    sha256: string;
    size: number;
}

export interface LoadedPlugin extends PluginPackage {
    /** The file the user chose. */
    path: string;
    addedAt: number;
    /** SHA-256 of earlier versions loaded under this id; emulators may still hold a copy of one. */
    previousSha256?: string[];
}

export const MAX_PLUGIN_BYTES = 8 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** pypkjs's built-in plugins; a bundle with one of these ids would replace that built-in. */
const BUILTIN_UUIDS = /^00000000-0000-0000-0001-/;

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const libraryDir = () => path.win32.join(process.env.PEBBLE_WORKBENCH_DATA_DIR || path.win32.join(os.homedir(), '.pebble-workbench'), 'plugins');
const indexFile = () => path.win32.join(libraryDir(), 'plugins.json');
export const pluginPackagePath = (uuid: string) => {
    if (!UUID.test(uuid)) { throw new Error('Not a plugin id.'); }
    return path.win32.join(libraryDir(), `${uuid}.pbw`);
};

/** The plugin's own text, for display: one line, no control characters, bounded. */
const clean = (v: unknown, max = 120): string | undefined => {
    const text = typeof v === 'string' ? v.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim() : '';
    return text ? text.length > max ? `${text.slice(0, max)}…` : text : undefined;
};
const items = (v: unknown): Record<string, unknown>[] => Array.isArray(v) ? v.slice(0, 50).filter(i => i && typeof i === 'object') as Record<string, unknown>[] : [];

/** Reads and checks a plugin bundle without running anything in it. Throws with the reason it cannot be loaded. */
export function inspectPluginPbw(data: Buffer): PluginPackage {
    if (data.length > MAX_PLUGIN_BYTES) { throw new Error(`The file is larger than ${MAX_PLUGIN_BYTES / 1024 / 1024} MB.`); }
    let appinfo: Record<string, unknown>, names: string[];
    try {
        const zip = readZip(data, name => name === 'appinfo.json', MAX_PLUGIN_BYTES);
        names = zip.names;
        appinfo = JSON.parse(zip.files.get('appinfo.json')!.toString('utf8'));
    } catch (e) {
        throw new Error(`This is not an intact .pbw bundle (${(e as Error).message}).`);
    }
    const plugin = appinfo.plugin as Record<string, unknown> | undefined;
    if (!plugin || typeof plugin !== 'object') { throw new Error('This .pbw has no plugin block, so it is not a plugin.'); }
    if (!(Number(appinfo.manifestVersion) >= 2)) { throw new Error('The plugin was built without manifestVersion 2, which the Pebble app and the emulator require. Build it with SDK 4.44 or later.'); }
    if (names.some(n => /(^|\/)manifest\.json$/.test(n))) { throw new Error('This .pbw also holds a watch app. Workbench loads plugin-only bundles; run that app from its own project instead.'); }
    const script = typeof plugin.script === 'string' ? plugin.script : 'plugin.js';
    if (!names.includes(script)) { throw new Error(`The plugin script "${clean(script)}" is missing from the bundle.`); }
    const uuid = String(appinfo.uuid ?? '').toLowerCase();
    if (!UUID.test(uuid)) { throw new Error('The plugin has no valid uuid.'); }
    if (BUILTIN_UUIDS.test(uuid)) { throw new Error('The plugin uses the uuid of a built-in plugin and would replace it.'); }
    const permissions = (Array.isArray(appinfo.usesPermissions) ? appinfo.usesPermissions : []).slice(0, 40).map(p => {
        if (!p || typeof p !== 'object') { return clean(p) ?? '?'; }
        const { name, parameters, reason } = p as { name?: unknown; parameters?: { domains?: unknown; packages?: unknown }; reason?: unknown };
        const detail = [parameters?.domains, parameters?.packages].flatMap(v => Array.isArray(v) ? v.slice(0, 20).map(d => clean(d)) : []).join(', ');
        return `${clean(name) ?? '?'}${detail ? ` (${detail})` : ''}${clean(reason) ? `: ${clean(reason)}` : ''}`;
    });
    return {
        uuid,
        name: clean(appinfo.longName, 64) ?? clean(appinfo.shortName, 64) ?? uuid,
        version: clean(appinfo.versionLabel, 32), author: clean(appinfo.companyName, 64), description: clean(plugin.description, 300),
        sources: items(plugin.sources).flatMap(s => (Array.isArray(s.items) ? s.items.slice(0, 20) : []).map(i => `${clean(s.category, 40)}/${clean(i, 40)}`)),
        actions: items(plugin.actions).flatMap(a => clean(a.name, 40) ?? []),
        permissions,
        oauth: plugin.oauth && typeof plugin.oauth === 'object' ? Object.keys(plugin.oauth).slice(0, 10).flatMap(k => clean(k, 40) ?? []) : [],
        settingsPage: !!appinfo.configPage,
        sha256: sha256(data), size: data.length,
    };
}

function readBounded(file: string): Buffer {
    if (!/\.pbw$/i.test(file)) { throw new Error('Choose a .pbw file.'); }
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_PLUGIN_BYTES) { throw new Error(`Choose a .pbw file of at most ${MAX_PLUGIN_BYTES / 1024 / 1024} MB.`); }
    return fs.readFileSync(file);
}

export const inspectPluginFile = (file: string): PluginPackage => inspectPluginPbw(readBounded(file));

export function loadedPlugins(): LoadedPlugin[] {
    let text: string;
    try { text = fs.readFileSync(indexFile(), 'utf8'); } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') { return []; }
        throw e;
    }
    const data = JSON.parse(text) as { plugins?: LoadedPlugin[] };
    if (!Array.isArray(data.plugins)) { throw new Error(`The list of loaded plugins is damaged: ${indexFile()}`); }
    return data.plugins.filter(p => p && UUID.test(p.uuid));
}

function save(plugins: LoadedPlugin[]): void {
    fs.mkdirSync(libraryDir(), { recursive: true });
    const tmp = indexFile() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ plugins }, undefined, 2) + '\n', 'utf8');
    fs.renameSync(tmp, indexFile());
}

/** Keeps a copy of `file`, which must still be the bundle with the SHA-256 the user was shown. */
export function addPlugin(file: string, reviewedSha256: string): LoadedPlugin {
    const data = readBounded(file), info = inspectPluginPbw(data);
    if (info.sha256 !== reviewedSha256) { throw new Error('The file changed after it was shown. Load it again.'); }
    const all = loadedPlugins(), old = all.find(p => p.uuid === info.uuid), others = all.filter(p => p !== old);
    const previous = [...new Set([...old?.previousSha256 ?? [], ...old ? [old.sha256] : []])].filter(s => s !== info.sha256);
    const added: LoadedPlugin = { ...info, path: file, addedAt: Date.now(), ...previous.length ? { previousSha256: previous } : {} };
    fs.mkdirSync(libraryDir(), { recursive: true });
    fs.writeFileSync(pluginPackagePath(info.uuid), data);
    save([...others, added].sort((a, b) => a.name.localeCompare(b.name)));
    return added;
}

/** The kept copy's path, if it is still what the user loaded. */
export function verifiedPlugin(uuid: string): { plugin: LoadedPlugin; file: string } {
    const plugin = loadedPlugins().find(p => p.uuid === uuid);
    if (!plugin) { throw new Error('That plugin is not loaded.'); }
    const file = pluginPackagePath(uuid);
    if (sha256(fs.readFileSync(file)) !== plugin.sha256) { throw new Error('Workbench’s copy of the plugin was changed, so it is not installed. Remove it and load the file again.'); }
    return { plugin, file };
}

export function forgetPlugin(uuid: string): void {
    fs.rmSync(pluginPackagePath(uuid), { force: true });
    save(loadedPlugins().filter(p => p.uuid !== uuid));
}
