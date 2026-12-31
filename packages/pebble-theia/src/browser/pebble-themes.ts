import { injectable, inject } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { getThemes } from '@theia/monaco/lib/browser/monaco-indexed-db';
import { MonacoThemingService } from '@theia/monaco/lib/browser/monaco-theming-service';
import { PEBBLE_THEMES } from '@pebble-workbench/core/lib/themes';

/** Of VS Code's basic themes only the window colours that ours do not name; the code colours are all our own. */
const BASE: Record<string, { colors: object }> = {
    'vs-dark': require('@theia/monaco/data/monaco-themes/vscode/dark_vs.json'),
    'vs': require('@theia/monaco/data/monaco-themes/vscode/light_vs.json'),
};

/** Registers the colour themes of pebble-core's themes.ts, which are then in the settings and in the Color Theme picker. */
@injectable()
export class PebbleThemesContribution implements FrontendApplicationContribution {
    @inject(MonacoThemingService) protected readonly theming!: MonacoThemingService;

    initialize(): void { this.register(); }

    /**
     * Theia stores parsed themes in IndexedDB and, at startup, restores the stored copy over an equal
     * id, so colours changed by an update would never appear. Registering again once the stored
     * themes have been read (after Theia's own read, which starts in `initialize`) makes ours win.
     */
    onStart(): void { void getThemes().catch(() => undefined).then(() => this.register()); }

    protected register(): void {
        for (const { id, label, uiTheme, colors, tokenColors } of PEBBLE_THEMES) {
            this.theming.registerParsedTheme({ id, label, uiTheme, json: { colors: { ...BASE[uiTheme].colors, ...colors }, tokenColors } });
        }
    }
}
