import { inject, injectable, interfaces } from '@theia/core/shared/inversify';
import { ApplicationShell, ShellLayoutTransformer, ViewContainer, Widget } from '@theia/core/lib/browser';
import { OpenViewArguments } from '@theia/core/lib/browser/shell/view-contribution';
import { DockLayout } from '@theia/core/shared/@lumino/widgets';
import { NavigatorWidgetFactory } from '@theia/navigator/lib/browser/navigator-widget-factory';
import { FileNavigatorContribution } from '@theia/navigator/lib/browser/navigator-contribution';
import { OUTLINE_WIDGET_FACTORY_ID, OutlineViewContribution } from '@theia/outline-view/lib/browser/outline-view-contribution';
import { OutlineViewWidget } from '@theia/outline-view/lib/browser/outline-view-widget';

/** Height of the Outline section when it is first expanded, header included, CSS px: room for several symbols. */
const OUTLINE_FIRST_HEIGHT = 250;
const isOutline =(widget: unknown) => widget instanceof Widget && widget.id === OUTLINE_WIDGET_FACTORY_ID;

/**
 * The Explorer with an Outline section below Open Editors and the files, collapsed at first (as in VS Code).
 * A saved Explorer without that section comes from a layout in which the Outline was its own view; the
 * section is then added collapsed and shown, and {@link PebbleOutlineLayout} takes the old view out of the layout.
 */
@injectable()
export class PebbleNavigatorWidgetFactory extends NavigatorWidgetFactory {
    /** Set while a layout with the Outline outside the Explorer is restored. */
    outlineMoved = false;

    override async createWidget(): Promise<ViewContainer> {
        const container = await super.createWidget();
        const outline = await this.widgetManager.getOrCreateWidget(OUTLINE_WIDGET_FACTORY_ID);
        container.addWidget(outline, { order: 2, canHide: true, initiallyCollapsed: true, weight: 20 });
        // Expanded for the first time, a section would get only its minimum height (50 px).
        const part = container.getPartFor(outline);
        if (part) { part.uncollapsedSize ??= OUTLINE_FIRST_HEIGHT; }
        const restore = container.restoreState.bind(container);
        container.restoreState = state => {
            if (!state.parts.some(part => part.partId === OUTLINE_WIDGET_FACTORY_ID)) {
                this.outlineMoved = true;
                state = { ...state, parts: [...state.parts, { widget: outline, partId: OUTLINE_WIDGET_FACTORY_ID, collapsed: true, hidden: false, originalContainerId: container.id }] };
            }
            restore(state);
        };
        return container;
    }
}

/** Removes the Outline from the side panels, the editor area and the bottom panel of a layout saved before it moved into the Explorer. */
@injectable()
export class PebbleOutlineLayout implements ShellLayoutTransformer {
    @inject(PebbleNavigatorWidgetFactory) protected readonly explorer!: PebbleNavigatorWidgetFactory;

    transformLayoutOnRestore(layout: ApplicationShell.LayoutData): void {
        if (!this.explorer.outlineMoved) { return; }
        this.explorer.outlineMoved = false;
        // Activating it would expand the new section; it starts collapsed, as in a new layout.
        if (layout.activeWidgetId === OUTLINE_WIDGET_FACTORY_ID) { delete layout.activeWidgetId; }
        for (const side of [layout.leftPanel, layout.rightPanel]) {
            if (side?.items) { side.items = side.items.filter(item => !isOutline(item.widget)); }
        }
        const strip = (area: DockLayout.AreaConfig | null | undefined): void => {
            if (area?.type === 'split-area') { area.children.forEach(strip); return; }
            const index = area?.widgets.findIndex(isOutline) ?? -1;
            if (area && index >= 0) {
                area.widgets.splice(index, 1);
                area.currentIndex = Math.max(0, Math.min(area.currentIndex, area.widgets.length - 1));
            }
        };
        strip(layout.mainPanel?.main);
        strip(layout.bottomPanel?.config?.main);
    }
}

/** View > Outline and its toggle open the Explorer when needed and expand the section. A new layout gets it with the Explorer. */
@injectable()
export class PebbleOutlineContribution extends OutlineViewContribution {
    @inject(FileNavigatorContribution) protected readonly explorerView!: FileNavigatorContribution;

    override async initializeLayout(): Promise<void> { }

    override async openView(args: Partial<OpenViewArguments> = {}): Promise<OutlineViewWidget> {
        if (!this.shell.getTabBarFor(await this.widget)) { await this.explorerView.openView({ activate: false, reveal: false }); }
        return super.openView(args);
    }
}

export function bindPebbleOutline(bind: interfaces.Bind, rebind: interfaces.Rebind): void {
    bind(PebbleNavigatorWidgetFactory).toSelf().inSingletonScope();
    rebind(NavigatorWidgetFactory).toService(PebbleNavigatorWidgetFactory);
    bind(ShellLayoutTransformer).to(PebbleOutlineLayout).inSingletonScope();
    rebind(OutlineViewContribution).to(PebbleOutlineContribution).inSingletonScope();
}
