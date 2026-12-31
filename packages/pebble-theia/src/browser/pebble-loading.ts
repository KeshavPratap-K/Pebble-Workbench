import { inject, injectable, interfaces } from '@theia/core/shared/inversify';
import URI from '@theia/core/lib/common/uri';
import { ApplicationShell, BaseWidget, FrontendApplicationContribution, LabelProvider, StorageService, WidgetManager } from '@theia/core/lib/browser';
import { FrontendApplicationStateService } from '@theia/core/lib/browser/frontend-application-state';
import { CompositeTreeNode, TreeNode } from '@theia/core/lib/browser/tree';
import { EditorWidget } from '@theia/editor/lib/browser/editor-widget';
import { EditorWidgetFactory } from '@theia/editor/lib/browser/editor-widget-factory';
import { EditorPreviewWidgetFactory } from '@theia/editor-preview/lib/browser/editor-preview-widget-factory';
import { FILE_NAVIGATOR_ID } from '@theia/navigator/lib/browser/navigator-widget';
import { EXPLORER_VIEW_CONTAINER_ID } from '@theia/navigator/lib/browser/navigator-widget-factory';
import { WorkspaceService } from '@theia/workspace/lib/browser/workspace-service';
import { activityBarWidth } from './pebble-app-shell.js';
import { DEFAULT_RIGHT_PANEL_WIDTH } from './pebble-shell.js';

/*
 * Skeleton placeholders while content really is loading. Three places, each tied to Theia's own pending state:
 * - Startup: Theia's `.theia-preload` cover (removed by Theia when the layout is ready) shows the regions that
 *   were visible when this workspace's window was last closed, instead of a spinner.
 * - Explorer: a folder that Theia marks busy and that has no children yet shows rows under it.
 * - Editor: a file whose model takes a while gets a temporary tab in the main area.
 * Nothing here touches editor models, files or the stored layout.
 */

/** Loads shorter than this show no editor placeholder, so fast opens do not flash. */
const DELAY_MS = 150;
const GEOMETRY_KEY = 'pebble.startup-geometry';

type Kind = 'bar' | 'activity' | 'tabs' | 'tree' | 'editor' | 'panel';
/** A region in fractions of the window. */
interface Region { kind: Kind; x: number; y: number; w: number; h: number; tabs?: number }
interface Geometry { top: number; regions: Region[] }

/** `count` placeholder rows with varying widths; decorative only. */
function rows(parent: HTMLElement, count: number, kind: Kind): void {
    const widths = [62, 44, 73, 35, 55, 80, 28, 66];
    const indents = kind === 'editor' ? [0, 0, 1, 2, 2, 1, 1, 0] : kind === 'tree' ? [0, 1, 1, 2, 2, 1, 0, 0] : [0];
    for (let i = 0; i < count; i++) {
        const row = parent.appendChild(document.createElement('div'));
        row.className = 'pebble-skeleton-row';
        row.style.setProperty('--indent', String(indents[i % indents.length]));
        row.appendChild(document.createElement('i')).style.width = `${widths[i % widths.length]}%`;
    }
}

function skeleton(kind: Kind, height: number, tabs = 0): HTMLElement {
    const node = document.createElement('div');
    node.className = `pebble-skeleton pebble-skeleton-${kind}`;
    node.setAttribute('aria-hidden', 'true');
    if (kind === 'tabs') { rows(node, Math.min(tabs, 8), kind); }
    else if (kind === 'activity') { rows(node, 5, kind); }
    else if (kind === 'editor') { rows(node, Math.min(Math.floor((height - 12) / 19), 24), kind); }
    else if (kind === 'tree') { rows(node, Math.min(Math.floor((height - 40) / 22), 14), kind); }
    else if (kind === 'panel') { rows(node, Math.min(Math.floor((height - 40) / 22), 7), kind); }
    return node;
}

