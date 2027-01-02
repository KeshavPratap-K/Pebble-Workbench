import { inject, injectable, interfaces } from '@theia/core/shared/inversify';
import { PanelLayout, Widget } from '@theia/core/shared/@lumino/widgets';
import { ContextMenuRenderer } from '@theia/core/lib/browser/context-menu-renderer';
import { FrontendApplication } from '@theia/core/lib/browser/frontend-application';
import { SingleTextInputDialog } from '@theia/core/lib/browser/dialogs';
import { TabBarToolbarContribution, TabBarToolbarRegistry } from '@theia/core/lib/browser/shell/tab-bar-toolbar';
import { ServiceConnectionProvider } from '@theia/core/lib/browser/messaging/service-connection-provider';
import { WidgetFactory, WidgetManager } from '@theia/core/lib/browser/widget-manager';
import { Command, CommandRegistry } from '@theia/core/lib/common/command';
import { generateUuid } from '@theia/core/lib/common/uuid';
import URI from '@theia/core/lib/common/uri';
import { PluginServer } from '@theia/plugin-ext/lib/common/plugin-protocol';
import { OVSXApiFilterProvider, VSXExtensionRaw } from '@theia/ovsx-client';
import { VSXExtensionsContribution } from '@theia/vsx-registry/lib/browser/vsx-extensions-contribution';
import { VSXExtensionsViewContainer } from '@theia/vsx-registry/lib/browser/vsx-extensions-view-container';
import { VSXExtensionsWidget, generateExtensionWidgetId } from '@theia/vsx-registry/lib/browser/vsx-extensions-widget';
import { VSXExtensionsModel } from '@theia/vsx-registry/lib/browser/vsx-extensions-model';
import { VSXExtensionsSearchModel } from '@theia/vsx-registry/lib/browser/vsx-extensions-search-model';
import { VSXExtensionsContributionAdapter } from '@theia/vsx-registry/lib/browser/vsx-extensions-contribution-adapter';
import { VSXExtension } from '@theia/vsx-registry/lib/browser/vsx-extension';
import { VSXExtensionEditor } from '@theia/vsx-registry/lib/browser/vsx-extension-editor';
import { PEBBLE_EXTENSIONS_PATH, PebbleExtensionsService, VsixReport } from '../common/pebble-extensions-protocol.js';
import { PebbleMarketplace } from './pebble-marketplace.js';
import { PebbleExtensionsAdapter, PebbleExtensionsModel, PebbleSearchModel } from './pebble-extensions-model.js';
import { CHECK_UPDATES, MANAGE_SOURCES, PebbleExtension, PebbleExtensionEditor, PebbleMarketplaceBar } from './pebble-extensions-views.js';
import { PebbleSourcesDialog, confirmResetSources, confirmVsix } from './pebble-extensions-dialogs.js';

const category = 'Extensions';
export namespace PebbleExtensionCommands {
    export const SHOW: Command = { id: 'pebble.extensions.show', category, label: 'Show Extensions' };
    export const MANAGE: Command = { id: MANAGE_SOURCES, category, label: 'Manage Extension Sources...' };
    export const CHECK: Command = { id: CHECK_UPDATES, category, label: 'Check for Extension Updates' };
    export const INSTALL_URL: Command = { id: 'pebble.extensions.installFromUrl', category, label: 'Install Extension from URL...' };
    export const RESET: Command = { id: 'pebble.extensions.resetSources', category, label: 'Reset Extension Sources' };
}

/** What a section of the view says when it has no extensions. */
const EMPTY_SECTIONS: ReadonlyArray<readonly [id: string, text: string]> = [
    ['installed', 'No extensions installed yet.'],
    ['recommended', 'This project recommends no extensions.'],
];

/**
 * Theia's Extensions view contribution, with the source management, VSIX packages from files and addresses
 * checked before they are installed, and version selection that keeps the source of an extension.
 */
