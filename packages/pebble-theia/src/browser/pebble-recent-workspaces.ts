import { injectable, interfaces, postConstruct } from '@theia/core/shared/inversify';
import { QuickInputService, QuickPickItem, QuickPickSeparator } from '@theia/core/lib/browser';
import { QuickOpenWorkspace } from '@theia/workspace/lib/browser/quick-open-workspace';

/** A long path loses its middle, so that the drive and the folders next to the project stay visible. */
const shorten = (path?: string) => path && path.length > 62 ? `${path.slice(0, 16)}…${path.slice(-45)}` : path;

/**
 * Theia's recent workspaces picker with the path on its own line (Monaco's two-line row), so the name stays
 * readable and the path has the picker's whole width. Search (by name), keys, removal and opening are Theia's.
 */
@injectable()
class PebbleQuickOpenWorkspace extends QuickOpenWorkspace {
    @postConstruct()
    protected twoLineRows(): void {
        const picker = this.quickInputService;
        if (!picker) { return; }
        Object.assign(this, {
            quickInputService: {
                showQuickPick: (items: (QuickPickItem | QuickPickSeparator)[], options: object) => picker.showQuickPick(
                    items.map(item => QuickPickSeparator.is(item) ? item : Object.assign(item, { detail: shorten(item.description), description: undefined })), options),
            } as unknown as QuickInputService,
        });
    }
}

export function bindPebbleRecentWorkspaces(rebind: interfaces.Rebind): void {
    rebind(QuickOpenWorkspace).to(PebbleQuickOpenWorkspace).inSingletonScope();
}
