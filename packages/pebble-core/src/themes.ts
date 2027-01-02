/**
 * The colour themes of Pebble Workbench as data: a palette for each one, and one mapping from palettes to Theia's
 * theme format. No imports, so the frontend can bundle this file (pebble-themes.ts registers the themes).
 *
 * The accent marks selection, navigation, focus and progress. It is not the colour of action buttons.
 */

/** Surfaces, text, states and code colours of one theme. */
export interface Palette {
    accent: string; onAccent: string;
    app: string; bar: string; panel: string; raised: string; input: string; border: string; inputBorder: string;
    text: string; secondary: string; disabled: string; icon: string; hover: string;
    button: string; buttonHover: string; primary: string; primaryHover: string; primaryText: string;
    /** Selected rows (in a list with and without the focus), selected tabs and tool windows; always opaque. The text and icons on all three. */
    selection: string; selectionMuted: string; tile: string; onSelection: string;
    status: string; statusText: string; statusHover: string; link: string;
    /** Border and shadow of floating surfaces, search-match text, text selection, scrollbar thumbs. */
    floatBorder: string; shadow: string; match: string; textSelection: string; thumb: string; thumbHover: string; thumbActive: string;
    /** Validation messages: [background, border]. */
    error: [string, string]; warning: [string, string]; info: [string, string];
    /** Diff colours (line, changed text) as semi-transparent green and red. */
    inserted: [string, string]; removed: [string, string];
    code: CodeColours;
}

/** Keywords and the preprocessor, other types, functions, functions and constants of the Pebble SDK, its types, strings, numbers, comments. */
export interface CodeColours { kw: string; type: string; fn: string; sdk: string; sdkType: string; str: string; num: string; com: string }

/** The same in every dark and every light theme. */
const DARK = {
    hover: '#FFFFFF14', statusHover: '#FFFFFF1F', primaryText: '#FFFFFF', thumb: '#FFFFFF24', thumbHover: '#FFFFFF38', thumbActive: '#FFFFFF4D',
    inserted: ['#4CC36A1A', '#4CC36A38'], removed: ['#FF6B611A', '#FF6B6138'],
} satisfies Partial<Palette>;
const LIGHT = {
    hover: '#0000000F', statusHover: '#0000001A', primaryText: '#FFFFFF', thumb: '#00000026', thumbHover: '#0000003D', thumbActive: '#00000052',
    error: ['#FDEBEA', '#D9776E'], warning: ['#FFF6DF', '#CFA24A'], info: ['#E8F1FC', '#7FAAD6'],
    inserted: ['#1A7F371A', '#1A7F3738'], removed: ['#C4281C17', '#C4281C33'],
} satisfies Partial<Palette>;

/** E-paper's selected tabs and tool windows and its status bar, which Pebble Red has too. */
const GRAY_DARK = { tile: '#38383A', status: '#2A2A2C', statusText: '#EDEDED' };
const GRAY_LIGHT = { tile: '#D6D6D6', status: '#D9D9D9', statusText: '#161616' };

/** The accent is the red of the app icon and of Memorebble's. Selected rows are 65 % of it on the panel's colour; tabs, tool windows and the status bar have E-paper's grays. */
const PEBBLE_DARK: Palette = {
    ...DARK, accent: '#FA4A36', onAccent: '#000000',
    app: '#121417', bar: '#181A1E', panel: '#1B1D21', raised: '#24272C', input: '#25282D', border: '#2D3036', inputBorder: '#3B3F46',
    text: '#E4E6EA', secondary: '#A6ABB3', disabled: '#6C717A', icon: '#C3C7CE',
    button: '#33363C', buttonHover: '#3D4148', primary: '#4A4E57', primaryHover: '#565B65',
    selection: '#AC3A2F', selectionMuted: '#AC3A2F', tile: GRAY_DARK.tile, onSelection: '#E4E6EA',
    status: GRAY_DARK.status, statusText: GRAY_DARK.statusText, link: '#6CB2FF',
    floatBorder: '#3F434A', shadow: '#00000073', match: '#FF9A92', textSelection: '#264F78',
    error: ['#3D2024', '#B3483F'], warning: ['#3A3019', '#A87F2A'], info: ['#1F2E40', '#4678A8'],
    code: { kw: '#FF8580', type: '#EBBDB9', fn: '#FFFFFF', sdk: '#62C3FF', sdkType: '#9AD4F5', str: '#E8C48A', num: '#F2A65E', com: '#8A919C' },
};
const PEBBLE_LIGHT: Palette = {
    ...LIGHT, accent: '#FA4A36', onAccent: '#000000',
    app: '#E6E8EC', bar: '#F3F4F6', panel: '#FFFFFF', raised: '#F3F4F6', input: '#FFFFFF', border: '#D3D7DD', inputBorder: '#B9BEC7',
    text: '#1E2126', secondary: '#585E68', disabled: '#9AA0AA', icon: '#4A505A',
    button: '#E6E8EC', buttonHover: '#DADDE3', primary: '#444A54', primaryHover: '#333841',
    selection: '#FC897C', selectionMuted: '#FC897C', tile: GRAY_LIGHT.tile, onSelection: '#1E2126',
    status: GRAY_LIGHT.status, statusText: GRAY_LIGHT.statusText, link: '#0B62C4',
    floatBorder: '#C9CDD4', shadow: '#1E212633', match: '#B81F1C', textSelection: '#ADD6FF',
    code: { kw: '#C22825', type: '#8C403D', fn: '#000000', sdk: '#0067B0', sdkType: '#2A6E9C', str: '#85590B', num: '#A84A00', com: '#69707B' },
};

