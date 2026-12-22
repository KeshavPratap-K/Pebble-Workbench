import { ContextMenuRenderer } from '@theia/core/lib/browser';
import { GroupImpl, SubmenuImpl } from '@theia/core/lib/browser/menu/composite-menu-node';
import { CommandMenu, MenuNode } from '@theia/core/lib/common/menu';

export interface MenuItem { label: string; run: () => unknown; enabled?: boolean; toggled?: boolean; }
export interface MenuFolder { label: string; items: readonly MenuItem[]; }

const key = (i: number) => String(i).padStart(3, '0');

function node(entry: MenuItem | MenuFolder, id: string, order: string): MenuNode {
    if ('items' in entry) {
        const folder = new SubmenuImpl(id, entry.label, undefined, order);
        folder.addNode(...entry.items.map((item, i) => node(item, `${id}.${i}`, key(i))));
        return folder;
    }
    const item: CommandMenu = {
        id, sortString: order, label: entry.label, isVisible: () => true, isEnabled: () => entry.enabled ?? true, isToggled: () => entry.toggled ?? false,
        run: async () => { await entry.run(); },
    };
    return item;
}

/**
 * Opens a menu under a control whose entries depend on data, such as the extension sources; entries that never change are
 * registered instead (pebble-toolbar.tsx). Each group is separated by a line.
 */
export function openMenu(renderer: ContextMenuRenderer, target: HTMLElement, groups: ReadonlyArray<ReadonlyArray<MenuItem | MenuFolder>>): void {
    const menu = new GroupImpl('pebble-data-menu');
    menu.addNode(...groups.map((entries, g) => {
        const group = new GroupImpl(`group${g}`, key(g));
        group.addNode(...entries.map((entry, i) => node(entry, `pebble-data-menu.${g}.${i}`, key(i))));
        return group;
    }));
    const r = target.getBoundingClientRect();
    renderer.render({ menuPath: ['pebble-data-menu'], menu, anchor: { x: r.left, y: r.bottom + 4 }, context: target });
}
