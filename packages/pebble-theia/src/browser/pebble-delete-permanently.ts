import { inject, injectable, interfaces } from '@theia/core/shared/inversify';
import { KeybindingContribution, KeybindingRegistry, LabelProvider } from '@theia/core/lib/browser';
import { Command, CommandContribution, CommandRegistry } from '@theia/core/lib/common/command';
import { MessageService } from '@theia/core/lib/common/message-service';
import { isOSX, isWindows } from '@theia/core/lib/common/os';
import { SelectionService } from '@theia/core/lib/common/selection-service';
import URI from '@theia/core/lib/common/uri';
import { FileDeleteOptions } from '@theia/filesystem/lib/common/files';
import { UriAwareCommandHandler } from '@theia/core/lib/common/uri-command-handler';
import { WorkspaceCommands } from '@theia/workspace/lib/browser/workspace-commands';
import { WorkspaceDeleteHandler } from '@theia/workspace/lib/browser/workspace-delete-handler';
import { deleteQuestion } from '@pebble-workbench/core/lib/delete-question';
import { confirmAction } from './pebble-dialog.js';

export const DELETE_PERMANENTLY: Command = { id: 'pebble.file.deletePermanently', category: WorkspaceCommands.FILE_DELETE.category, label: 'Delete Permanently' };

/**
 * Delete. Theia closes the editors first, does not wait for a permanent deletion and only logs a failure.
 * Here a failure shows a message, and a file that is still there keeps its editor and unsaved text.
 */
@injectable()
export class PebbleDeleteHandler extends WorkspaceDeleteHandler {
    @inject(MessageService) protected readonly messages!: MessageService;

    @inject(LabelProvider) protected readonly labels!: LabelProvider;

    protected async ask(uris: URI[], trash: boolean): Promise<boolean> {
        const one = uris.length === 1;
        const items = await Promise.all(uris.map(async uri => {
            const stat = await this.fileService.resolve(uri).catch(() => undefined);
            // Of a link only the link is deleted, not what is in its folder.
            return { name: one ? uri.path.base : this.labels.getLongName(uri), folder: stat?.isDirectory && !stat.isSymbolicLink };
        }));
        const bin = isWindows ? 'Recycle Bin' : isOSX ? 'Trash' : 'trash';
        const question = deleteQuestion(items, this.getDirty(uris).map(uri => uri.path.base), bin, trash);
        return confirmAction(trash ? { title: 'Delete', ...question, icon: 'trash', ok: `Move to ${bin}` }
            : { title: 'Delete Permanently', ...question, danger: true, ok: 'Delete permanently' });
    }

    protected override confirm(uris: URI[], options: FileDeleteOptions): Promise<boolean> { return this.ask(uris, !!options.useTrash); }

    protected override confirmDeletePermanently(uri: URI): Promise<boolean> {
        return confirmAction({
            title: 'Delete Permanently', question: `Delete ${uri.path.base} permanently?`, danger: true, ok: 'Delete permanently',
            text: ['It could not be moved to the trash.', 'The setting "files.enableTrash" turns the trash off.'],
        });
    }

    protected override async delete(uri: URI, options: FileDeleteOptions): Promise<void> {
        try {
            await (options.useTrash ? this.moveFileToTrash(uri, options) : this.deleteFilePermanently(uri, options));
            // When the trash fails, the user can choose to keep the file.
            if (!await this.fileService.exists(uri)) { await this.closeWithoutSaving(uri); }
        } catch (e) {
            void this.messages.error(`Could not delete ${uri.path.base}: ${(e as Error).message.replace(/^Error: /, '')}`);
        }
    }

    protected override async deleteFilePermanently(uri: URI, options: FileDeleteOptions): Promise<void> {
        await this.fileService.delete(uri, { ...options, useTrash: false });
    }
}

/** Deletes the files selected in the Explorer without the trash, like Shift+Delete in VS Code. Theia has only Delete. */
@injectable()
export class PebbleDeletePermanently extends PebbleDeleteHandler implements CommandContribution, KeybindingContribution {
    @inject(SelectionService) protected readonly selection!: SelectionService;

    registerCommands(commands: CommandRegistry): void {
        commands.registerCommand(DELETE_PERMANENTLY, UriAwareCommandHandler.MultiSelect(this.selection, this));
    }

    registerKeybindings(keybindings: KeybindingRegistry): void {
        keybindings.registerKeybinding({
            command: DELETE_PERMANENTLY.id,
            keybinding: isOSX ? 'cmd+alt+backspace' : 'shift+del',
            when: 'filesExplorerFocus && !inputFocus',
        });
    }

    override async execute(uris: URI[]): Promise<void> {
        const distinct = URI.getDistinctParents(uris);
        if (await this.ask(distinct, false)) {
            await Promise.all(distinct.map(uri => this.delete(uri, { recursive: true, useTrash: false })));
        }
    }
}

export function bindPebbleDeletePermanently(bind: interfaces.Bind, rebind: interfaces.Rebind): void {
    rebind(WorkspaceDeleteHandler).to(PebbleDeleteHandler).inSingletonScope();
    bind(PebbleDeletePermanently).toSelf().inSingletonScope();
    bind(CommandContribution).toService(PebbleDeletePermanently);
    bind(KeybindingContribution).toService(PebbleDeletePermanently);
}