/** Oxford Blue and Chrome Yellow are colours of the Pebble palette. */
const OXFORD_DARK: Palette = {
    ...DARK, accent: '#FFC53D', onAccent: '#0A1322',
    app: '#0A1322', bar: '#0E1A2D', panel: '#12203A', raised: '#1A2B49', input: '#1B2C4A', border: '#263A5C', inputBorder: '#3A5078',
    text: '#DDE7F5', secondary: '#9DB0CC', disabled: '#64779A', icon: '#C0CEE4',
    button: '#263B60', buttonHover: '#2F476F', primary: '#3D5A8C', primaryHover: '#486799',
    selection: '#23406E', selectionMuted: '#1C3257', tile: '#23406E', onSelection: '#DDE7F5',
    status: '#1B3560', statusText: '#E3EDFC', link: '#7FB2FF',
    floatBorder: '#36496E', shadow: '#00000080', match: '#FFC53D', textSelection: '#2B5288',
    error: ['#44202C', '#C25560'], warning: ['#3F3418', '#B58A2E'], info: ['#17365F', '#4A82C4'],
    code: { kw: '#7FB2FF', type: '#9FD0E8', fn: '#FFFFFF', sdk: '#FFC53D', sdkType: '#FFDC8F', str: '#8FDCB4', num: '#F7A58B', com: '#7F93B3' },
};
const OXFORD_LIGHT: Palette = {
    ...LIGHT, accent: '#1F5FBF', onAccent: '#FFFFFF',
    app: '#DCE4F0', bar: '#EAF0F8', panel: '#FBFCFF', raised: '#EAF0F8', input: '#FFFFFF', border: '#C6D2E4', inputBorder: '#A9B9D1',
    text: '#14233D', secondary: '#4C5D7A', disabled: '#8D9BB3', icon: '#43536E',
    button: '#DCE4F0', buttonHover: '#CDD8E8', primary: '#34507F', primaryHover: '#274069',
    selection: '#CBDCF5', selectionMuted: '#DDE8F8', tile: '#CBDCF5', onSelection: '#14233D',
    status: '#C3D7F4', statusText: '#14315C', link: '#1D56B0',
    floatBorder: '#BAC8DC', shadow: '#14233D33', match: '#1D56B0', textSelection: '#B5D3FB',
    code: { kw: '#1D56B0', type: '#286A8A', fn: '#0A1322', sdk: '#925F00', sdkType: '#7E5A12', str: '#17704A', num: '#B2442A', com: '#5F6F8A' },
};

