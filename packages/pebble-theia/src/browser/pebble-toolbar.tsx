import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import * as React from '@theia/core/shared/react';
import { ContextMenuRenderer } from '@theia/core/lib/browser';
import { MenuPath } from '@theia/core/lib/common/menu';
import { AbstractToolbarContribution } from '@theia/toolbar/lib/browser/abstract-toolbar-contribution';
import { ToolbarDefaults } from '@theia/toolbar/lib/browser/toolbar-defaults';
import { ToolbarController } from '@theia/toolbar/lib/browser/toolbar-controller';
import { ToolbarStorageProvider } from '@theia/toolbar/lib/browser/toolbar-storage-provider';
import { DeflatedToolbarTree, ToolbarAlignment, ToolbarItemPosition, ToolbarTreeSchema } from '@theia/toolbar/lib/browser/toolbar-interfaces';
import { PLATFORM_SPECS } from '../common/platforms.js';
import { PebbleModel } from './pebble-model.js';

export const PROJECT_TOOLBAR_ITEM_ID = 'pebble.project';
export const PLATFORM_TOOLBAR_ITEM_ID = 'pebble.platform';
export const MORE_TOOLBAR_ITEM_ID = 'pebble.more';
/** The in-app updater's item at the right end (desktop app only); it renders nothing while there is no update. */
export const UPDATE_TOOLBAR_ITEM_ID = 'pebble.update';
/** Menus opened from the toolbar; their items are registered in PebbleContribution.registerMenus. */
export const PEBBLE_PROJECT_MENU: MenuPath = ['pebble-toolbar-project'];
export const PEBBLE_MORE_MENU: MenuPath = ['pebble-toolbar-more'];
export const PEBBLE_PLATFORM_MENU: MenuPath = ['pebble-toolbar-platform'];
/** The Pebble panel's environment: terminal, switch runtime, versions. */
export const PEBBLE_ENVIRONMENT_MENU: MenuPath = ['pebble-environment'];
/** The Emulator panel's menus: the watch picker (running emulators, and what Run starts), Zoom and More. Items: pebble-emulator-contribution. */
export const PEBBLE_EMULATOR_PICKER: MenuPath = ['pebble-emulator-picker'];
export const PEBBLE_EMULATOR_ZOOM_MENU: MenuPath = ['pebble-emulator-zoom'];
export const PEBBLE_EMULATOR_MENU: MenuPath = ['pebble-emulator-menu'];

/** Opens a Theia menu under a toolbar or panel control. */
export function openToolbarMenu(renderer: ContextMenuRenderer, menuPath: MenuPath, target: HTMLElement): void {
    const r = target.getBoundingClientRect();
    renderer.render({ menuPath, anchor: { x: r.left, y: r.bottom + 4 }, context: target });
}

/** Project selection and management: shows the open project and opens the project menu. */
@injectable()
export class PebbleProjectToolbarItem extends AbstractToolbarContribution {
    id = PROJECT_TOOLBAR_ITEM_ID;
    readonly menu = PEBBLE_PROJECT_MENU;
    @inject(ContextMenuRenderer) protected readonly menus!: ContextMenuRenderer;
    @inject(PebbleModel) protected readonly model!: PebbleModel;

    @postConstruct()
    protected init(): void { this.model.onDidChange(() => this.didChangeEmitter.fire()); }

    render(): React.ReactNode {
        const { project, projectUri } = this.model;
        const name = project ? (project.displayName ?? project.name) : projectUri ? decodeURIComponent(projectUri.split('/').pop() ?? '') : 'No project';
        const title = project ? `${name} — ${project.dir}` : projectUri ? `Not a Pebble project: ${decodeURIComponent(projectUri)}` : 'Open or create a Pebble project';
        return <button className='pebble-dropdown pebble-project-button' title={title} aria-haspopup='menu' onClick={e => openToolbarMenu(this.menus, this.menu, e.currentTarget)}>
            <span className={`codicon ${project ? 'codicon-folder-opened' : 'codicon-folder'}`} />
            <span className='pebble-ellipsis'>{name}</span>
            <span className='codicon codicon-chevron-down' />
        </button>;
    }
}

