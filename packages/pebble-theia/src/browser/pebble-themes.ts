import { injectable, inject } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { getThemes } from '@theia/monaco/lib/browser/monaco-indexed-db';
import { MonacoThemingService } from '@theia/monaco/lib/browser/monaco-theming-service';

/**
 * Pebble Workbench colours, as Theia theme colours (widget CSS reads them as --theia-*).
 * The accent is the median red of the ring in the supplied icon (resources/branding/branding.json).
 * It marks selection, navigation, focus and progress. It is not the colour of action buttons.
 */
export const PEBBLE_ACCENT = '#FA2545';

/** Accent-bearing colours shared by both themes. */
const accentColors = {
    'focusBorder': PEBBLE_ACCENT,
    'progressBar.background': PEBBLE_ACCENT,
    'tab.activeBorder': PEBBLE_ACCENT,
    'tab.unfocusedActiveBorder': PEBBLE_ACCENT + '80',
    'activityBar.activeBorder': PEBBLE_ACCENT,
    'panelTitle.activeBorder': PEBBLE_ACCENT,
    'inputOption.activeBorder': PEBBLE_ACCENT + '80', 'inputOption.activeBackground': PEBBLE_ACCENT + '29',
    'list.focusOutline': PEBBLE_ACCENT + '99', 'list.focusAndSelectionOutline': PEBBLE_ACCENT + '99',
    'settings.focusedRowBorder': PEBBLE_ACCENT + '99', 'settings.modifiedItemIndicator': PEBBLE_ACCENT,
    'editorGroup.dropBackground': PEBBLE_ACCENT + '22', 'panel.dropBackground': PEBBLE_ACCENT + '22', 'sideBar.dropBackground': PEBBLE_ACCENT + '22', 'list.dropBackground': PEBBLE_ACCENT + '33',
    'sash.hoverBorder': PEBBLE_ACCENT,
    'activityBarBadge.background': PEBBLE_ACCENT,
    'activityBarBadge.foreground': '#07091B',
};

/** Surfaces, text and states of one theme. */
interface Palette {
    app: string; bar: string; panel: string; raised: string; input: string; border: string; inputBorder: string;
    text: string; secondary: string; disabled: string; icon: string; hover: string;
    button: string; buttonHover: string; primary: string; primaryHover: string; primaryText: string;
    selection: string; selectionMuted: string; tile: string;
    status: string; statusText: string; statusHover: string; link: string;
    /** Border and shadow of floating surfaces, search-match text, text selection, scrollbar thumbs. */
    floatBorder: string; shadow: string; match: string; textSelection: string; thumb: string; thumbHover: string; thumbActive: string;
    /** Validation messages: [background, border]. */
    error: [string, string]; warning: [string, string]; info: [string, string];
    /** Diff colours (line, changed text) as semi-transparent green and red. */
    inserted: [string, string]; removed: [string, string];
}