@injectable()
export class PebbleVsxContribution extends VSXExtensionsContribution implements TabBarToolbarContribution {
    @inject(PebbleMarketplace) protected readonly market!: PebbleMarketplace;
    @inject(WidgetManager) protected readonly widgets!: WidgetManager;
    @inject(PluginServer) protected readonly plugins!: PluginServer;
    @inject(OVSXApiFilterProvider) protected readonly filters!: OVSXApiFilterProvider;
    @inject(ContextMenuRenderer) protected readonly menus!: ContextMenuRenderer;
    protected dialog: PebbleSourcesDialog | undefined;

    onStart(): void {
        // Theia's view container and its sections are created on demand, also while a saved layout is restored.
        this.widgets.onDidCreateWidget(({ factoryId, widget }) => {
            if (factoryId === VSXExtensionsViewContainer.ID) { void this.addBar(widget as VSXExtensionsViewContainer); }
            if (factoryId === VSXExtensionsWidget.ID && widget.id === generateExtensionWidgetId('searchResult')) {
                widget.title.label = widget.title.caption = 'Marketplace';
            }
            const nothing = factoryId === VSXExtensionsWidget.ID && EMPTY_SECTIONS.find(([id]) => widget.id === generateExtensionWidgetId(id))?.[1];
            if (nothing) {
                const section = widget as VSXExtensionsWidget;
                const update = () => { if (section.badge === 0) { section.node.dataset.empty = nothing; } else { delete section.node.dataset.empty; } };
                section.onDidChangeBadge(update);
                update();
            }
        });
    }

    protected async addBar(container: VSXExtensionsViewContainer): Promise<void> {
        const bar = await this.widgets.getOrCreateWidget<PebbleMarketplaceBar>(PebbleMarketplaceBar.ID);
        const layout = container.layout as PanelLayout;
        const search = layout.widgets[0] as Widget;
        layout.insertWidget(1, bar);
        // Lumino places a widget by the index of the element, and the container has a progress bar of its own.
        search.node.after(bar.node);
        // With one section shown, Theia appends its name to the view's; the activity bar and header say "Extensions".
        const keepName = () => { if (container.title.label !== 'Extensions') { container.title.label = 'Extensions'; } };
        container.title.changed.connect(keepName);
        keepName();
        // The search box is Theia's and appears when React first draws it; its text is changed and the filter button added.
        const name = () => {
            const input = search.node.querySelector('input');
            if (!input) { return false; }
            input.setAttribute('placeholder', 'Search Extensions');
            // React clears its container before it first draws, so the button is added only now.
            search.node.append(bar.filterButton);
            return true;
        };
        if (!name()) {
            const watcher = new MutationObserver(() => { if (name()) { watcher.disconnect(); } });
            watcher.observe(search.node, { childList: true, subtree: true });
        }
        container.update();
    }

    /** Layouts saved before this version have no Extensions view; it is added once and the user's arrangement stays. */
    async onDidInitializeLayout(_app: FrontendApplication): Promise<void> {
        const key = 'pebble.extensions.viewAdded';
        if (!window.localStorage.getItem(key)) {
            await this.openView({ activate: false, reveal: false });
            window.localStorage.setItem(key, 'true');
        }
    }

    override registerCommands(commands: CommandRegistry): void {
        super.registerCommands(commands);
        commands.registerCommand(PebbleExtensionCommands.SHOW, { execute: () => this.openView({ activate: true, reveal: true }) });
        commands.registerCommand(PebbleExtensionCommands.MANAGE, { execute: () => this.manageSources() });
        commands.registerCommand(PebbleExtensionCommands.CHECK, {
            execute: async () => { await this.openView({ activate: true, reveal: true }); await this.market.checkUpdates(true); },
        });
        // No arguments: an address always comes from the user, never from a link or another extension.
        commands.registerCommand(PebbleExtensionCommands.INSTALL_URL, { execute: () => this.installFromUrl() });
        commands.registerCommand(PebbleExtensionCommands.RESET, { execute: () => this.resetSources() });
    }

