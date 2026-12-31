import { inject, injectable, interfaces } from '@theia/core/shared/inversify';
import * as React from '@theia/core/shared/react';
import { BoxPanel, DockPanelRenderer, Layout, Panel, SidePanelHandler, TheiaSplitPanel, Widget } from '@theia/core/lib/browser';
import { AdditionalViewsMenuPath, AdditionalViewsMenuWidget, AdditionalViewsMenuWidgetFactory } from '@theia/core/lib/browser/shell/additional-views-menu-widget';
import { TheiaDockPanel } from '@theia/core/lib/browser/shell/theia-dock-panel';
import { SidebarBottomMenuWidget } from '@theia/core/lib/browser/shell/sidebar-bottom-menu-widget';
import { SidebarMenuItem, SidebarMenuWidget } from '@theia/core/lib/browser/shell/sidebar-menu-widget';
import { StatusBarViewModel } from '@theia/core/lib/browser/status-bar/status-bar-view-model';
import { StatusBarEntry } from '@theia/core/lib/browser/status-bar/status-bar-types';
import { MenuPath } from '@theia/core/lib/common/menu';
import { PreferenceContribution } from '@theia/core/lib/common/preferences/preference-schema';
import { PreferenceService } from '@theia/core/lib/common/preferences/preference-service';
import { ApplicationShellWithToolbarOverride } from '@theia/toolbar/lib/browser/application-shell-with-toolbar-override';
import { STATUS_BAR_HIDDEN, pebblePreferenceSchema } from '../common/pebble-preferences.js';

/** Gap between the tool windows, editor and bottom panel, CSS px (the split handles live in it). */
const GAP = 8;

/** Width of an activity bar; the CSS variable (pebble-tokens.css) is the only place that sets it. */
export const activityBarWidth = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--theia-private-sidebar-tab-width')) || 0;

/**
 * The left side panel without its activity bar: the shell places the bar beside all panels, so the bottom
 * panel can reach under the side panel. Sizes still include the bar, as Theia's do, so that saved layouts
 * stay valid in both directions.
 */
@injectable()
export class PebbleSidePanelHandler extends SidePanelHandler {
    /** Only on the left. */
    activityBar?: Panel;

    protected override createContainer(): Panel {
        const container = super.createContainer();
        if (this.side === 'left') {
            this.activityBar = container.widgets[0] as Panel;
            this.activityBar.parent = null;
        }
        return container;
    }

    override refresh(): void {
        super.refresh();
        // For the icon before a view's title (pebble-shell.css).
        this.toolBar.node.dataset.view = this.tabBar.currentTitle?.owner.id ?? '';
        if (this.activityBar) {
            // Theia hides the container only without any view; its bar is what stays visible when collapsed.
            this.activityBar.setHidden(this.container.isHidden);
            this.container.setHidden(this.dockPanel.isHidden);
        }
    }

    /** Without any view Theia shows the empty panel directly, as a target for a dragged one. */
    override expand(id?: string): Widget | undefined {
        const widget = super.expand(id);
        if (this.activityBar && !this.container.isHidden) { this.activityBar.show(); }
        return widget;
    }

    protected override getPanelSize(): number | undefined {
        const size = super.getPanelSize();
        return size !== undefined && this.activityBar ? size + activityBarWidth() : size;
    }

    protected override setPanelSize(size: number): Promise<void> {
        return super.setPanelSize(this.activityBar ? Math.max(100, size - activityBarWidth()) : size);
    }

    protected override getDefaultPanelSize(): number | undefined {
        return this.activityBar ? Math.max(activityBarWidth() + 220, window.innerWidth * this.options.initialSizeRatio) : super.getDefaultPanelSize();
    }
}

/**
 * The bottom panel spans the left side panel and the editor; the activity bar and the right panel keep the
 * full height. Only the nesting of Theia's split panels differs:
 * [activity bar | [[left panel | editor] / bottom panel] | right panel].
 */
@injectable()
export class PebbleApplicationShell extends ApplicationShellWithToolbarOverride {
    /** As Theia's `mainPanelRenderer`; for the New Terminal button of its tab bars. */
    bottomPanelRenderer!: DockPanelRenderer;

    protected override createBottomPanel(): TheiaDockPanel {
        const create = this.dockPanelRendererFactory;
        this.dockPanelRendererFactory = () => this.bottomPanelRenderer = create();
        try { return super.createBottomPanel(); } finally { this.dockPanelRendererFactory = create; }
    }