const DARK: Palette = {
    app: '#121417', bar: '#181A1E', panel: '#1B1D21', raised: '#24272C', input: '#25282D', border: '#2D3036', inputBorder: '#3B3F46',
    text: '#E4E6EA', secondary: '#A6ABB3', disabled: '#6C717A', icon: '#C3C7CE', hover: '#FFFFFF14',
    button: '#33363C', buttonHover: '#3D4148', primary: '#4A4E57', primaryHover: '#565B65', primaryText: '#FFFFFF',
    selection: '#4A1C28', selectionMuted: '#35232A', tile: '#4A1B24',
    status: '#4A1B26', statusText: '#F6E3E6', statusHover: '#FFFFFF1F', link: '#6CB2FF',
    floatBorder: '#3F434A', shadow: '#00000073', match: '#FF8A9B', textSelection: '#264F78', thumb: '#FFFFFF24', thumbHover: '#FFFFFF38', thumbActive: '#FFFFFF4D',
    error: ['#3D2024', '#B3483F'], warning: ['#3A3019', '#A87F2A'], info: ['#1F2E40', '#4678A8'],
    inserted: ['#4CC36A1A', '#4CC36A38'], removed: ['#FF6B611A', '#FF6B6138'],
};
const LIGHT: Palette = {
    app: '#E6E8EC', bar: '#F3F4F6', panel: '#FFFFFF', raised: '#F3F4F6', input: '#FFFFFF', border: '#D3D7DD', inputBorder: '#B9BEC7',
    text: '#1E2126', secondary: '#585E68', disabled: '#9AA0AA', icon: '#4A505A', hover: '#0000000F',
    button: '#E6E8EC', buttonHover: '#DADDE3', primary: '#444A54', primaryHover: '#333841', primaryText: '#FFFFFF',
    selection: '#FADDE2', selectionMuted: '#F6E7EA', tile: '#F3CCD3',
    status: '#F2CDD4', statusText: '#4E1220', statusHover: '#0000001A', link: '#0B62C4',
    floatBorder: '#C9CDD4', shadow: '#1E212633', match: '#B5122F', textSelection: '#ADD6FF', thumb: '#00000026', thumbHover: '#0000003D', thumbActive: '#00000052',
    error: ['#FDEBEA', '#D9776E'], warning: ['#FFF6DF', '#CFA24A'], info: ['#E8F1FC', '#7FAAD6'],
    inserted: ['#1A7F371A', '#1A7F3738'], removed: ['#C4281C17', '#C4281C33'],
};