    registerToolbarItems(toolbar: TabBarToolbarRegistry): void {
        const isVisible = (widget?: Widget) => widget?.id === VSXExtensionsViewContainer.ID;
        for (const [command, order] of [[PebbleExtensionCommands.INSTALL_URL, 'b'], [PebbleExtensionCommands.CHECK, 'c'], [PebbleExtensionCommands.MANAGE, 'd']] as const) {
            toolbar.registerItem({ id: `${command.id}.toolbar`, command: command.id, text: command.label, group: 'other_2', order, isVisible } as never);
        }
    }

    async manageSources(): Promise<void> {
        if (this.dialog) { return; }
        await this.market.reload();
        this.dialog = new PebbleSourcesDialog(this.market, this.menus);
        try { await this.dialog.open(); } finally { this.dialog = undefined; }
    }

    protected async resetSources(): Promise<void> {
        if (!await confirmResetSources()) { return; }
        try {
            this.market.sourcesChanged(await this.market.service.resetSources());
            void this.messageService.info('Extension sources reset to Open VSX.');
        } catch (e) {
            void this.messageService.error(`The sources could not be reset. ${(e as Error).message}`);
        }
    }

    protected override async refresh(): Promise<void> {
        await this.market.service.refreshSources();
        await this.market.reload();
        (this.model as PebbleExtensionsModel).pebbleSearchAgain();
        await super.refresh();
    }

    /** Theia's "Install from VSIX..." and the Explorer's context menu end here. */
    protected override async installVsixFile(fileURI: URI): Promise<void> {
        let report: VsixReport;
        try {
            report = await this.market.service.inspectVsixFile(fileURI.toString());
        } catch (e) {
            void this.messageService.error(`Cannot read ${fileURI.path.base}. ${(e as Error).message}`);
            return;
        }
        await this.installPackage(report, fileURI.path.base);
    }

    protected async installFromUrl(): Promise<void> {
        const url = await new SingleTextInputDialog({
            title: 'Install Extension from URL', placeholder: 'https://…/extension.vsix', confirmButtonLabel: 'Download',
            validate: value => !value || /^https?:\/\/\S+$/i.test(value.trim()) || 'Enter the https:// address of a VSIX file.',
        }).open();
        if (!url?.trim()) { return; }
        const request = generateUuid();
        let cancelled = false;
        const progress = await this.messageService.showProgress({ text: 'Downloading the extension package...', options: { cancelable: true } },
            () => { cancelled = true; void this.market.service.cancelDownload(request); });
        let report: VsixReport;
        try {
            report = await this.market.service.downloadVsix(request, url.trim());
        } catch (e) {
            // A cancelled download ends in an error too; only a failure of its own is shown.
            if (!cancelled) { void this.messageService.error(`The package could not be downloaded. ${(e as Error).message}`); }
            return;
        } finally {
            progress.cancel();
        }
        if (cancelled) {
            if (report.token) { await this.market.service.discardVsix(report.token); }
            return;
        }
        await this.installPackage(report, 'the downloaded package');
    }

    protected async installPackage(report: VsixReport, name: string): Promise<void> {
        if (!report.token) {
            void this.messageService.error(`Cannot install ${report.info?.displayName ?? name}. ${report.errors.join(' ')}`);
            return;
        }
        if (!await confirmVsix(report)) {
            await this.market.service.discardVsix(report.token);
            return;
        }
        const info = report.info!;
        const progress = await this.messageService.showProgress({ text: `Installing ${info.displayName} ${info.version}...` });
        let result: Awaited<ReturnType<typeof this.market.service.installVsix>>;
        try {
            result = await this.market.service.installVsix(report.token);
        } catch (e) {
            void this.messageService.error(`Could not install ${info.displayName}. ${(e as Error).message}`);
            return;
        } finally {
            progress.cancel();
        }
        await this.market.reloadRecords().catch(() => undefined);
        if (!result.ok) {
            void this.messageService.error(`Could not install ${info.displayName}. ${result.message}`);
        } else if (result.missing?.length) {
            void this.messageService.warn(`Installed ${info.displayName} ${info.version}, but these extensions it needs are missing: ${result.missing.join(', ')}.`);
        } else if (report.installed) {
            await this.market.offerReload(`Installed ${info.displayName} ${info.version} in place of ${report.installed}.`);
        } else {
            void this.messageService.info(`Installed ${info.displayName} ${info.version}.`);
        }
    }