/** The temporary tab of a file that is still loading. It is not a managed widget, so Theia never stores it. */
class LoadingEditorWidget extends BaseWidget {
    constructor(uri: URI, name: string, icon: string) {
        super();
        this.id = `pebble-loading:${uri.toString()}`;
        this.title.label = name;
        this.title.caption = `Loading ${uri.path.fsPath()}`;
        this.title.iconClass = `${icon} file-icon`;
        this.title.closable = false;
        this.addClass('pebble-loading-editor');
        this.node.setAttribute('role', 'status');
        this.node.setAttribute('aria-label', `Loading ${name}`);
        this.node.appendChild(skeleton('editor', 480));
    }
}

@injectable()
export class PebbleLoadingContribution implements FrontendApplicationContribution {
    @inject(ApplicationShell) protected readonly shell!: ApplicationShell;
    @inject(StorageService) protected readonly storage!: StorageService;
    @inject(WorkspaceService) protected readonly workspace!: WorkspaceService;
    @inject(WidgetManager) protected readonly widgets!: WidgetManager;
    @inject(LabelProvider) protected readonly labels!: LabelProvider;
    @inject(FrontendApplicationStateService) protected readonly appState!: FrontendApplicationStateService;
    @inject(EditorWidgetFactory) protected readonly editorFactory!: EditorWidgetFactory;
    @inject(EditorPreviewWidgetFactory) protected readonly previewFactory!: EditorPreviewWidgetFactory;

    initialize(): void {
        // Editors open through the preview factory; the plain one serves the other callers.
        for (const factory of [this.editorFactory, this.previewFactory]) { this.showLoadingTabs(factory as unknown as EditorCreation); }
        this.widgets.onDidCreateWidget(({ factoryId, widget }) => {
            if (factoryId === FILE_NAVIGATOR_ID) { this.markLoadingFolders(widget as unknown as TreeRows); }
        });
        // Not awaited: the cover must not delay startup.
        this.drawStartupCover().catch(e => console.warn('No startup skeleton', e));
    }

    /** Files with a loading tab: Theia can create the same file twice at once. */
    protected readonly loadingTabs = new Set<string>();

    protected showLoadingTabs(factory: EditorCreation): void {
        const createEditor = factory.createEditor.bind(factory);
        factory.createEditor = async (uri, options) => {
            // During layout restoration the startup cover stands in for the editors.
            if (this.appState.state !== 'ready') { return createEditor(uri, options); }
            let placeholder: LoadingEditorWidget | undefined;
            const key = uri.toString();
            const timer = setTimeout(async () => {
                if (this.loadingTabs.has(key)) { return; }
                this.loadingTabs.add(key);
                const widget = placeholder = new LoadingEditorWidget(uri, this.labels.getName(uri), this.labels.getIcon(uri));
                widget.disposed.connect(() => this.loadingTabs.delete(key));
                await this.shell.addWidget(widget, { area: 'main' });
                if (!widget.isDisposed) { await this.shell.revealWidget(widget.id); }
            }, DELAY_MS);
            try {
                const editor = await createEditor(uri, options);
                // Removed after the opener added the editor beside it, so the same group stays in front.
                setTimeout(() => placeholder?.dispose(), 50);
                return editor;
            } catch (e) {
                placeholder?.dispose();
                throw e;
            } finally {
                clearTimeout(timer);
            }
        };
    }

    /** Theia calls this when the window unloads after a completed startup. */
    onStop(): void {
        this.storage.setData(GEOMETRY_KEY, this.measure()).catch(e => console.warn('Could not store the window geometry', e));
    }

    /** The busy state is Theia's (set when listing a folder takes long); a refresh of listed children keeps them. */
    protected markLoadingFolders(tree: TreeRows): void {
        const classNames = tree.createNodeClassNames.bind(tree);
        tree.createNodeClassNames = (node, props) => node.busy && CompositeTreeNode.is(node) && node.children.length === 0
            ? [...classNames(node, props), 'pebble-loading-children']
            : classNames(node, props);
    }