/** Target watch platform for Run (shared selection with the Emulator panel). */
@injectable()
export class PebblePlatformToolbarItem extends AbstractToolbarContribution {
    id = PLATFORM_TOOLBAR_ITEM_ID;
    readonly menu = PEBBLE_PLATFORM_MENU;
    @inject(ContextMenuRenderer) protected readonly menus!: ContextMenuRenderer;
    @inject(PebbleModel) protected readonly model!: PebbleModel;

    @postConstruct()
    protected init(): void { this.model.onDidChange(() => this.didChangeEmitter.fire()); }

    render(): React.ReactNode {
        const { selectedPlatform, project, state } = this.model;
        const label = project && selectedPlatform ? `${PLATFORM_SPECS[selectedPlatform].model} (${selectedPlatform})` : 'No watch platform';
        return <button className='pebble-dropdown pebble-platform-button' title='Target watch platform for Run' aria-label={`Target watch platform: ${label}`} aria-haspopup='menu'
            disabled={!project || state.operation !== 'none'} onClick={e => openToolbarMenu(this.menus, this.menu, e.currentTarget)}>
            <span className='codicon codicon-watch' />
            <span className='pebble-ellipsis pebble-grow'>{label}</span>
            <span className='codicon codicon-chevron-down' />
        </button>;
    }
}

/** Secondary actions (Clean, runtime and emulator maintenance) in a menu instead of the toolbar. */
@injectable()
export class PebbleMoreToolbarItem extends AbstractToolbarContribution {
    id = MORE_TOOLBAR_ITEM_ID;
    readonly menu = PEBBLE_MORE_MENU;
    @inject(ContextMenuRenderer) protected readonly menus!: ContextMenuRenderer;

    render(): React.ReactNode {
        return <div className='item enabled' title='More Pebble actions'>
            <div className='codicon codicon-ellipsis action-label' role='button' tabIndex={0} aria-label='More Pebble actions' aria-haspopup='menu'
                onClick={e => openToolbarMenu(this.menus, this.menu, e.currentTarget)} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openToolbarMenu(this.menus, this.menu, e.currentTarget); } }} />
        </div>;
    }
}

/** Codicons has no hammer (its `tools` is a screwdriver and a wrench, `build` a hopper), so the glyph is in pebble-icons.css. */
const BUILD_ITEM = { id: 'pebble.build', command: 'pebble.build', icon: 'codicon pebble-hammer', tooltip: 'Build Project' };

const DEPLOY_ITEMS = [
    { id: 'pebble.exportPbw', command: 'pebble.exportPbw', icon: 'codicon codicon-desktop-download', tooltip: 'Export PBW: save the built app bundle' },
    { id: 'pebble.installOnWatch', command: 'pebble.installOnWatch', icon: 'codicon codicon-cloud-upload', tooltip: 'Install on Watch: through the phone\'s Developer Connection' },
    { id: 'pebble.installPbwFile', command: 'pebble.installPbwFile', icon: 'codicon codicon-file-zip', tooltip: 'Install PBW File: choose a .pbw and install it on the watch' },
];
const UPDATE_ITEM = { id: UPDATE_TOOLBAR_ITEM_ID, group: 'contributed' as const };
/** localStorage, for all workspaces: the ids of DEPLOY_ITEMS and UPDATE_ITEM that the user's toolbar file has had, or that the user removed. */
const KNOWN_ITEMS_KEY = 'pebble.toolbar.known';

/**
 * Theia saves the toolbar in the user's toolbar.json at the first start, so a changed default never
 * reaches existing users. Items that still have an earlier default are shown as the current one; the
 * file itself and everything the user changed stay as they are.
 */
@injectable()
export class PebbleToolbarController extends ToolbarController {
    protected override inflateItems(schema?: DeflatedToolbarTree): ToolbarTreeSchema {
        if (!schema) { return super.inflateItems(schema); }
        const items = Object.fromEntries(Object.entries(schema.items).map(([column, groups]) => [column, groups.map(group => group.map(item =>
            item.id === BUILD_ITEM.id && 'icon' in item && item.icon === 'codicon codicon-tools' ? BUILD_ITEM : item))]));
        return super.inflateItems({ items } as DeflatedToolbarTree);
    }
}

/**
 * Adds DEPLOY_ITEMS next to each other, or to Run and Stop, when the user's toolbar.json is older than they are. Only what
 * was read is completed, so the file stays as it is until the user customizes the toolbar; Theia's edits
 * use positions in this same tree. An item that was in the file once, or was removed, is not added again.
 */
