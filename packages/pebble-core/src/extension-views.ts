/**
 * What the Extensions view can show besides a text search, as data: the entries of its filter menu and their names.
 * A view is a token of the search query, such as `@installed`; '' is a plain search. No Node APIs: the window uses it.
 */

/** Categories of the Open VSX registry that matter here; the name is what the registry calls them. */
export const EXTENSION_CATEGORIES: ReadonlyArray<[token: string, name: string]> = [
    ['programming-languages', 'Programming Languages'], ['formatters', 'Formatters'], ['linters', 'Linters'], ['themes', 'Themes'],
    ['snippets', 'Snippets'], ['scm-providers', 'SCM Providers'], ['debuggers', 'Debuggers'], ['testing', 'Testing'],
    ['visualization', 'Visualization'], ['extension-packs', 'Extension Packs'], ['ai', 'AI'], ['other', 'Other'],
];

/** Views of the registry that need no text. */
export const REGISTRY_VIEWS: ReadonlyArray<[token: string, name: string]> = [['@popular', 'Popular'], ['@recent', 'Recently updated']];

/** Views of what is on this computer. */
export const LOCAL_VIEWS: ReadonlyArray<[token: string, name: string]> = [
    ['@installed', 'Installed'], ['@enabled', 'Enabled'], ['@disabled', 'Disabled'], ['@updates', 'Updates available'], ['@builtin', 'Built-in'],
];

export const categoryView = (token: string): string => `@category:${token}`;

/** The name of a view for its label; undefined for a plain search and for what the menu does not offer. */
export function extensionViewName(view: string): string | undefined {
    return [...REGISTRY_VIEWS, ...LOCAL_VIEWS].find(v => v[0] === view)?.[1] ?? EXTENSION_CATEGORIES.find(c => categoryView(c[0]) === view)?.[1];
}

/** The query that shows `view`. The searched text stays, except for a view of this computer: it lists everything there. */
export function extensionViewQuery(view: string, text: string): string {
    return [view, LOCAL_VIEWS.some(v => v[0] === view) ? '' : text.trim()].filter(Boolean).join(' ');
}

/** The one line about updates; an update that is done leaves the count. */
export function extensionUpdatesText(updates: number, running: boolean): string {
    return running ? `Updating, ${updates} left…` : `${updates} update${updates === 1 ? '' : 's'}`;
}