    protected override createLayout(): Layout {
        const split = (id: string, widgets: Widget[], stretch: number[], orientation: 'horizontal' | 'vertical') => {
            const panel = new TheiaSplitPanel({ layout: this.createSplitLayout(widgets, stretch, { orientation, spacing: GAP }) });
            panel.id = id;
            return panel;
        };
        const upper = split('pebble-upper-split-panel', [this.leftPanelHandler.container, this.mainPanel], [0, 1], 'horizontal');
        const middle = split('theia-bottom-split-panel', [upper, this.bottomPanel], [1, 0], 'vertical');
        const panels = split('theia-left-right-split-panel', [middle, this.rightPanelHandler.container], [1, 0], 'horizontal');
        const { activityBar } = this.leftPanelHandler as PebbleSidePanelHandler;
        const body = new BoxPanel({ layout: this.createBoxLayout([activityBar!, panels], [0, 1], { direction: 'left-to-right', spacing: 0 }) });
        body.id = 'pebble-shell-body';
        return this.createBoxLayout([this.topPanel, this.toolbar, body, this.statusBar], [0, 0, 1, 0], { direction: 'top-to-bottom', spacing: 0 });
    }
}

/** Labels of the activity bar's menus where Theia's title does not say what the button is for. */
const MENU_LABELS: Record<string, string> = { 'settings-menu': 'Settings', [AdditionalViewsMenuWidget.ID]: 'More' };

/** Theia's menu button (icon only, mouse only) with the label of the activity bar, as a real button for the keyboard and screen readers. */
function labelled(element: React.ReactNode, { menu }: SidebarMenuItem): React.ReactNode {
    const item = element as React.ReactElement<React.HTMLAttributes<HTMLElement>>, label = MENU_LABELS[menu.id] ?? menu.title;
    return React.cloneElement(item, {
        role: 'button', tabIndex: 0, 'aria-label': label, 'aria-haspopup': 'menu',
        onKeyDown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.currentTarget.click(); } },
    }, item.props.children, <span key='label' className='pebble-bar-label'>{label}</span>);
}
@injectable()
class PebbleSidebarMenuWidget extends SidebarMenuWidget {
    protected override renderItem(item: SidebarMenuItem): React.ReactNode { return labelled(super.renderItem(item), item); }
}
@injectable()
class PebbleSidebarBottomMenuWidget extends SidebarBottomMenuWidget {
    protected override renderItem(item: SidebarMenuItem): React.ReactNode { return labelled(super.renderItem(item), item); }
}
@injectable()
class PebbleAdditionalViewsMenuWidget extends AdditionalViewsMenuWidget {
    protected override renderItem(item: SidebarMenuItem): React.ReactNode { return labelled(super.renderItem(item), item); }
}

/** Positions that differ from the contributing extension's: Problems after the language server, indentation before the encoding. */
const PRIORITIES: Record<string, number> = { 'problem-marker-status': -10, 'editor-status-tabbing-config': 12 };

/**
 * Shows fewer status bar items: those in the `pebble.statusBar.hidden` setting are left out (their commands
 * stay), and the Problems counts appear only while there are problems.
 */
@injectable()
export class PebbleStatusBarViewModel extends StatusBarViewModel {
    @inject(PreferenceService) protected readonly preferences!: PreferenceService;

    override set(id: string, entry: StatusBarEntry): void {
        super.set(id, id in PRIORITIES ? { ...entry, priority: PRIORITIES[id] } : entry);
    }

    override *getEntries(list: Parameters<StatusBarViewModel['getEntries']>[0]): ReturnType<StatusBarViewModel['getEntries']> {
        const hidden = this.preferences.get<string[]>(STATUS_BAR_HIDDEN, []);
        for (const item of super.getEntries(list)) {
            if (!hidden.includes(item.id) && !(item.id === 'problem-marker-status' && !/[1-9]/.test(item.entry.text))) { yield item; }
        }
    }

    refresh(): void { this.onDidChangeEmitter.fire(); }
}

export function bindPebbleAppShell(bind: interfaces.Bind, rebind: interfaces.Rebind): void {
    rebind(SidePanelHandler).to(PebbleSidePanelHandler);
    rebind(ApplicationShellWithToolbarOverride).to(PebbleApplicationShell).inSingletonScope();
    rebind(SidebarMenuWidget).to(PebbleSidebarMenuWidget);
    rebind(SidebarBottomMenuWidget).to(PebbleSidebarBottomMenuWidget);
    rebind(AdditionalViewsMenuWidgetFactory).toFactory(ctx => (side: 'left' | 'right') => {
        const child = ctx.container.createChild();
        child.bind<MenuPath>(AdditionalViewsMenuPath).toConstantValue(['additional_views_menu', side]);
        return child.resolve(PebbleAdditionalViewsMenuWidget);
    });
    bind(PebbleStatusBarViewModel).toSelf().inSingletonScope();
    rebind(StatusBarViewModel).toService(PebbleStatusBarViewModel);
    bind(PreferenceContribution).toConstantValue({ schema: pebblePreferenceSchema });
}