@injectable()
export class PebbleToolbarStorageProvider extends ToolbarStorageProvider {
    protected override parseContent(fileContent: string): DeflatedToolbarTree | undefined {
        const tree = super.parseContent(fileContent);
        if (!tree) { return tree; }
        const saved = Object.values(tree.items).flat(2).map(item => item.id);
        this.know(saved);
        const missing = DEPLOY_ITEMS.filter(i => !this.known().includes(i.id));
        // Only a toolbar that still has our workflow buttons is ours to complete.
        const centre = tree.items[ToolbarAlignment.CENTER];
        const anchor = centre.findIndex(group => group.some(item => item.id === 'pebble.run' || item.id === 'pebble.stop'));
        for (const item of missing) {
            // After the nearest of the items before it that the toolbar still has, wherever the user put that one.
            const before = DEPLOY_ITEMS.slice(0, DEPLOY_ITEMS.indexOf(item)).reverse().map(i => i.id);
            const beside = before.map(id => Object.values(tree.items).flat().find(group => group.some(i => i.id === id))).find(group => !!group);
            const at = beside?.findIndex(i => i.id === before.find(id => beside.some(b => b.id === id)));
            if (beside) { beside.splice(at! + 1, 0, item); } else if (anchor >= 0) { centre.splice(anchor + 1, 0, [item]); }
        }
        // The update item goes at the right end, in the last group (no separator of its own).
        if (!this.known().includes(UPDATE_ITEM.id)) {
            const right = tree.items[ToolbarAlignment.RIGHT] ??= [];
            if (right.length) { right[right.length - 1].push(UPDATE_ITEM); } else { right.push([UPDATE_ITEM]); }
        }
        return tree;
    }

    override removeItem(position: ToolbarItemPosition): Promise<boolean> {
        const removed = this.toolbarItems?.items[position.alignment]?.[position.groupIndex]?.[position.itemIndex]?.id;
        if (removed) { this.know([removed]); }
        return super.removeItem(position);
    }

    protected known(): string[] {
        try { return JSON.parse(localStorage.getItem(KNOWN_ITEMS_KEY) ?? '[]') as string[]; } catch { return []; }
    }

    protected know(ids: string[]): void {
        const known = this.known(), added = [...DEPLOY_ITEMS.map(i => i.id), UPDATE_ITEM.id].filter(id => ids.includes(id) && !known.includes(id));
        if (added.length) { localStorage.setItem(KNOWN_ITEMS_KEY, JSON.stringify([...known, ...added])); }
    }
}

/**
 * Default main toolbar (Theia's documented override point; users can still customize it in
 * toolbar.json). Left: editor navigation, the project, then Save All / Undo / Redo. Centre: platform,
 * Build, Run / Stop, Export PBW / Install on Watch / Install PBW File, More. Right: Command Palette.
 */
export function pebbleToolbarDefaults(): DeflatedToolbarTree {
    const theia = ToolbarDefaults();
    return {
        items: {
            [ToolbarAlignment.LEFT]: [theia.items[ToolbarAlignment.LEFT][0], [{ id: PROJECT_TOOLBAR_ITEM_ID, group: 'contributed' }], [
                { id: 'core.saveAll', command: 'core.saveAll', icon: 'codicon codicon-save-all', tooltip: 'Save All' },
                { id: 'core.undo', command: 'core.undo', icon: 'codicon codicon-discard', tooltip: 'Undo' },
                { id: 'core.redo', command: 'core.redo', icon: 'codicon codicon-redo', tooltip: 'Redo' },
            ]],
            [ToolbarAlignment.CENTER]: [
                [{ id: PLATFORM_TOOLBAR_ITEM_ID, group: 'contributed' }],
                [
                    BUILD_ITEM,
                ],
                [
                    { id: 'pebble.run', command: 'pebble.run', icon: 'codicon codicon-play', tooltip: 'Run in Emulator' },
                    { id: 'pebble.stop', command: 'pebble.stop', icon: 'codicon codicon-debug-stop', tooltip: 'Stop' },
                ],
                DEPLOY_ITEMS,
                [{ id: MORE_TOOLBAR_ITEM_ID, group: 'contributed' }],
            ],
            [ToolbarAlignment.RIGHT]: theia.items[ToolbarAlignment.RIGHT].map((group, i, all) => i === all.length - 1 ? [...group, UPDATE_ITEM] : group),
        },
    };
}
