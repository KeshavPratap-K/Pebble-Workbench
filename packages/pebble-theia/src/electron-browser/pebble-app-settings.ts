import { inject, injectable } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution, StorageService } from '@theia/core/lib/browser';
import { ColorApplicationContribution } from '@theia/core/lib/browser/color-application-contribution';
import { CommandContribution, CommandRegistry } from '@theia/core/lib/common/command';
import { MessageService } from '@theia/core/lib/common/message-service';
import { OperationResult, PebbleWorkbenchService } from '../common/pebble-runtime-protocol.js';
import { AppSettingsTheme, AppSettingsWindow, WindowBounds } from '../common/app-settings-protocol.js';
import { PebbleCommands } from '../browser/pebble-contribution.js';
import { PebbleModel } from '../browser/pebble-model.js';

export const AppSettingsWindowProxy = Symbol('AppSettingsWindowProxy');
const BOUNDS_KEY = 'pebble-app-settings-window';

/**
 * Pebble: App / Watchface Settings. Connects the two halves: the backend asks the running app for its
 * page and takes the answer; the Electron main process shows the page. The window closes when the
 * backend drops the session (state.configSession), and the backend refuses answers to a dropped one.
 */
@injectable()
export class PebbleAppSettingsContribution implements CommandContribution, FrontendApplicationContribution {
    @inject(PebbleWorkbenchService) protected readonly service!: PebbleWorkbenchService;
    @inject(AppSettingsWindowProxy) protected readonly window!: AppSettingsWindow;
    @inject(PebbleModel) protected readonly model!: PebbleModel;
    @inject(StorageService) protected readonly storage!: StorageService;
    @inject(MessageService) protected readonly messages!: MessageService;
    @inject(ColorApplicationContribution) protected readonly colors!: ColorApplicationContribution;

    protected openId: string | undefined;

    onStart(): void {
        this.model.onDidChange(() => {
            if (this.openId && this.model.state.configSession !== this.openId) {
                void this.window.close(this.openId);
                this.openId = undefined;
            }
        });
        this.colors.onDidChange(() => { if (this.openId) { void this.window.setTheme(this.theme()); } });
    }

    registerCommands(commands: CommandRegistry): void {
        commands.registerCommand(PebbleCommands.APP_SETTINGS, {
            execute: () => this.open(),
            // Also when there is no page: choosing it says why.
            isEnabled: () => !this.model.appSettingsOpening,
        });
    }

    protected async open(): Promise<void> {
        if (this.model.appSettingsOpening || await this.window.focus()) { return; }
        const reason = this.model.appSettingsUnavailable;
        if (reason) { void this.messages.info(`App / Watchface Settings: ${reason}`); return; }
        this.setOpening(true);
        try {
            const opened = await this.service.openAppConfig();
            const page = opened.config;
            if (!page) { this.report(opened); return; }
            const bounds = await this.storage.getData<WindowBounds>(BOUNDS_KEY);
            // The session may have ended in the meantime.
            if (this.model.state.configSession !== page.id) { return; }
            this.openId = page.id;
            const closed = this.window.open(page, this.theme(), bounds);
            this.setOpening(false);
            const result = await closed.catch(e => { void this.messages.error(`The settings window failed: ${(e as Error).message}`); return undefined; });
            if (this.openId === page.id) { this.openId = undefined; }
            if (result) { await this.storage.setData(BOUNDS_KEY, result.bounds); }
            const sent = await this.service.closeAppConfig(page.id, result?.response);
            this.report(sent);
            if (sent.ok && result?.response) { void this.messages.info(`Settings sent to ${page.app.name}.`, { timeout: 4000 }); }
        } catch (e) {
            void this.messages.error(`App / Watchface Settings could not be opened. ${(e as Error).message}`);
        } finally {
            this.setOpening(false);
        }
    }

    protected setOpening(opening: boolean): void {
        this.model.appSettingsOpening = opening;
        this.model.fire();
    }

    protected report(result: OperationResult): void {
        result.diagnostics.forEach(d => this.messages.error(d.action ? `${d.message} ${d.action}` : d.message));
    }

    protected theme(): AppSettingsTheme {
        const style = getComputedStyle(document.body);
        const color = (name: string) => style.getPropertyValue(name).trim();
        return {
            background: color('--theia-titleBar-activeBackground'), foreground: color('--theia-titleBar-activeForeground'),
            muted: color('--pebble-muted'), border: color('--pebble-border'), accent: color('--pebble-accent'),
            button: color('--pebble-control'), buttonText: color('--theia-secondaryButton-foreground'),
        };
    }
}