/** Greys like the first Pebble; only links, states, SDK names and strings have a colour. */
const EPAPER_DARK: Palette = {
    ...DARK, accent: '#EDEDED', onAccent: '#0F0F10',
    app: '#0F0F10', bar: '#151516', panel: '#1A1A1B', raised: '#252526', input: '#242425', border: '#333335', inputBorder: '#464648',
    text: '#EDEDED', secondary: '#A8A8AA', disabled: '#6E6E70', icon: '#C8C8CA',
    button: '#343436', buttonHover: '#404042', primary: '#4C4C4F', primaryHover: '#59595C',
    selection: '#38383A', selectionMuted: '#2B2B2D', tile: GRAY_DARK.tile, onSelection: '#EDEDED',
    status: GRAY_DARK.status, statusText: GRAY_DARK.statusText, link: '#6CB2FF',
    floatBorder: '#454547', shadow: '#00000080', match: '#FF9CAA', textSelection: '#4A4A4E',
    error: ['#3D2024', '#B3483F'], warning: ['#3A3019', '#A87F2A'], info: ['#1F2E40', '#4678A8'],
    code: { kw: '#B9B9BC', type: '#D2D2D4', fn: '#FFFFFF', sdk: '#FF6B80', sdkType: '#FF9CAA', str: '#9CCFA8', num: '#D2D2D4', com: '#88888C' },
};
const EPAPER_LIGHT: Palette = {
    ...LIGHT, accent: '#161616', onAccent: '#FFFFFF',
    app: '#E4E4E4', bar: '#F1F1F1', panel: '#FFFFFF', raised: '#F1F1F1', input: '#FFFFFF', border: '#CFCFCF', inputBorder: '#B5B5B5',
    text: '#161616', secondary: '#595959', disabled: '#969696', icon: '#4A4A4A',
    button: '#E4E4E4', buttonHover: '#D6D6D6', primary: '#454545', primaryHover: '#333333',
    selection: '#D6D6D6', selectionMuted: '#E6E6E6', tile: GRAY_LIGHT.tile, onSelection: '#161616',
    status: GRAY_LIGHT.status, statusText: GRAY_LIGHT.statusText, link: '#0B62C4',
    floatBorder: '#C4C4C4', shadow: '#16161633', match: '#C81535', textSelection: '#C9C9C9',
    code: { kw: '#5A5A5A', type: '#404040', fn: '#000000', sdk: '#C81535', sdkType: '#9A2B41', str: '#1E6B3A', num: '#404040', com: '#717171' },
};

