import { inject, injectable, interfaces } from '@theia/core/shared/inversify';
import { AbstractDialog } from '@theia/core/lib/browser/dialogs';
import { PreferenceService } from '@theia/core/lib/common/preferences/preference-service';
import { PreferenceScope } from '@theia/core/lib/common/preferences/preference-scope';
import URI from '@theia/core/lib/common/uri';
import { WorkspaceInput, WorkspaceOpenHandlerContribution, WorkspaceService } from '@theia/workspace/lib/browser/workspace-service';
import { OPEN_FOLDERS_IN_NEW_WINDOW, OpenFoldersInNewWindow } from '../common/pebble-preferences.js';

interface OpenFolderChoice { preserveWindow: boolean; remember: boolean }

/** Asks where a folder opens: this window (the primary button, also Enter) or a new one, and whether to remember it. */
export class OpenFolderDialog extends AbstractDialog<OpenFolderChoice> {
    protected preserveWindow = true;
    protected readonly remember = document.createElement('input');

    constructor(name: string) {
        super({ title: 'Open Folder' });
        this.addClass('pebble-open-folder-dialog');
        const question = document.createElement('p');
        question.textContent = `Open ${name} in this window or in a new window?`;
        const check = document.createElement('label');
        check.className = 'pebble-check';
        this.remember.type = 'checkbox';
        this.remember.className = 'pebble-open-folder-remember';
        check.append(this.remember, 'Remember my choice');
        const hint = document.createElement('p');
        hint.className = 'pebble-muted pebble-small';
        hint.textContent = 'You can change it later in Settings: Pebble › Window: Open Folders In New Window.';
        this.contentNode.append(question, check, hint);
        this.appendCloseButton('Cancel');
        this.appendChoice('New Window', false, false);
        this.acceptButton = this.appendChoice('This Window', true, true);
    }

    protected appendChoice(text: string, preserveWindow: boolean, primary: boolean): HTMLButtonElement {
        const button = this.appendButton(text, primary);
        button.dataset.choice = preserveWindow ? 'current' : 'new';
        button.addEventListener('click', () => { this.preserveWindow = preserveWindow; void this.accept(); });
        return button;
    }

    get value(): OpenFolderChoice { return { preserveWindow: this.preserveWindow, remember: this.remember.checked }; }
}

/**
 * Open Folder, Open Recent and every other open of a folder or workspace file without a stated window ask,
 * while a folder is open, whether it opens in this window or a new one (`pebble.window.openFoldersInNewWindow`,
 * like VS Code's `window.openFoldersInNewWindow`). Theia's WorkspaceService opens it.
 */
@injectable()
export class PebbleOpenFolderHandler implements WorkspaceOpenHandlerContribution {
    @inject(WorkspaceService) protected readonly workspace!: WorkspaceService;
    @inject(PreferenceService) protected readonly preferences!: PreferenceService;

    canHandle(uri: URI): boolean { return uri.scheme === 'file'; }

    async openWorkspace(uri: URI, options?: WorkspaceInput): Promise<void> {
        if (options?.preserveWindow === undefined && this.workspace.opened) {
            const preserveWindow = await this.whereToOpen(uri);
            if (preserveWindow === undefined) { return; }
            options = { ...options, preserveWindow };
        }
        return this.workspace.openWorkspace(uri, options);
    }

    /** True: this window, false: a new window, undefined: cancelled. */
    protected async whereToOpen(uri: URI): Promise<boolean | undefined> {
        const setting = this.preferences.get<OpenFoldersInNewWindow>(OPEN_FOLDERS_IN_NEW_WINDOW, 'ask');
        if (setting !== 'ask') { return setting === 'off'; }
        const choice = await new OpenFolderDialog(uri.path.base).open();
        if (!choice) { return undefined; }
        if (choice.remember) { await this.preferences.set(OPEN_FOLDERS_IN_NEW_WINDOW, choice.preserveWindow ? 'off' : 'on', PreferenceScope.User); }
        return choice.preserveWindow;
    }
}

export function bindPebbleOpenFolder(bind: interfaces.Bind): void {
    bind(PebbleOpenFolderHandler).toSelf().inSingletonScope();
    bind(WorkspaceOpenHandlerContribution).toService(PebbleOpenFolderHandler);
}
