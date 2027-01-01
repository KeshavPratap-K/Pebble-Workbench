import '../../src/browser/style/pebble-tokens.css';
import '../../src/browser/style/pebble-components.css';
import '../../src/browser/style/pebble.css';
import '../../src/browser/style/pebble-shell.css';
import '../../src/browser/style/pebble-icons.css';
import '../../src/browser/style/pebble-extensions.css';
import '../../src/browser/style/pebble-output.css';
import '../../src/browser/style/pebble-agents.css';
import '../../src/browser/style/pebble-loading.css';
import { ContainerModule, inject, injectable } from '@theia/core/shared/inversify';
import {
    AbstractViewContribution, FrontendApplicationContribution, WidgetFactory, bindViewContribution
} from '@theia/core/lib/browser';
import { AboutDialog } from '@theia/core/lib/browser/about-dialog';
import { FrontendApplicationStateService } from '@theia/core/lib/browser/frontend-application-state';
import { CommandContribution } from '@theia/core/lib/common/command';
import { CommonMenus } from '@theia/core/lib/browser/common-menus';
import { ThemeServiceWithDB } from '@theia/monaco/lib/browser/monaco-indexed-db';
import { PluginViewRegistry } from '@theia/plugin-ext/lib/main/browser/view/plugin-view-registry';
import { ViewWelcome } from '@theia/plugin-ext/lib/common/plugin-protocol';
import { Disposable } from '@theia/core/lib/common/disposable';
import { restyleTheiaDialogs } from './pebble-theia-dialogs.js';
import { MenuModelRegistry } from '@theia/core/lib/common/menu';
import { RpcProxy } from '@theia/core/lib/common/messaging/proxy-factory';
import { generateUuid } from '@theia/core/lib/common/uuid';
import { ServiceConnectionProvider } from '@theia/core/lib/browser/messaging/service-connection-provider';
import { WorkspaceService } from '@theia/workspace/lib/browser/workspace-service';
import { PEBBLE_WORKBENCH_PATH, PebbleWorkbenchService } from '../common/pebble-runtime-protocol.js';
import { PebbleContribution } from './pebble-contribution.js';
import { PebbleEmulatorContribution } from './pebble-emulator-contribution.js';
import { PebbleEmulatorWidget } from './pebble-emulator-widget.js';
import { PebbleEnvironment } from './pebble-environment.js';
import { PebbleModel } from './pebble-model.js';
import { bindPebbleNotifications } from './pebble-notifications.js';
import { PebbleRecorder } from './pebble-recorder.js';
import { bindPebbleOutput } from './pebble-output.js';
import { bindPebbleExternalChanges } from './pebble-external-changes.js';
import { bindPebbleSdkHeaders } from './pebble-sdk-headers.js';
import { PebbleVersions } from './pebble-versions.js';
import { PebbleClangdRuntime } from './pebble-runtime-setup.js';
import { RuntimeSetupController } from './pebble-setup-controller.js';
import { PebbleWidget } from './pebble-widget.js';
import { PebbleAboutDialog, PebbleWelcomeWidget } from './pebble-branding.js';
import { PebbleLanguages } from './pebble-languages.js';
import { bindPebbleAppShell } from './pebble-app-shell.js';
import { bindPebbleExtensions } from './pebble-extensions-contribution.js';
import { PebbleShellContribution } from './pebble-shell.js';
import { PebbleTerminalContribution, PebbleTerminalStarts, PebbleTerminalWidget } from './pebble-terminal.js';
import { PebbleThemeService, PebbleThemesContribution } from './pebble-themes.js';
import {
    PebbleMoreToolbarItem, PebblePlatformToolbarItem, PebbleProjectToolbarItem, PebbleToolbarController, PebbleToolbarStorageProvider, pebbleToolbarDefaults
} from './pebble-toolbar.js';
import { TabBarToolbarContribution } from '@theia/core/lib/browser/shell/tab-bar-toolbar';
import { LanguageGrammarDefinitionContribution } from '@theia/monaco/lib/browser/textmate';
import { TerminalWidget } from '@theia/terminal/lib/browser/base/terminal-widget';
import { TerminalFrontendContribution } from '@theia/terminal/lib/browser/terminal-frontend-contribution';
import { ToolbarController } from '@theia/toolbar/lib/browser/toolbar-controller';
import { ToolbarStorageProvider } from '@theia/toolbar/lib/browser/toolbar-storage-provider';
import { ToolbarDefaultsFactory } from '@theia/toolbar/lib/browser/toolbar-defaults';
import { ToolbarContribution } from '@theia/toolbar/lib/browser/toolbar-interfaces';
import { AgentsMdMigrationService } from '@theia/ai-core/lib/browser/agents-md-migration-service';
import { PebbleNoAgentsMdMigration } from './pebble-agents-md.js';
import { GettingStartedContribution } from '@theia/getting-started/lib/browser/getting-started-contribution';
import { GettingStartedWidget } from '@theia/getting-started/lib/browser/getting-started-widget';
import { PebbleGettingStartedContribution, PebbleGettingStartedWidget, PebbleHideAiWalkthroughCommand, PebbleIdeChatWelcomeMessageProvider, PebbleWalkthroughService } from './pebble-getting-started.js';
import { WalkthroughService } from '@theia/getting-started/lib/browser/walkthrough-service';
import { ChatWelcomeMessageProvider } from '@theia/ai-chat-ui/lib/browser/chat-tree-view';
import { ChatSessionsWelcomeMessageProvider } from '@theia/ai-ide/lib/browser/chat-sessions-welcome-message-provider';
import { bindPebbleAgents } from './pebble-agents.js';
import { bindPebbleRecentWorkspaces } from './pebble-recent-workspaces.js';
import { bindPebbleOutline } from './pebble-outline.js';
import { bindPebbleOpenFolder } from './pebble-open-folder.js';
import { PebbleNewProject } from './pebble-new-project.js';
import { bindPebbleLoading } from './pebble-loading.js';
import { bindPebbleStartup } from './pebble-startup.js';
import { bindPebbleImagePreview } from './pebble-image-preview.js';
import { bindPebbleDeletePermanently } from './pebble-delete-permanently.js';

