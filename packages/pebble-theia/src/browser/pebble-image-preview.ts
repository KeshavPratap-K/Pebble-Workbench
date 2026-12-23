import { injectable, interfaces, postConstruct } from '@theia/core/shared/inversify';
import { CustomEditorWidget } from '@theia/plugin-ext/lib/main/browser/custom-editors/custom-editor-widget';

/** The image editor of the bundled Media Preview extension (vscode.media-preview). */
const IMAGE_PREVIEW = 'imagePreview.previewEditor';

/**
 * Added to the extension's own style:
 * - One mid-grey checkerboard in every theme. The extension's is almost black or white, which hides the
 *   black or white icons that are usual for a watch.
 * - Sharp pixels from just above 100% (the extension: from 300%). Smaller images stay smoothed.
 * - No link to "VS Code's standard text/binary editor": it only opens the preview again.
 */
const STYLE = `
.container.container.image img { background: repeating-conic-gradient(#757575 0 25%, #8c8c8c 0 50%) 0 0 / 16px 16px; }
.container img:not(.scale-to-fit, [style*="zoom: 0"], [style*="zoom: 1;"]) { image-rendering: pixelated; }
.image-load-error .open-file-link { display: none; }`;

const LOAD_ERROR = 'An error occurred while loading the image.';
const PEBBLE_LOAD_ERROR = 'This image cannot be shown. The file may be empty, damaged or not an image.';

@injectable()
export class PebbleCustomEditorWidget extends CustomEditorWidget {
    /**
     * Theia calls a webview active only while it has the focus, but a click in the Explorer leaves the focus there:
     * the zoom, dimensions and size would be missing from the status bar. As in VS Code, the current editor is the active one.
     */
    @postConstruct()
    protected override init(): void {
        super.init();
        let state = this.viewState;
        Object.defineProperty(this, 'viewState', {
            get: () => this.viewType === IMAGE_PREVIEW ? { ...state, active: state.visible && this.shell.getCurrentWidget('main') === this } : state,
            set: (value: typeof state) => { state = value; },
        });
    }

    protected override preprocessHtml(value: string): string {
        const html = super.preprocessHtml(value);
        if (this.viewType !== IMAGE_PREVIEW) { return html; }
        // The page's content security policy allows only styles with its nonce.
        const nonce = /\bnonce="([^"]+)"/.exec(html)?.[1] ?? '';
        return html.replace('</head>', () => `<style nonce="${nonce}">${STYLE}</style></head>`).replace(LOAD_ERROR, PEBBLE_LOAD_ERROR);
    }
}

export function bindPebbleImagePreview(rebind: interfaces.Rebind): void {
    rebind(CustomEditorWidget).to(PebbleCustomEditorWidget);
}