const colors = (p: Palette): Record<string, string> => ({
    'focusBorder': p.accent, 'progressBar.background': p.accent, 'sash.hoverBorder': p.accent,
    'tab.activeBorder': p.accent, 'tab.unfocusedActiveBorder': p.accent + '80', 'activityBar.activeBorder': p.accent, 'panelTitle.activeBorder': p.accent,
    'inputOption.activeBorder': p.accent + '80', 'inputOption.activeBackground': p.accent + '29',
    'list.focusOutline': p.accent + '99', 'list.focusAndSelectionOutline': p.accent + '99',
    'settings.focusedRowBorder': p.accent + '99', 'settings.modifiedItemIndicator': p.accent,
    'editorGroup.dropBackground': p.accent + '22', 'panel.dropBackground': p.accent + '22', 'sideBar.dropBackground': p.accent + '22', 'list.dropBackground': p.accent + '33',
    'activityBarBadge.background': p.accent, 'activityBarBadge.foreground': p.onAccent,
    'editor.foreground': p.text, 'editor.selectionBackground': p.textSelection,
    'editorLineNumber.foreground': p.code.com, 'editorLineNumber.activeForeground': p.text, 'editorInlayHint.foreground': p.code.com,
    'editorBracketHighlight.foreground1': p.text, 'editorBracketHighlight.foreground2': p.code.type, 'editorBracketHighlight.foreground3': p.code.num,
    'foreground': p.text, 'descriptionForeground': p.secondary, 'disabledForeground': p.disabled, 'icon.foreground': p.icon,
    'editor.background': p.panel, 'editorGutter.background': p.panel, 'editorGroup.border': p.border,
    'editorGroupHeader.tabsBackground': p.panel, 'editorGroupHeader.tabsBorder': p.border, 'editorGroupHeader.noTabsBackground': p.bar,
    'breadcrumb.background': p.panel,
    'tab.inactiveBackground': p.bar, 'tab.activeBackground': p.tile, 'tab.border': p.bar, 'tab.hoverBackground': p.raised,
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
    'list.activeSelectionBackground': p.selection, 'list.activeSelectionForeground': p.onSelection, 'list.inactiveSelectionBackground': p.selectionMuted, 'list.inactiveSelectionForeground': p.onSelection,
    'quickInputList.focusBackground': p.selection, 'quickInputList.focusForeground': p.onSelection,
    'menu.background': p.raised, 'menu.foreground': p.text, 'menu.border': p.floatBorder, 'menu.selectionBackground': p.selection, 'menu.selectionForeground': p.onSelection, 'menu.separatorBackground': p.floatBorder,
    'menubar.selectionBackground': p.hover, 'menubar.selectionForeground': p.text,
    'input.background': p.input, 'input.foreground': p.text, 'input.border': p.inputBorder, 'input.placeholderForeground': p.disabled,
    'dropdown.background': p.input, 'dropdown.foreground': p.text, 'dropdown.border': p.inputBorder, 'dropdown.listBackground': p.raised,
    'checkbox.background': p.input, 'checkbox.border': p.inputBorder,
    // Action buttons are neutral; Run and Stop get semantic colours in pebble-shell.css.
    'button.background': p.primary, 'button.foreground': p.primaryText, 'button.hoverBackground': p.primaryHover,
    'extensionButton.prominentBackground': p.primary, 'extensionButton.prominentForeground': p.primaryText, 'extensionButton.prominentHoverBackground': p.primaryHover,
    'secondaryButton.background': p.button, 'secondaryButton.foreground': p.text, 'secondaryButton.hoverBackground': p.buttonHover,
    'button.secondaryBackground': p.button, 'button.secondaryForeground': p.text, 'button.secondaryHoverBackground': p.buttonHover,
    'notifications.background': p.raised, 'notifications.foreground': p.text, 'notifications.border': p.border, 'notificationCenter.border': p.floatBorder, 'notificationToast.border': p.floatBorder,
    'notificationCenterHeader.background': p.raised, 'notificationCenterHeader.foreground': p.text, 'notificationLink.foreground': p.link,
    // Floating editor and picker surfaces
    'widget.shadow': p.shadow, 'widget.border': p.floatBorder, 'scrollbar.shadow': p.shadow,
    'editorWidget.background': p.raised, 'editorWidget.foreground': p.text, 'editorWidget.border': p.floatBorder,
    'editorHoverWidget.background': p.raised, 'editorHoverWidget.foreground': p.text, 'editorHoverWidget.border': p.floatBorder, 'editorHoverWidget.statusBarBackground': p.button,
    'editorSuggestWidget.background': p.raised, 'editorSuggestWidget.foreground': p.text, 'editorSuggestWidget.border': p.floatBorder,
    'editorSuggestWidget.selectedBackground': p.selection, 'editorSuggestWidget.selectedForeground': p.onSelection, 'editorSuggestWidget.selectedIconForeground': p.onSelection,
    'editorSuggestWidget.highlightForeground': p.match, 'editorSuggestWidget.focusHighlightForeground': p.onSelection,
    'quickInput.background': p.raised, 'quickInput.foreground': p.text, 'quickInputTitle.background': p.raised, 'pickerGroup.border': p.inputBorder, 'pickerGroup.foreground': p.secondary,
    'list.highlightForeground': p.match, 'list.focusHighlightForeground': p.onSelection,
    'keybindingLabel.background': p.button, 'keybindingLabel.foreground': p.text, 'keybindingLabel.border': p.inputBorder, 'keybindingLabel.bottomBorder': p.inputBorder,
    'breadcrumb.foreground': p.secondary, 'breadcrumb.focusForeground': p.text, 'breadcrumbPicker.background': p.raised,
    'peekView.border': p.inputBorder, 'peekViewTitle.background': p.raised, 'peekViewTitleLabel.foreground': p.text, 'peekViewTitleDescription.foreground': p.secondary,
    'peekViewEditor.matchHighlightBackground': '#EA5C0055', 'peekViewResult.matchHighlightBackground': '#EA5C0055', 'editor.rangeHighlightBackground': p.hover,
    'peekViewEditor.background': p.bar, 'peekViewEditorGutter.background': p.bar, 'peekViewEditorStickyScroll.background': p.bar,
    'peekViewResult.background': p.raised, 'peekViewResult.fileForeground': p.text, 'peekViewResult.lineForeground': p.secondary, 'peekViewResult.selectionBackground': p.selection, 'peekViewResult.selectionForeground': p.onSelection,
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
    'textLink.foreground': p.link, 'textLink.activeForeground': p.link, 'textPreformat.foreground': p.code.str,
    // Read by pebble.css as the tool-window selection tile.
    'activityBar.activeBackground': p.tile,
});