/** Welcome page: opened in the main area at startup while no folder is open; Help > Welcome. */
@injectable()
class PebbleWelcomeContribution extends AbstractViewContribution<PebbleWelcomeWidget> implements FrontendApplicationContribution {
    @inject(WorkspaceService) protected readonly workspace!: WorkspaceService;
    @inject(FrontendApplicationStateService) protected readonly appState!: FrontendApplicationStateService;

    constructor() {
        super({ widgetId: PebbleWelcomeWidget.ID, widgetName: PebbleWelcomeWidget.LABEL, defaultWidgetOptions: { area: 'main' }, toggleCommandId: 'pebble.welcome' });
    }

    onStart(): void {
        void this.appState.reachedState('ready').then(() => {
            if (!this.workspace.opened) { void this.openView({ activate: true, reveal: true }); }
        });
    }

    override registerMenus(menus: MenuModelRegistry): void {
        menus.registerMenuAction(CommonMenus.HELP, { commandId: 'pebble.welcome', label: 'Welcome', order: '0' });
    }
}

/** View texts of bundled extensions, such as Git's in an empty Source Control, which name the editor they were written for. */
@injectable()
class PebbleViewRegistry extends PluginViewRegistry {
    override registerViewWelcome(welcome: ViewWelcome): Disposable {
        return super.registerViewWelcome({ ...welcome, content: welcome.content.replace(/ in VS Code\b/g, '') });
    }
}

restyleTheiaDialogs();

