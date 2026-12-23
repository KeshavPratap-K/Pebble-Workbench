import { ContainerModule, inject, injectable } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution, Widget } from '@theia/core/lib/browser';
import { FrontendApplicationConfigProvider } from '@theia/core/lib/browser/frontend-application-config-provider';
import { CommandContribution, CommandRegistry } from '@theia/core/lib/common/command';
import { CustomTitleWidgetFactory } from '@theia/core/lib/electron-browser/menu/electron-menu-contribution';
import { ElectronIpcConnectionProvider } from '@theia/core/lib/electron-browser/messaging/electron-ipc-connection-source';
import { PluginContributionHandler } from '@theia/plugin-ext/lib/main/browser/plugin-contribution-handler';
import { WindowService } from '@theia/core/lib/browser/window/window-service';
import { ElectronWindowService } from '@theia/core/lib/electron-browser/window/electron-window-service';
import { PebbleWorkbenchService } from '../common/pebble-runtime-protocol.js';
import { PebbleRecorder } from '../browser/pebble-recorder.js';
import { RuntimeSetupController } from '../browser/pebble-setup-controller.js';
import { PebbleTerminalStarts } from '../browser/pebble-terminal.js';
import { APP_SETTINGS_WINDOW_PATH } from '../common/app-settings-protocol.js';
import { AppSettingsWindowProxy, PebbleAppSettingsContribution } from './pebble-app-settings.js';
import { PebbleDeployContribution } from './pebble-deploy.js';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { SCREENSHOT_CLIPBOARD_PATH, ScreenshotActions, ScreenshotClipboard } from '../common/screenshot-protocol.js';
import { bindPebbleWindowScaling } from './pebble-window-scaling.js';
import { bindPebbleUpdates } from './pebble-update.js';
import '@theia/core/lib/electron-common/electron-api';

/** Upper bound for stopping the emulators and the watch session while the window shuts down (pebble kill measured at 1.8 s). */
const SHUTDOWN_STOP_TIMEOUT_MS = 10_000;

/** Time for clangd and its wsl.exe to end by themselves (about 20 ms when idle); `clangd.shutdown` does not wait for it. */
const CLANGD_EXIT_MS = 500;

/**
 * Stops this window's emulators when the Electron window shuts down. Theia 1.77 awaits
 * ElectronWindowService.onWillShutDown listeners after all close vetoes have passed (so a cancelled
 * exit keeps the emulator), regardless of application.confirmExit, while the backend still runs.
 * The listener gets no stop reason, so a window reload also stops the emulator; Run restarts it.
 *
 * It also stops clangd. Otherwise Theia kills the plugin host without waiting for clangd, and in some
 * closes WSL then leaves wslhost.exe behind, which keeps the project folder in use.
 * A recording of the emulator screen is saved first. A Runtime Setup that this window started is cancelled.
 * Terminals that are just starting are waited for, for a similar reason (PebbleTerminalStarts).
 */
@injectable()
class PebbleShutdownContribution implements FrontendApplicationContribution {
    @inject(WindowService) protected readonly windowService!: ElectronWindowService;
    @inject(PebbleWorkbenchService) protected readonly service!: PebbleWorkbenchService;
    @inject(PluginContributionHandler) protected readonly plugins!: PluginContributionHandler;
    @inject(CommandRegistry) protected readonly commands!: CommandRegistry;
    @inject(PebbleTerminalStarts) protected readonly terminalStarts!: PebbleTerminalStarts;
    @inject(PebbleRecorder) protected readonly recorder!: PebbleRecorder;
    @inject(RuntimeSetupController) protected readonly setup!: RuntimeSetupController;

    onStart(): void {
        // First, while the emulator still runs: what was recorded so far is saved.
        this.windowService.onWillShutDown(() => this.recorder.stop());
        this.windowService.onWillShutDown(() => this.closeWindow());
        this.windowService.onWillShutDown(() => this.stopClangd());
        this.windowService.onWillShutDown(() => this.setup.cancelOnClose());
        this.windowService.onWillShutDown(() => this.terminalStarts.close());
    }

    protected async stopClangd(): Promise<void> {
        // The handler exists only while the extension is active; running the command otherwise would start it.
        if (!this.plugins.hasCommandHandler('clangd.shutdown')) { return; }
        // Not awaited: a plugin host that does not answer must not hold up the close.
        this.commands.executeCommand('clangd.shutdown').catch(() => undefined);
        await new Promise(resolve => setTimeout(resolve, CLANGD_EXIT_MS));
    }

    /**
     * The backend stops what this window started: its operation, emulators and watch session. Those of other windows go on.
     */
    protected async closeWindow(): Promise<void> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
            this.service.closeWindow().catch(() => undefined),
            new Promise(resolve => { timer = setTimeout(resolve, SHUTDOWN_STOP_TIMEOUT_MS); }),
        ]);
        clearTimeout(timer);
    }
}

/** Top bar: the product name next to the icon (placed by CSS) instead of the centred window title, which stays the title in the taskbar. */
function createProductName(): Widget {
    const widget = new Widget();
    widget.id = 'pebble-product-name';
    widget.node.textContent = FrontendApplicationConfigProvider.get().applicationName;
    return widget;
}

export default new ContainerModule((bind, _unbind, _isBound, rebind) => {
    bindPebbleWindowScaling(bind, rebind);
    bindPebbleUpdates(bind);
    bind(ScreenshotActions).toDynamicValue(({ container }): ScreenshotActions => {
        const main = ElectronIpcConnectionProvider.createProxy<ScreenshotClipboard>(container, SCREENSHOT_CLIPBOARD_PATH);
        return {
            copyImage: file => main.copyImage(file),
            // Theia's own "reveal in File Explorer", which says nothing about a file that is gone.
            showInExplorer: async file => {
                if (!await container.get(FileService).exists(FileUri.create(file))) { throw new Error(`The file no longer exists: ${file}`); }
                window.electronTheiaCore.showItemInFolder(file);
            },
        };
    }).inSingletonScope();
    rebind(CustomTitleWidgetFactory).toConstantValue(createProductName);
    bind(PebbleShutdownContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(PebbleShutdownContribution);
    bind(AppSettingsWindowProxy).toDynamicValue(ctx => ElectronIpcConnectionProvider.createProxy(ctx.container, APP_SETTINGS_WINDOW_PATH)).inSingletonScope();
    bind(PebbleAppSettingsContribution).toSelf().inSingletonScope();
    bind(CommandContribution).toService(PebbleAppSettingsContribution);
    bind(FrontendApplicationContribution).toService(PebbleAppSettingsContribution);
    bind(PebbleDeployContribution).toSelf().inSingletonScope();
    bind(CommandContribution).toService(PebbleDeployContribution);
});