const colors = (p: Palette) => ({
    ...accentColors,
    'foreground': p.text, 'descriptionForeground': p.secondary, 'disabledForeground': p.disabled, 'icon.foreground': p.icon,
    'editor.background': p.panel, 'editorGutter.background': p.panel, 'editorGroup.border': p.border,
    'editorGroupHeader.tabsBackground': p.panel, 'editorGroupHeader.tabsBorder': p.border, 'editorGroupHeader.noTabsBackground': p.bar,
    'breadcrumb.background': p.panel,
    'tab.inactiveBackground': p.bar, 'tab.activeBackground': p.panel, 'tab.border': p.bar, 'tab.hoverBackground': p.raised,
    'tab.activeForeground': p.text, 'tab.inactiveForeground': p.secondary, 'tab.unfocusedActiveForeground': p.text, 'tab.unfocusedInactiveForeground': p.secondary,
    'titleBar.activeBackground': p.bar, 'titleBar.inactiveBackground': p.bar, 'titleBar.border': p.border, 'titleBar.activeForeground': p.text,
    'mainToolbar.background': p.bar, 'mainToolbar.foreground': p.icon,
    'activityBar.background': p.app, 'activityBar.foreground': p.text, 'activityBar.inactiveForeground': p.icon, 'activityBar.border': '#00000000',
    'sideBar.background': p.panel, 'sideBar.foreground': p.text, 'sideBar.border': p.border,
    'sideBarSectionHeader.background': p.panel, 'sideBarSectionHeader.foreground': p.text, 'sideBarSectionHeader.border': p.border,
    'panel.background': p.panel, 'panel.border': p.border, 'panelTitle.activeForeground': p.text, 'panelTitle.inactiveForeground': p.secondary,
    'statusBar.background': p.status, 'statusBar.foreground': p.statusText, 'statusBar.border': p.status,
    'statusBar.noFolderBackground': p.status, 'statusBar.noFolderForeground': p.statusText, 'statusBar.noFolderBorder': p.status,
    'statusBarItem.hoverBackground': p.statusHover,
    'toolbar.hoverBackground': p.hover, 'list.hoverBackground': p.hover,
    'list.activeSelectionBackground': p.selection, 'list.activeSelectionForeground': p.text, 'list.inactiveSelectionBackground': p.selectionMuted, 'list.inactiveSelectionForeground': p.text,
    'quickInputList.focusBackground': p.selection, 'quickInputList.focusForeground': p.text,
    'menu.background': p.raised, 'menu.foreground': p.text, 'menu.border': p.floatBorder, 'menu.selectionBackground': p.selection, 'menu.selectionForeground': p.text, 'menu.separatorBackground': p.floatBorder,
    'menubar.selectionBackground': p.hover, 'menubar.selectionForeground': p.text,
    'input.background': p.input, 'input.foreground': p.text, 'input.border': p.inputBorder, 'input.placeholderForeground': p.disabled,
    'dropdown.background': p.input, 'dropdown.foreground': p.text, 'dropdown.border': p.inputBorder, 'dropdown.listBackground': p.raised,
    'checkbox.background': p.input, 'checkbox.border': p.inputBorder,
    // Action buttons are neutral; Run and Stop get semantic colours in pebble-shell.css.
    'button.background': p.primary, 'button.foreground': p.primaryText, 'button.hoverBackground': p.primaryHover,
    'secondaryButton.background': p.button, 'secondaryButton.foreground': p.text, 'secondaryButton.hoverBackground': p.buttonHover,
    'button.secondaryBackground': p.button, 'button.secondaryForeground': p.text, 'button.secondaryHoverBackground': p.buttonHover,
    'notifications.background': p.raised, 'notifications.foreground': p.text, 'notifications.border': p.border, 'notificationCenter.border': p.floatBorder, 'notificationToast.border': p.floatBorder,
    'notificationCenterHeader.background': p.raised, 'notificationCenterHeader.foreground': p.text, 'notificationLink.foreground': p.link,
    // Floating editor and picker surfaces
    'widget.shadow': p.shadow, 'widget.border': p.floatBorder, 'scrollbar.shadow': p.shadow,
    'editorWidget.background': p.raised, 'editorWidget.foreground': p.text, 'editorWidget.border': p.floatBorder,
    'editorHoverWidget.background': p.raised, 'editorHoverWidget.foreground': p.text, 'editorHoverWidget.border': p.floatBorder, 'editorHoverWidget.statusBarBackground': p.button,
    'editorSuggestWidget.background': p.raised, 'editorSuggestWidget.foreground': p.text, 'editorSuggestWidget.border': p.floatBorder,
    'editorSuggestWidget.selectedBackground': p.selection, 'editorSuggestWidget.selectedForeground': p.text, 'editorSuggestWidget.selectedIconForeground': p.text,
    'editorSuggestWidget.highlightForeground': p.match, 'editorSuggestWidget.focusHighlightForeground': p.match,
    'quickInput.background': p.raised, 'quickInput.foreground': p.text, 'quickInputTitle.background': p.raised, 'pickerGroup.border': p.inputBorder, 'pickerGroup.foreground': p.secondary,
    'list.highlightForeground': p.match, 'list.focusHighlightForeground': p.match,
    'keybindingLabel.background': p.button, 'keybindingLabel.foreground': p.text, 'keybindingLabel.border': p.inputBorder, 'keybindingLabel.bottomBorder': p.inputBorder,
    'breadcrumb.foreground': p.secondary, 'breadcrumb.focusForeground': p.text, 'breadcrumbPicker.background': p.raised,
    'peekView.border': p.inputBorder, 'peekViewTitle.background': p.raised, 'peekViewTitleLabel.foreground': p.text, 'peekViewTitleDescription.foreground': p.secondary,
    'peekViewEditor.matchHighlightBackground': '#EA5C0055', 'peekViewResult.matchHighlightBackground': '#EA5C0055', 'editor.rangeHighlightBackground': p.hover,
    'peekViewEditor.background': p.bar, 'peekViewEditorGutter.background': p.bar, 'peekViewEditorStickyScroll.background': p.bar,
    'peekViewResult.background': p.raised, 'peekViewResult.fileForeground': p.text, 'peekViewResult.lineForeground': p.secondary, 'peekViewResult.selectionBackground': p.selection, 'peekViewResult.selectionForeground': p.text,
    'editorStickyScroll.background': p.panel, 'editorStickyScrollHover.background': p.raised,
    'diffEditor.insertedLineBackground': p.inserted[0], 'diffEditor.insertedTextBackground': p.inserted[1], 'diffEditor.removedLineBackground': p.removed[0], 'diffEditor.removedTextBackground': p.removed[1],
    // Shared details
    'selection.background': p.textSelection, 'badge.background': p.button, 'badge.foreground': p.text,
    'scrollbarSlider.background': p.thumb, 'scrollbarSlider.hoverBackground': p.thumbHover, 'scrollbarSlider.activeBackground': p.thumbActive,
    'tree.indentGuidesStroke': p.disabled, 'tree.inactiveIndentGuidesStroke': p.border, 'terminal.background': p.panel,
    'inputOption.activeForeground': p.text,
    'inputValidation.errorBackground': p.error[0], 'inputValidation.errorBorder': p.error[1], 'inputValidation.errorForeground': p.text,
    'inputValidation.warningBackground': p.warning[0], 'inputValidation.warningBorder': p.warning[1], 'inputValidation.warningForeground': p.text,
    'inputValidation.infoBackground': p.info[0], 'inputValidation.infoBorder': p.info[1], 'inputValidation.infoForeground': p.text,
    'settings.headerForeground': p.text, 'settings.rowHoverBackground': p.hover, 'settings.focusedRowBackground': p.hover,
    'settings.dropdownBackground': p.input, 'settings.dropdownForeground': p.text, 'settings.dropdownBorder': p.inputBorder,
    'settings.textInputBackground': p.input, 'settings.textInputForeground': p.text, 'settings.textInputBorder': p.inputBorder,
    'settings.numberInputBackground': p.input, 'settings.numberInputForeground': p.text, 'settings.numberInputBorder': p.inputBorder,
    'settings.checkboxBackground': p.input, 'settings.checkboxForeground': p.text, 'settings.checkboxBorder': p.inputBorder,
    'textLink.foreground': p.link, 'textLink.activeForeground': p.link,
    // Read by pebble.css as the tool-window selection tile.
    'activityBar.activeBackground': p.tile,
});