export default new ContainerModule((bind, _unbind, _isBound, rebind) => {
    rebind(PluginViewRegistry).to(PebbleViewRegistry).inSingletonScope();
    bind(PebbleModel).toSelf().inSingletonScope();
    bind(PebbleRecorder).toSelf().inSingletonScope();
    bindPebbleExternalChanges(bind, rebind);
    bindPebbleSdkHeaders(bind);
    bind(PebbleEnvironment).toSelf().inSingletonScope();
    bind(RuntimeSetupController).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(RuntimeSetupController);
    bind(PebbleVersions).toSelf().inSingletonScope();
    bind(PebbleNewProject).toSelf().inSingletonScope();
    bind(PebbleWorkbenchService).toDynamicValue(ctx => {
        const service = ServiceConnectionProvider.createProxy<PebbleWorkbenchService>(ctx.container, PEBBLE_WORKBENCH_PATH, ctx.container.get(PebbleModel)) as RpcProxy<PebbleWorkbenchService>;
        // Again after a lost connection, so that the backend gives this window its own work back; a reload is a new window.
        const id = generateUuid();
        service.onDidOpenConnection(() => { service.attachWindow(id).catch(e => console.error('Pebble Workbench: the window was not attached', e)); });
        return service;
    }).inSingletonScope();

    for (const widget of [PebbleWidget, PebbleEmulatorWidget, PebbleWelcomeWidget]) {
        bind(widget).toSelf();
        bind(WidgetFactory).toDynamicValue(ctx => ({
            id: widget.ID,
            createWidget: () => ctx.container.get(widget),
        })).inSingletonScope();
    }

    bindViewContribution(bind, PebbleContribution);
    bind(FrontendApplicationContribution).toService(PebbleContribution);
    bindViewContribution(bind, PebbleEmulatorContribution);
    bindViewContribution(bind, PebbleWelcomeContribution);
    bind(FrontendApplicationContribution).toService(PebbleWelcomeContribution);

    bind(FrontendApplicationContribution).to(PebbleClangdRuntime).inSingletonScope();

    rebind(ThemeServiceWithDB).to(PebbleThemeService).inSingletonScope();
    bind(PebbleThemesContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(PebbleThemesContribution);
    bindPebbleAppShell(bind, rebind);
    bindPebbleOutput(bind, rebind);
    bindPebbleNotifications(bind, rebind);
    bindPebbleExtensions(bind, rebind);
    bindPebbleRecentWorkspaces(rebind);
    bindPebbleOutline(bind, rebind);
    bindPebbleOpenFolder(bind);
    bindPebbleLoading(bind);
    bindPebbleStartup(bind, rebind);
    bindPebbleImagePreview(rebind);
    bindPebbleDeletePermanently(bind, rebind);
    bind(PebbleShellContribution).toSelf().inSingletonScope();
    for (const id of [FrontendApplicationContribution, CommandContribution, TabBarToolbarContribution]) { bind(id).toService(PebbleShellContribution); }
    bind(LanguageGrammarDefinitionContribution).to(PebbleLanguages).inSingletonScope();
    rebind(TerminalFrontendContribution).to(PebbleTerminalContribution).inSingletonScope();
    bind(PebbleTerminalStarts).toSelf().inSingletonScope();
    rebind(TerminalWidget).to(PebbleTerminalWidget).inTransientScope();
    rebind(AboutDialog).to(PebbleAboutDialog).inSingletonScope();

    for (const item of [PebbleProjectToolbarItem, PebblePlatformToolbarItem, PebbleMoreToolbarItem]) {
        bind(item).toSelf().inSingletonScope();
        bind(ToolbarContribution).toService(item);
    }
    rebind(ToolbarController).to(PebbleToolbarController).inSingletonScope();
    rebind(ToolbarStorageProvider).to(PebbleToolbarStorageProvider).inSingletonScope();
    rebind(ToolbarDefaultsFactory).toConstantValue(pebbleToolbarDefaults);

    // AI: the AI panel (official agent extensions, or Copilot in Theia's AI Chat, which ai-ide turns on and off).
    rebind(AgentsMdMigrationService).to(PebbleNoAgentsMdMigration as unknown as typeof AgentsMdMigrationService).inSingletonScope();
    bindPebbleAgents(bind);
    rebind(GettingStartedContribution).to(PebbleGettingStartedContribution).inSingletonScope();
    rebind(GettingStartedWidget).to(PebbleGettingStartedWidget);
    // Theia's "Get started with AI" walkthrough, its command and the AI Chat's button for it are left out.
    rebind(WalkthroughService).to(PebbleWalkthroughService).inSingletonScope();
    rebind(ChatWelcomeMessageProvider).to(PebbleIdeChatWelcomeMessageProvider).inSingletonScope();
    bind(ChatWelcomeMessageProvider).to(ChatSessionsWelcomeMessageProvider).inSingletonScope();
    bind(PebbleHideAiWalkthroughCommand).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(PebbleHideAiWalkthroughCommand);
});