interface TokenColour { scope: string[]; settings: { foreground?: string; fontStyle?: string } }

/**
 * Colours of TextMate scopes; a longer scope wins over a shorter one. Theia does not read `semanticTokenColors`. The
 * last names of a list without a dot are the semantic tokens of language servers, which Theia matches here too, but only
 * when the user turns `editor.semanticHighlighting.enabled` on.
 */
const tokenColors = ({ text, code, inserted, removed }: Palette): TokenColour[] => [
    { scope: ['variable', 'keyword.operator', 'meta.embedded', 'meta.template.expression', 'string meta.image.inline.markdown', 'entity.name.label', 'parameter', 'property', 'enumMember', 'macro', 'operator'], settings: { foreground: text } },
    { scope: ['comment', 'punctuation.definition.comment', 'punctuation.definition.tag', 'punctuation.definition.quote.begin.markdown'], settings: { foreground: code.com } },
    {
        scope: [
            'keyword', 'storage', 'variable.language', 'entity.name.tag', 'markup.heading', 'meta.diff.header', 'punctuation.definition.list.begin.markdown',
            'storage.type.built-in.primitive', 'punctuation.definition.template-expression', 'punctuation.section.embedded',
            ...['new', 'expression', 'cast', 'sizeof', 'alignof', 'typeid', 'instanceof', 'delete', 'wordlike', 'logical.python'].map(word => `keyword.operator.${word}`),
        ],
        settings: { foreground: code.kw },
    },
    {
        scope: [
            'support.type', 'support.class', 'entity.name.type', 'entity.name.class', 'entity.name.namespace', 'entity.other.inherited-class', 'entity.other.attribute-name',
            // time_t and similar, but not int and void.
            'storage.type.built-in', 'entity.name.section.group-title', 'entity.name.tag.yaml', 'class', 'enum', 'type', 'namespace',
        ],
        settings: { foreground: code.type },
    },
    { scope: ['entity.name.function', 'support.function', 'source.powershell variable.other.member', 'function', 'method'], settings: { foreground: code.fn } },
    { scope: ['string', 'markup.inline.raw', 'constant.other.placeholder', 'invalid.illegal.placeholder'], settings: { foreground: code.str } },
    { scope: ['constant', 'support.constant', 'keyword.other.unit', 'markup.changed'], settings: { foreground: code.num } },
    { scope: ['support.function.pebble', 'support.constant.pebble'], settings: { foreground: code.sdk } },
    { scope: ['support.type.pebble'], settings: { foreground: code.sdkType } },
    { scope: ['markup.inserted'], settings: { foreground: inserted[0].slice(0, 7) } },
    { scope: ['markup.deleted', 'invalid'], settings: { foreground: removed[0].slice(0, 7) } },
    { scope: ['markup.bold', 'markup.heading', 'strong'], settings: { fontStyle: 'bold' } },
    { scope: ['markup.italic', 'emphasis'], settings: { fontStyle: 'italic' } },
    { scope: ['markup.underline'], settings: { fontStyle: 'underline' } },
    { scope: ['markup.strikethrough'], settings: { fontStyle: 'strikethrough' } },
];

export interface PebbleTheme { id: string; label: string; uiTheme: 'vs' | 'vs-dark'; palette: Palette; colors: Record<string, string>; tokenColors: TokenColour[] }

const theme = (id: string, label: string, uiTheme: PebbleTheme['uiTheme'], palette: Palette): PebbleTheme =>
    ({ id, label, uiTheme, palette, colors: colors(palette), tokenColors: tokenColors(palette) });

/** The first two are the default (`defaultTheme` in apps/desktop/package.json); their ids are also in the settings of older versions. */
export const PEBBLE_THEMES: readonly PebbleTheme[] = [
    theme('pebble-dark', 'Pebble Red Dark', 'vs-dark', PEBBLE_DARK),
    theme('pebble-light', 'Pebble Red Light', 'vs', PEBBLE_LIGHT),
    theme('pebble-oxford-dark', 'Oxford Dark', 'vs-dark', OXFORD_DARK),
    theme('pebble-oxford-light', 'Oxford Light', 'vs', OXFORD_LIGHT),
    theme('pebble-epaper-dark', 'E-paper Dark', 'vs-dark', EPAPER_DARK),
    theme('pebble-epaper-light', 'E-paper Light', 'vs', EPAPER_LIGHT),
];
