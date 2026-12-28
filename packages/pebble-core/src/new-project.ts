// Pure functions only: this file also runs in the browser (the New Pebble Project dialog's command preview).
import type { Platform } from './pebble.js';

/** What File > New Pebble Project / Package / Plugin can create, with pebble-tool's own templates. */
export type ProjectKind = 'c' | 'alloy' | 'package' | 'plugin';
export const PROJECT_KINDS: readonly ProjectKind[] = ['c', 'alloy', 'package', 'plugin'];

export const PROJECT_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,62}$/;

/** The same set as PLATFORMS in pebble.ts (a unit test checks it); repeated here so the browser need not load pebble.ts. */
export const KNOWN_PLATFORMS: readonly Platform[] = ['aplite', 'basalt', 'chalk', 'diorite', 'emery', 'flint', 'gabbro'];

export type ProjectFlag = 'simple' | 'javascript' | 'worker' | 'ai';

export interface NewProjectOptions {
    simple?: boolean;
    javascript?: boolean;
    worker?: boolean;
    ai?: boolean;
    /** Wanted `pebble.targetPlatforms`; omitted keeps the template's. Not for plugins. */
    targetPlatforms?: string[];
}

/** The flags each kind accepts (pebble-tool 5.3.2), in the order they are passed. */
export const KIND_FLAGS: Record<ProjectKind, Partial<Record<ProjectFlag, string>>> = {
    c: { simple: '--simple', javascript: '--javascript', worker: '--worker', ai: '--ai' },
    alloy: { ai: '--ai' },
    package: { javascript: '--javascript' },
    plugin: { ai: '--ai' },
};

/** `pebble.targetPlatforms` as each template writes it (pebble-tool 5.3.2, SDK 4.44); a plugin has none. */
export const TEMPLATE_PLATFORMS: Record<Exclude<ProjectKind, 'plugin'>, readonly Platform[]> = {
    c: KNOWN_PLATFORMS,
    alloy: ['emery', 'gabbro'],
    package: ['aplite', 'basalt', 'chalk', 'diorite', 'emery', 'flint'],
};

const FLAG_ORDER: readonly ProjectFlag[] = ['simple', 'javascript', 'worker', 'ai'];
const OPTION_KEYS = new Set<string>([...FLAG_ORDER, 'targetPlatforms']);

/** Checks a platform list: not empty, known platforms, no repeats. Undefined when it is valid. */
export function platformsError(platforms: unknown): string | undefined {
    if (!Array.isArray(platforms) || platforms.length === 0) { return 'Choose at least one target platform.'; }
    const unknown = platforms.filter(p => !KNOWN_PLATFORMS.includes(p as Platform));
    if (unknown.length > 0) { return `Unknown platform: ${unknown.map(String).join(', ')}.`; }
    if (new Set(platforms).size !== platforms.length) { return 'A platform is listed twice.'; }
    return undefined;
}

/**
 * The pebble-tool arguments for a validated request, from a fixed allowlist: the name is the only free text, and
 * only after PROJECT_NAME_RE. Refuses an unknown kind, an unknown option, or an option the kind does not take.
 */
export function newProjectArgs(kind: unknown, name: unknown, options: unknown = {}): { args: string[] } | { error: string } {
    if (!PROJECT_KINDS.includes(kind as ProjectKind)) { return { error: `Unknown project kind "${String(kind)}".` }; }
    const k = kind as ProjectKind;
    if (typeof name !== 'string' || !PROJECT_NAME_RE.test(name)) {
        return { error: `Invalid project name "${String(name)}". Use a letter followed by letters, digits, "-" or "_" (at most 63 characters).` };
    }
    if (typeof options !== 'object' || options === null || Array.isArray(options)) { return { error: 'Invalid options.' }; }
    const opts = options as Record<string, unknown>;
    for (const [key, value] of Object.entries(opts)) {
        if (!OPTION_KEYS.has(key)) { return { error: `Unknown option "${key}".` }; }
        if (value === undefined) { continue; }
        if (key === 'targetPlatforms') {
            if (k === 'plugin') { return { error: 'A plugin runs on the phone and has no target platforms.' }; }
            const e = platformsError(value);
            if (e) { return { error: e }; }
        } else if (typeof value !== 'boolean') {
            return { error: `Option "${key}" must be true or false.` };
        } else if (value && !KIND_FLAGS[k][key as ProjectFlag]) {
            return { error: `Option "${key}" does not apply to this kind of project.` };
        }
    }
    const flags = FLAG_ORDER.filter(f => opts[f] === true).map(f => KIND_FLAGS[k][f]!);
    return { args: k === 'package' ? ['new-package', ...flags, name] : ['new-project', `--${k}`, ...flags, name] };
}