    protected async drawStartupCover(): Promise<void> {
        const [layout, perspectives, stored] = await Promise.all([
            this.storage.getData('layout'), this.storage.getData('perspective-layouts'), this.storage.getData<Geometry>(GEOMETRY_KEY),
        ]);
        const cover = document.querySelector<HTMLElement>('.theia-preload');
        // A saved layout without remembered geometry stays neutral rather than showing the default one.
        const geometry = layout || perspectives ? stored : this.defaultGeometry();
        if (!cover || !geometry?.regions) { return; }
        cover.classList.add('pebble-startup');
        cover.style.top = `${geometry.top}px`;
        cover.setAttribute('role', 'status');
        cover.setAttribute('aria-label', 'Loading the workbench');
        const stage = cover.appendChild(document.createElement('div'));
        stage.className = 'pebble-startup-stage';
        for (const region of geometry.regions) {
            const node = stage.appendChild(skeleton(region.kind, region.h * window.innerHeight, region.tabs));
            Object.assign(node.style, { left: `${region.x * 100}%`, top: `${region.y * 100}%`, width: `${region.w * 100}%`, height: `${region.h * 100}%` });
        }
    }

    /** The first layout (see PebbleShellContribution): Explorer on the left when a folder is open, the Pebble views on the right, no editor and no bottom panel. */
    protected defaultGeometry(): Geometry {
        // Measured on the first layout; the panels have an 8 px gap above and below.
        const width = window.innerWidth, height = window.innerHeight;
        const top = 36, toolbar = 44, status = 36, activity = activityBarWidth(), gap = 8;
        const explorer = Math.max(220, Math.round(width * 0.191) - activity);
        const region = (kind: Kind, x: number, y: number, w: number, h: number): Region => ({ kind, x: x / width, y: y / height, w: w / width, h: h / height });
        const body = top + toolbar, panel = body + gap, panelHeight = height - panel - status - gap;
        const panelWidth = DEFAULT_RIGHT_PANEL_WIDTH, right = width - (panelWidth - gap);
        return {
            top,
            regions: [
                region('bar', 0, top, width, toolbar),
                region('activity', 0, body, activity, height - body - status),
                ...(this.workspace.opened ? [region('tree', activity, panel, explorer, panelHeight)] : []),
                region('panel', right, panel, panelWidth - gap - activity, panelHeight),
                region('activity', width - activity, panel, activity, panelHeight),
                region('bar', 0, height - status, width, status),
            ],
        };
    }

    /** Where the visible regions are now; hidden and collapsed panels are left out. */
    protected measure(): Geometry {
        const regions: Region[] = [];
        // `header` is an element whose top the region starts at: a side or bottom panel's widget lies below its header.
        const add = (kind: Kind, node: Element | null, tabs?: number, header?: Element | null): void => {
            const r = node?.getBoundingClientRect();
            if (r && r.width > 1 && r.height > 1) {
                const top = header?.getBoundingClientRect().top ?? r.top;
                regions.push({ kind, x: r.left / window.innerWidth, y: top / window.innerHeight, w: r.width / window.innerWidth, h: (r.bottom - top) / window.innerHeight, tabs });
            }
        };
        const kindOf = (widget: object & { id: string }): Kind => widget instanceof EditorWidget ? 'editor' : widget.id === EXPLORER_VIEW_CONTAINER_ID ? 'tree' : 'panel';
        add('bar', document.getElementById('main-toolbar'));
        document.querySelectorAll('.theia-app-sidebar-container').forEach(n => add('activity', n));
        for (const area of ['left', 'right', 'bottom'] as const) {
            this.shell.getWidgets(area).filter(w => w.isVisible).forEach(w => add(kindOf(w), w.node, undefined, document.getElementById(`theia-${area}-content-panel`)));
        }
        for (const tabBar of this.shell.mainPanel.tabBars()) {
            const current = tabBar.currentTitle?.owner;
            if (current) {
                add('tabs', tabBar.node, tabBar.titles.length);
                add(kindOf(current), current.node);
            }
        }
        add('bar', document.getElementById('theia-statusBar'));
        return { top: Math.round(document.getElementById('theia-top-panel')?.getBoundingClientRect().bottom ?? 0), regions };
    }
}

/* The two upstream methods that are wrapped on their instances; TypeScript hides them. */
interface EditorCreation {
    createEditor(uri: URI, options?: unknown): Promise<EditorWidget>;
}

interface TreeRows {
    createNodeClassNames(node: TreeNode, props: unknown): string[];
}

export function bindPebbleLoading(bind: interfaces.Bind): void {
    bind(PebbleLoadingContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(PebbleLoadingContribution);
}