/** Pebble Dark / Pebble Light extend Theia's own themes (token colours, semantic colours) with the palette above. */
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
        const themes: Record<string, unknown> = {
            dark_theia: require('@theia/monaco/data/monaco-themes/vscode/dark_theia.json'),
            dark_plus: require('@theia/monaco/data/monaco-themes/vscode/dark_plus.json'),
            dark_vs: require('@theia/monaco/data/monaco-themes/vscode/dark_vs.json'),
            light_theia: require('@theia/monaco/data/monaco-themes/vscode/light_theia.json'),
            light_plus: require('@theia/monaco/data/monaco-themes/vscode/light_plus.json'),
            light_vs: require('@theia/monaco/data/monaco-themes/vscode/light_vs.json'),
        };
        const data = (name: string) => themes[name];
        this.theming.registerParsedTheme({
            id: 'pebble-dark', label: 'Pebble Dark', uiTheme: 'vs-dark',
            json: {
                include: './dark_theia.json',
                colors: colors(DARK),
            },
            includes: { './dark_theia.json': data('dark_theia'), './dark_plus.json': data('dark_plus'), './dark_vs.json': data('dark_vs') },
        });
        this.theming.registerParsedTheme({
            id: 'pebble-light', label: 'Pebble Light', uiTheme: 'vs',
            json: {
                include: './light_theia.json',
                colors: colors(LIGHT),
            },
            includes: { './light_theia.json': data('light_theia'), './light_plus.json': data('light_plus'), './light_vs.json': data('light_vs') },
        });
    }
}