/** Same members, whatever the order. */
export function samePlatforms(a: readonly string[], b: readonly string[]): boolean {
    return a.length === b.length && a.every(p => b.includes(p));
}

/** The chosen platforms in a few words: "all 7 platforms", "emery, gabbro", "5 of 7 platforms". */
export function platformSummary(platforms: readonly string[]): string {
    const chosen = KNOWN_PLATFORMS.filter(p => platforms.includes(p)), all = KNOWN_PLATFORMS.length;
    return chosen.length === all ? `all ${all} platforms` : chosen.length === 0 ? 'no platforms' : chosen.length <= 2 ? chosen.join(', ') : `${chosen.length} of ${all} platforms`;
}

/**
 * Sets `pebble.targetPlatforms` in package.json text, in the known order, and keeps every other byte as written.
 * Returns the text unchanged (same string) when the file already lists the same platforms. If the field is missing
 * it is added as the first entry of "pebble". The result is parsed again to prove nothing else changed.
 */
export function rewriteTargetPlatforms(text: string, platforms: readonly string[]): { text: string } | { error: string } {
    const invalid = platformsError(platforms);
    if (invalid) { return { error: invalid }; }
    let before: { pebble?: Record<string, unknown> };
    try { before = JSON.parse(text); } catch (e) { return { error: `package.json is not valid JSON: ${(e as Error).message}` }; }
    if (!before?.pebble || typeof before.pebble !== 'object') { return { error: 'package.json has no "pebble" section.' }; }
    const current = before.pebble.targetPlatforms;
    if (Array.isArray(current) && samePlatforms(current, platforms)) { return { text }; }

    const wanted = KNOWN_PLATFORMS.filter(p => platforms.includes(p));
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const indentOf = (at: number): string => /^[ \t]*/.exec(text.slice(text.lastIndexOf('\n', at - 1) + 1))![0];
    const arrayText = (base: string, unit: string): string =>
        `[${eol}${wanted.map(p => `${base}${unit}${JSON.stringify(p)}`).join(`,${eol}`)}${eol}${base}]`;
    let next: string;
    // From the key to the first "]" after it. Every "[" in valid JSON has one.
    const start = /"targetPlatforms"\s*:\s*\[/;
    const field = start.exec(text);
    if (field) {
        const end = text.indexOf(']', field.index + field[0].length) + 1;
        if (start.test(text.slice(end))) { return { error: 'package.json has more than one "targetPlatforms".' }; }
        const base = indentOf(field.index);
        const firstItem = /\n([ \t]*)"/.exec(text.slice(field.index, end));
        const unit = firstItem && firstItem[1].startsWith(base) && firstItem[1].length > base.length ? firstItem[1].slice(base.length) : '  ';
        next = text.slice(0, field.index) + field[0].slice(0, -1) + arrayText(base, unit) + text.slice(end);
    } else {
        const opens = [...text.matchAll(/"pebble"\s*:\s*\{/g)];
        if (opens.length !== 1) { return { error: 'Could not find where to add "targetPlatforms" in package.json.' }; }
        const at = opens[0].index + opens[0][0].length;
        const base = indentOf(opens[0].index);
        const unit = /\n([ \t]*)"/.exec(text.slice(at))?.[1].slice(base.length) || '  ';
        const empty = /^\s*\}/.test(text.slice(at));
        next = text.slice(0, at) + `${eol}${base}${unit}"targetPlatforms": ${arrayText(base + unit, unit)}${empty ? `${eol}${base}` : ','}` + text.slice(at);
    }

    // Prove the edit: the new list is there and nothing else differs.
    let after: { pebble?: Record<string, unknown> };
    try { after = JSON.parse(next); } catch { return { error: 'The edited package.json would not be valid JSON; it was not changed.' }; }
    const strip = (o: { pebble?: Record<string, unknown> }) => JSON.stringify({ ...o, pebble: { ...o.pebble, targetPlatforms: undefined } });
    if (JSON.stringify(after.pebble?.targetPlatforms) !== JSON.stringify(wanted) || strip(after) !== strip(before)) {
        return { error: 'The edit of package.json would have changed more than targetPlatforms; it was not changed.' };
    }
    return { text: next };
}

/** Shown for Run on a package; also the Run buttons' tooltip. */
export const PACKAGE_RUN_MESSAGE = 'A package is a library; add it to an app to run it';

/**
 * Moddable's makefile breaks on a space in the project's path (pebble-tool 5.3.2, SDK 4.44: `make: *** ... Error 22`),
 * so an Alloy build there fails. Undefined when that is not the case.
 */
export function alloySpaceProblem(project: { dir: string; projectType?: string }): string | undefined {
    return project.projectType === 'moddable' && project.dir.includes(' ')
        ? 'Alloy projects do not build in a folder path that contains a space (a limit of the Moddable build). Move the project to a folder without spaces.'
        : undefined;
}