    /** Versions of the extension's own source that this IDE can run; pre-releases are marked. */
    protected override async installAnotherVersion(extension: VSXExtension): Promise<void> {
        const id = extension.id, sourceId = (extension as PebbleExtension).sourceId;
        let versions: VSXExtensionRaw[];
        try {
            const platform = await this.applicationServer.getApplicationPlatform();
            const answer = await this.vsxRegistryService.query({ extensionId: id, includeAllVersions: true, size: 100, pebbleSource: sourceId } as never);
            const filter = await this.filters();
            versions = answer.extensions.filter(e => [platform, 'universal', undefined].includes(e.targetPlatform) && filter.getLatestCompatibleExtension([e]))
                .filter((e, i, all) => all.findIndex(o => o.version === e.version) === i);
        } catch (e) {
            void this.messageService.error(`Could not list the versions of ${extension.displayName}. ${(e as Error).message}`);
            return;
        }
        const current = extension.installed ? extension.installedVersion : undefined;
        const source = this.market.source(sourceId)?.name;
        if (!versions.length) { void this.messageService.info(`${source ?? 'No enabled source'} offers no version of ${extension.displayName} that runs here.`); return; }
        const items = versions.map(v => ({
            label: v.version,
            description: [v.preRelease ? 'pre-release' : '', v.version === current ? 'installed' : '', v.timestamp ? new Date(v.timestamp).toLocaleDateString() : ''].filter(Boolean).join(' · '),
        }));
        const chosen = await this.quickInput.showQuickPick(items, { placeholder: `Select a version of ${extension.displayName}${source ? ` from ${source}` : ''}` });
        if (!chosen || chosen.label === current) { return; }
        try {
            await this.market.installVersion(id, chosen.label, sourceId, `Installing ${extension.displayName} ${chosen.label}...`);
        } catch (e) {
            void this.messageService.error(`Could not install version ${chosen.label} of ${extension.displayName}.${current ? ` Version ${current} stays installed.` : ''} ${(e as Error).message}`);
            return;
        }
        if (current) { await this.market.offerReload(`Installed ${extension.displayName} ${chosen.label}.`); }
    }
}

export function bindPebbleExtensions(bind: interfaces.Bind, rebind: interfaces.Rebind): void {
    bind(PebbleExtensionsService).toDynamicValue(ctx => ServiceConnectionProvider.createProxy<PebbleExtensionsService>(ctx.container, PEBBLE_EXTENSIONS_PATH)).inSingletonScope();
    bind(PebbleMarketplace).toSelf().inSingletonScope();
    rebind(VSXExtensionsSearchModel).to(PebbleSearchModel).inSingletonScope();
    bind(PebbleExtensionsModel).toService(VSXExtensionsModel);
    rebind(VSXExtensionsModel).to(PebbleExtensionsModel).inSingletonScope();
    rebind(VSXExtensionsContributionAdapter).to(PebbleExtensionsAdapter).inSingletonScope();
    rebind(VSXExtension).to(PebbleExtension);
    rebind(VSXExtensionEditor).to(PebbleExtensionEditor);
    rebind(VSXExtensionsContribution).to(PebbleVsxContribution).inSingletonScope();
    bind(TabBarToolbarContribution).toService(VSXExtensionsContribution);
    bind(PebbleMarketplaceBar).toSelf();
    bind(WidgetFactory).toDynamicValue(ctx => ({ id: PebbleMarketplaceBar.ID, createWidget: () => ctx.container.get(PebbleMarketplaceBar) })).inSingletonScope();
}
