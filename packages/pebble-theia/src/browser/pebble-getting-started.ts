import { inject, injectable } from '@theia/core/shared/inversify';
import * as React from '@theia/core/shared/react';
import { CommandRegistry } from '@theia/core/lib/common/command';
import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { GettingStartedContribution } from '@theia/getting-started/lib/browser/getting-started-contribution';
import { GettingStartedWidget } from '@theia/getting-started/lib/browser/getting-started-widget';
import { WalkthroughService } from '@theia/getting-started/lib/browser/walkthrough-service';
import { WalkthroughDefinition } from '@theia/getting-started/lib/common/walkthrough-types';
import { IdeChatWelcomeMessageProvider } from '@theia/ai-ide/lib/browser/ide-chat-welcome-message-provider';
import { AI_GETTING_STARTED_WALKTHROUGH_ID } from '@theia/ai-ide/lib/browser/ai-getting-started-walkthrough';
import { AI_OPEN_GETTING_STARTED_WALKTHROUGH } from '@theia/ai-ide/lib/browser/ai-getting-started-commands';

/**
 * @theia/ai-ide (kept for the GitHub Copilot choice of the AI panel) needs @theia/getting-started, which
 * brings Theia's own Welcome page. Pebble Workbench has its own: Theia's page is neither opened at start
 * nor put in the Help menu. Its commands stay, so an AI walkthrough can still open it.
 */
@injectable()
export class PebbleGettingStartedContribution extends GettingStartedContribution {
    override async onStart(): Promise<void> { /* Pebble's Welcome page is opened instead. */ }
    override registerMenus(): void { /* Help > Welcome is Pebble's. */ }
}

/**
 * Theia's "Get started with AI" walkthrough (from @theia/ai-ide) sets up Theia's own AI features. Pebble
 * Workbench sets up AI in its AI panel instead, so the walkthrough, its command and the AI Chat's button
 * for it are left out. Every other walkthrough (for example an extension's) is kept.
 */
@injectable()
export class PebbleWalkthroughService extends WalkthroughService {
    protected override registerWalkthrough(id: string, definition: WalkthroughDefinition, pluginId?: string, pluginIcon?: string): void {
        if (id !== AI_GETTING_STARTED_WALKTHROUGH_ID) {
            super.registerWalkthrough(id, definition, pluginId, pluginIcon);
        }
    }
}

@injectable()
export class PebbleIdeChatWelcomeMessageProvider extends IdeChatWelcomeMessageProvider {
    protected override renderWalkthroughAction(): React.ReactNode {
        return undefined;
    }
}

/** Removes the command once every contribution has registered its commands. */
@injectable()
export class PebbleHideAiWalkthroughCommand implements FrontendApplicationContribution {
    @inject(CommandRegistry) protected readonly commands!: CommandRegistry;
    onDidInitializeLayout(): void {
        this.commands.unregisterCommand(AI_OPEN_GETTING_STARTED_WALKTHROUGH.id);
    }
}

const PEBBLE_NEW: ReadonlyArray<[id: string, label: string]> = [
    ['pebble.newProject', 'New Pebble Project...'], ['pebble.newPackage', 'New Pebble Package...'], ['pebble.newPlugin', 'New Pebble Plugin...'],
];

/** Theia's Welcome page: New Pebble Project, Package and Plugin first under Start, and no Settings or Help sections. */
@injectable()
export class PebbleGettingStartedWidget extends GettingStartedWidget {
    protected override renderStart(): React.ReactNode {
        const start = super.renderStart();
        if (!React.isValidElement<{ children?: React.ReactNode }>(start)) { return start; }
        const [header, ...rest] = React.Children.toArray(start.props.children);
        const run = (id: string) => () => { void this.commandRegistry.executeCommand(id); };
        const pebble = PEBBLE_NEW.map(([id, label]) => React.createElement('div', { key: id, className: 'gs-action-container' },
            React.createElement('a', { role: 'button', tabIndex: 0, 'data-command': id, onClick: run(id),
                onKeyDown: (e: React.KeyboardEvent) => { if (e.key === 'Enter') { run(id)(); } } }, label)));
        return React.cloneElement(start, undefined, header, ...pebble, ...rest);
    }
    protected override renderSettings(): React.ReactNode { return undefined; }
    protected override renderHelp(): React.ReactNode { return undefined; }
}
