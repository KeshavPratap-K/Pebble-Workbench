import { randomUUID, createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as semver from 'semver';
import { inject, injectable, postConstruct, interfaces } from '@theia/core/shared/inversify';
import URI from '@theia/core/lib/common/uri';
import { CancellationToken } from '@theia/core/lib/common/cancellation';
import { EnvVariablesServer } from '@theia/core/lib/common/env-variables';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { ConnectionHandler, RpcConnectionHandler } from '@theia/core/lib/common/messaging';
import { RequestContext, RequestService } from '@theia/core/shared/@theia/request';
import { OVSXApiFilterProvider, OVSXHttpClient, VSXTargetPlatform } from '@theia/ovsx-client';
import { OVSXClientProvider } from '@theia/vsx-registry/lib/common';
import { VSXExtensionResolver } from '@theia/vsx-registry/lib/node/vsx-extension-resolver';
import { VSXRegistryServiceImpl } from '@theia/vsx-registry/lib/node/vsx-registry-service-impl';
import { VSCodeExtensionUri } from '@theia/plugin-ext-vscode/lib/common/plugin-vscode-uri';
import { PluginVsCodeCliContribution } from '@theia/plugin-ext-vscode/lib/node/plugin-vscode-cli-contribution';
import {
    DeployedPlugin, DuplicateExtensionError, PluginDeployerHandler, PluginDeployerResolverContext, PluginDeployOptions, PluginIdentifiers, PluginServer, PluginType
} from '@theia/plugin-ext/lib/common/plugin-protocol';
import { PluginServerImpl } from '@theia/plugin-ext/lib/main/node/plugin-server-impl';
import { PluginUninstallationManager } from '@theia/plugin-ext/lib/main/node/plugin-uninstallation-manager';
import {
    ExtensionSource, Provenance, SourceRouter, checkDownloadUrl, defaultSources, downloadVsix, inspectVsix, loadProvenance, loadSources,
    publicUrl, saveProvenance, saveSources, sourceUrlWarning, testSource, vsixProblems
} from '@pebble-workbench/core';
import {
    ExtensionSourcesConfig, ExtensionUpdate, InstallResult, PEBBLE_EXTENSIONS_PATH, PebbleExtensionsService, SourcesState, UpdateCheck, VsixReport
} from '../common/pebble-extensions-protocol.js';

/**
 * The backend side of the extension marketplace. Theia's own pieces do the work (registry client, resolver,
 * deployer, uninstaller); they are given the user's sources and a few guards through their DI bindings.
 *
 * The sources are kept in <config dir>/extension-sources.json, outside every workspace, so that no project
 * can add or change a registry. Installed extensions are Theia's (<config dir>/deployedPlugins).
 */
const TARGET = `${process.platform}-${process.arch}` as VSXTargetPlatform;
const unversioned = (plugin: DeployedPlugin) => PluginIdentifiers.componentsToUnversionedId(plugin.metadata.model).toLowerCase();

/** What is deployed right now, leaving out what was uninstalled in this session. */
@injectable()
export class PebbleInstalledExtensions {
    @inject(PluginDeployerHandler) protected readonly handler!: PluginDeployerHandler;
    @inject(PluginUninstallationManager) protected readonly uninstallation!: PluginUninstallationManager;

    async list(): Promise<DeployedPlugin[]> {
        const ids = await this.handler.getDeployedPluginIds();
        return ids.filter(id => !this.uninstallation.isUninstalled(id))
            .map(id => this.handler.getDeployedPlugin(id)).filter((p): p is DeployedPlugin => !!p);
    }

    isBuiltin(id: string): boolean { return this.handler.getDeployedPluginsById(id).some(p => p.type === PluginType.System); }

    has(id: string): boolean {
        return this.handler.getDeployedPluginsById(id).some(p => !this.uninstallation.isUninstalled(PluginIdentifiers.componentsToVersionedId(p.metadata.model)));
    }
}

@injectable()
export class PebbleExtensionState {
    @inject(EnvVariablesServer) protected readonly environment!: EnvVariablesServer;
    @inject(RequestService) protected readonly requests!: RequestService;
    @inject(PebbleInstalledExtensions) protected readonly installed!: PebbleInstalledExtensions;

    protected sources = { config: defaultSources(), error: undefined as string | undefined };
    protected configDir = '';
    protected records: Record<string, Provenance> = {};
    readonly chosen = new Map<string, string>();
    readonly checksums = new Map<string, string>();
    router!: SourceRouter;
    ready!: Promise<void>;

    @postConstruct()
    protected init(): void {
        const clients = new Map<string, OVSXHttpClient>();
        this.router = new SourceRouter({
            config: () => this.sources.config,
            client: source => {
                let client = clients.get(source.url);
                if (!client) { clients.set(source.url, client = new OVSXHttpClient(source.url + '/', this.requests)); }
                return client;
            },
            // An installed extension stays with the source it came from.
            pin: id => this.chosen.get(id) ?? (this.installed.has(id) ? this.records[id]?.sourceId : undefined),
        });
        this.ready = this.environment.getConfigDirUri().then(uri => {
            this.configDir = FileUri.fsPath(uri);
            const loaded = loadSources(this.sourcesFile);
            this.sources = { config: loaded.config, error: loaded.error };
            this.records = loadProvenance(this.provenanceFile);
            fs.rmSync(this.tempDir, { recursive: true, force: true });
        });
    }

    get sourcesFile(): string { return path.join(this.configDir, 'extension-sources.json'); }
    get provenanceFile(): string { return path.join(this.configDir, 'extension-provenance.json'); }
    /** Checked packages wait here for the user's answer; emptied at every start. */
    get tempDir(): string { return path.join(this.configDir, 'tmp', 'pebble-vsix'); }

    get state(): SourcesState { return { config: this.sources.config, error: this.sources.error, file: this.sourcesFile }; }
    source(id: string | undefined): ExtensionSource | undefined { return this.sources.config.sources.find(s => s.id === id); }
    get allSources(): ExtensionSource[] { return this.sources.config.sources; }

    save(config: ExtensionSourcesConfig): SourcesState {
        this.sources = { config: saveSources(this.sourcesFile, config), error: undefined };
        this.router.reset();
        return this.state;
    }

    provenance(): Record<string, Provenance> { return this.records; }
    record(id: string, record: Provenance): void {
        this.records = { ...this.records, [id]: record };
        saveProvenance(this.provenanceFile, this.records);
    }
}

/**
 * Theia's registry resolver with two rules: a bundled extension is never replaced from a registry (the
 * deployer would delete the bundled files), and a pre-release is not taken when no version was asked for
 * and a stable one exists.
 */
@injectable()
export class PebbleExtensionResolver extends VSXExtensionResolver {
    @inject(PebbleExtensionState) protected readonly state!: PebbleExtensionState;
    @inject(PebbleInstalledExtensions) protected readonly installed!: PebbleInstalledExtensions;

    override async resolve(context: PluginDeployerResolverContext, options?: PluginDeployOptions): Promise<void> {
        await this.state.ready;
        const id = VSCodeExtensionUri.toId(new URI(context.getOriginId()));
        if (id && this.installed.isBuiltin(id.id)) {
            throw DuplicateExtensionError.create(`${id.id} is built into Pebble Workbench and is updated with it.`);
        }
        let version = options?.version || id?.version;
        if (id && !version) { version = await this.latestStable(id.id); }
        return super.resolve(context, version && !options?.version ? { ...options, version } : options);
    }

    /** The newest compatible version that is not a pre-release; undefined when there is none. */
    async latestStable(id: string): Promise<string | undefined> {
        const filter = await this.vsxApiFilter();
        const { extensions } = await (await this.clientProvider()).query({ extensionId: id, includeAllVersions: true, size: 50 });
        return filter.getLatestCompatibleExtension(extensions.filter(e => !e.preRelease && [TARGET, 'universal', undefined].includes(e.targetPlatform)))?.version;
    }

    /** Theia reuses an earlier file of the same name, which could be from another registry. */
    protected override async download(downloadUrl: string, downloadPath: string): Promise<boolean> {
        await fs.promises.rm(downloadPath, { force: true });
        const found = await super.download(downloadUrl, downloadPath);
        if (found) { this.state.checksums.set(path.basename(downloadPath).toLowerCase(), createHash('sha256').update(await fs.promises.readFile(downloadPath)).digest('hex')); }
        return found;
    }
}

/** READMEs are fetched from the configured sources only. */
@injectable()
export class PebbleRegistryService extends VSXRegistryServiceImpl {
    @inject(PebbleExtensionState) protected readonly state!: PebbleExtensionState;

    protected override async validateRegistryOrigin(url: string): Promise<boolean> {
        await this.state.ready;
        try {
            const { origin } = new URL(url);
            return this.state.allSources.some(s => s.enabled && new URL(s.url).origin === origin);
        } catch {
            return false;
        }
    }
}

/** Every installation and removal asked for by the window or an extension goes through here. */
@injectable()
export class PebblePluginServer extends PluginServerImpl {
    @inject(PebbleExtensionState) protected readonly state!: PebbleExtensionState;
    @inject(PebbleInstalledExtensions) protected readonly installed!: PebbleInstalledExtensions;
    @inject(PluginVsCodeCliContribution) protected readonly vscode!: PluginVsCodeCliContribution;
    /** Packages that came from a URL: the checked copy → where from. */
    readonly downloads = new Map<string, string>();

    override async install(pluginEntry: string, arg2?: PluginType | CancellationToken, options?: PluginDeployOptions): Promise<void> {
        if (arg2 === PluginType.System) { throw new Error('Bundled extensions are part of the application.'); }
        await this.state.ready;
        const uri = new URI(pluginEntry);
        const registry = VSCodeExtensionUri.toId(uri);
        let file: string | undefined, fileId: string | undefined, sha256: string | undefined;
        if (registry) {
            this.refuseBuiltin(registry.id);
        } else if (uri.scheme === 'local-file' || uri.scheme === 'file') {
            file = FileUri.fsPath(uri.withScheme('file'));
            const info = inspectVsix(file);
            this.refuseBuiltin(info.id);
            const problems = vsixProblems(info, await this.host());
            if (problems.length) { throw new Error(problems.join(' ')); }
            sha256 = info.sha256;
            fileId = info.id;
        } else {
            throw new Error('Only registry extensions and VSIX files can be installed. Use "Install Extension from URL..." for a download address.');
        }
        const before = new Set((await this.installed.list()).map(p => PluginIdentifiers.componentsToVersionedId(p.metadata.model)));
        try {
            await super.install(file ? uri.withScheme('local-file').toString() : pluginEntry, arg2, options);
            const added = (await this.installed.list()).filter(p => p.type === PluginType.User && !before.has(PluginIdentifiers.componentsToVersionedId(p.metadata.model)));
            // Dependencies that came along with a package are from a registry.
            for (const plugin of added) { this.remember(plugin, unversioned(plugin) === fileId ? file : undefined, sha256); }
        } finally {
            if (registry) { this.state.chosen.delete(registry.id.toLowerCase()); }
        }
    }

    override async uninstall(pluginId: PluginIdentifiers.VersionedId): Promise<void> {
        const id = PluginIdentifiers.toUnversioned(pluginId);
        if (this.installed.isBuiltin(id)) { throw new Error(`${id} is built into Pebble Workbench and cannot be uninstalled.`); }
        await super.uninstall(pluginId);
    }

    async host() { return { apiVersion: await this.vscode.vsCodeApiVersionPromise, platform: TARGET as string, satisfies: (v: string, r: string) => semver.satisfies(v, r) }; }

    protected refuseBuiltin(id: string): void {
        if (this.installed.isBuiltin(id.toLowerCase())) { throw new Error(`${id} is built into Pebble Workbench and is updated with it.`); }
    }

    protected remember(plugin: DeployedPlugin, file?: string, sha256?: string): void {
        const id = unversioned(plugin), { version } = plugin.metadata.model;
        const record: Provenance = { method: 'registry', version, installedAt: new Date().toISOString() };
        if (file) {
            const from = this.downloads.get(file);
            Object.assign(record, { method: from ? 'url' : 'vsix', sourceUrl: from, sha256 });
        } else {
            const source = this.state.source(this.state.chosen.get(id) ?? this.state.router.originOf(id));
            // The file is <id>-<version>.vsix or <id>-<version>@<platform>.vsix; 1.0.1 must not find 1.0.10.
            const base = `${id}-${version}`.toLowerCase();
            const checksum = [...this.state.checksums].find(([name]) => name === `${base}.vsix` || name.startsWith(`${base}@`))?.[1];
            Object.assign(record, { sourceId: source?.id, sourceName: source?.name, sourceUrl: source?.url, sha256: checksum });
        }
        this.state.record(id, record);
    }
}

@injectable()
export class PebbleExtensionsServiceImpl implements PebbleExtensionsService {
    @inject(PebbleExtensionState) protected readonly state!: PebbleExtensionState;
    @inject(PebbleInstalledExtensions) protected readonly installed!: PebbleInstalledExtensions;
    @inject(PluginServer) protected readonly server!: PebblePluginServer;
    @inject(PluginDeployerHandler) protected readonly handler!: PluginDeployerHandler;
    @inject(PluginUninstallationManager) protected readonly uninstallation!: PluginUninstallationManager;
    @inject(OVSXApiFilterProvider) protected readonly filters!: OVSXApiFilterProvider;
    @inject(OVSXClientProvider) protected readonly clients!: OVSXClientProvider;
    @inject(RequestService) protected readonly requests!: RequestService;

    protected readonly packages = new Map<string, { file: string; id: string; sha256: string; dependencies: string[] }>();
    protected readonly running = new Map<string, AbortController>();

    async getSources(): Promise<SourcesState> { await this.state.ready; return this.state.state; }
    async saveSources(config: ExtensionSourcesConfig): Promise<SourcesState> { await this.state.ready; return this.state.save(config); }
    async resetSources(): Promise<SourcesState> { await this.state.ready; return this.state.save(defaultSources()); }
    async refreshSources(): Promise<void> { this.state.router.reset(); }
    async testSource(url: string) {
        return testSource(url, async address => {
            const context = await this.requests.request({ url: address, headers: { Accept: 'application/json' }, timeout: 15000 });
            const status = context.res.statusCode ?? 0;
            return { status, body: status === 200 ? RequestContext.asText(context) : '' };
        });
    }
    async chooseSource(extensionId: string, sourceId: string | undefined): Promise<void> {
        const id = extensionId.toLowerCase();
        if (sourceId) { this.state.chosen.set(id, sourceId); } else { this.state.chosen.delete(id); }
    }
    async provenance() { await this.state.ready; return this.state.provenance(); }

    async checkUpdates(): Promise<UpdateCheck> {
        await this.state.ready;
        this.state.router.reset();
        const result: UpdateCheck = { updates: [], problems: [], checked: 0, skipped: [] };
        const filter = await this.filters();
        const client = await this.clients();
        for (const plugin of await this.installed.list()) {
            if (plugin.type !== PluginType.User) { continue; }
            const id = unversioned(plugin), { version, displayName, name } = plugin.metadata.model;
            const record = this.state.provenance()[id];
            const source = this.state.source(record?.sourceId);
            if (record?.method !== 'registry' || !source?.enabled) {
                result.skipped.push({ id, reason: record && record.method !== 'registry' ? 'installed from a VSIX package' : source ? `its source ${source.name} is disabled` : 'its source is unknown or was removed' });
                continue;
            }
            try {
                const { extensions } = await client.query({ extensionId: id, includeAllVersions: true, size: 50 });
                result.checked++;
                const installedPreRelease = extensions.find(e => e.version === version)?.preRelease;
                const latest = filter.getLatestCompatibleExtension(extensions.filter(e => (installedPreRelease || !e.preRelease) && [TARGET, 'universal', undefined].includes(e.targetPlatform)));
                if (latest && semver.valid(latest.version) && semver.valid(version) && semver.gt(latest.version, version)) {
                    const update: ExtensionUpdate = { id, displayName: displayName || name, current: version, available: latest.version, sourceId: source.id, sourceName: source.name };
                    result.updates.push(update);
                }
            } catch (e) {
                result.problems.push(`${id}: ${(e as Error).message}`);
            }
        }
        return result;
    }

    async inspectVsixFile(uri: string): Promise<VsixReport> {
        await this.state.ready;
        return this.keep(FileUri.fsPath(uri));
    }

    async downloadVsix(requestId: string, url: string): Promise<VsixReport> {
        await this.state.ready;
        const controller = new AbortController();
        this.running.set(requestId, controller);
        const target = path.join(this.state.tempDir, `download-${randomUUID()}.part`);
        try {
            await fs.promises.mkdir(this.state.tempDir, { recursive: true });
            checkDownloadUrl(url);
            const { finalUrl } = await downloadVsix(url, target, { signal: controller.signal });
            const report = await this.keep(target);
            report.from = publicUrl(finalUrl);
            report.warning = sourceUrlWarning(new URL(url).origin);
            if (report.token) { this.server.downloads.set(this.packages.get(report.token)!.file, report.from); }
            return report;
        } catch (e) {
            return { errors: [(e as Error).message] };
        } finally {
            this.running.delete(requestId);
            await fs.promises.rm(target, { force: true });
        }
    }

    async cancelDownload(requestId: string): Promise<void> { this.running.get(requestId)?.abort(); }

    /** Inspects a package and keeps our own copy of exactly what was inspected. */
    protected async keep(source: string): Promise<VsixReport> {
        let copy: string | undefined;
        try {
            const first = inspectVsix(source);
            const token = randomUUID();
            const folder = path.join(this.state.tempDir, token);
            await fs.promises.mkdir(folder, { recursive: true });
            copy = path.join(folder, `${first.id}-${first.version}.vsix`);
            await fs.promises.copyFile(source, copy);
            const info = inspectVsix(copy);
            const errors = vsixProblems(info, await this.server.host());
            const builtin = this.installed.isBuiltin(info.id);
            if (builtin) { errors.push(`${info.id} is built into Pebble Workbench and is updated with it.`); }
            const installed = (await this.installed.list()).find(p => unversioned(p) === info.id)?.metadata.model.version;
            if (installed === info.version) { errors.push(`Version ${info.version} of this extension is already installed.`); }
            if (errors.length) {
                await fs.promises.rm(folder, { recursive: true, force: true });
                return { info, errors, installed, builtin };
            }
            this.packages.set(token, { file: copy, id: info.id, sha256: info.sha256, dependencies: [...info.dependencies, ...info.packed] });
            return { token, info, errors, installed, builtin };
        } catch (e) {
            if (copy) { await fs.promises.rm(path.dirname(copy), { recursive: true, force: true }); }
            return { errors: [(e as Error).message] };
        }
    }

    async installVsix(token: string): Promise<InstallResult> {
        const kept = this.packages.get(token);
        if (!kept) { return { ok: false, message: 'The package is no longer available. Choose it again.' }; }
        try {
            if (inspectVsix(kept.file).sha256 !== kept.sha256) { throw new Error('The package changed after it was checked.'); }
            await this.server.install(FileUri.create(kept.file).withScheme('local-file').toString());
            const present = new Set((await this.installed.list()).map(unversioned));
            return { ok: true, missing: kept.dependencies.filter(d => !present.has(d.toLowerCase())) };
        } catch (e) {
            return { ok: false, message: DuplicateExtensionError.is(e) ? 'This version of the extension is already installed.' : (e as Error).message };
        } finally {
            await this.discardVsix(token);
        }
    }

    async discardVsix(token: string): Promise<void> {
        const kept = this.packages.get(token);
        if (!kept) { return; }
        this.packages.delete(token);
        this.server.downloads.delete(kept.file);
        await fs.promises.rm(path.dirname(kept.file), { recursive: true, force: true });
    }
}

export function bindPebbleExtensions(bind: interfaces.Bind, rebind: interfaces.Rebind): void {
    bind(PebbleExtensionState).toSelf().inSingletonScope();
    bind(PebbleInstalledExtensions).toSelf().inSingletonScope();
    rebind(OVSXClientProvider).toDynamicValue(ctx => {
        const state = ctx.container.get(PebbleExtensionState);
        return () => state.ready.then(() => state.router);
    }).inSingletonScope();
    rebind(VSXExtensionResolver).to(PebbleExtensionResolver).inSingletonScope();
    rebind(VSXRegistryServiceImpl).to(PebbleRegistryService).inSingletonScope();
    rebind(PluginServer).to(PebblePluginServer).inSingletonScope();
    bind(PebbleExtensionsServiceImpl).toSelf().inSingletonScope();
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler(PEBBLE_EXTENSIONS_PATH, () => ctx.container.get(PebbleExtensionsServiceImpl))
    ).inSingletonScope();
}
