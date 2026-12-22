/**
 * What is newer than what is installed, and running several version changes in a row. The frontend uses
 * this too, so it imports nothing of Node.
 */
export const compareVersions = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true });

const STABLE_RE = /^\d{1,3}(\.\d{1,3}){1,2}$/;

/** The newest release; betas and pre-releases are never offered as an update. */
export const newestStable = (list: readonly string[]): string | undefined =>
    list.filter(v => STABLE_RE.test(v)).sort((a, b) => compareVersions(b, a))[0];

export type UpdateState =
    | { state: 'newer'; version: string }
    | { state: 'current' }
    | { state: 'unchecked' }
    | { state: 'failed'; error: string };

/** What the last two checks said about the SDK or pebble-tool. */
export interface UpdateSources {
    /** The list from "Check for versions"; undefined until the user asked for it. */
    listed?: readonly string[];
    listError?: string;
    /** The startup check; undefined until it answered. */
    startup?: { version?: string; error?: string };
}

/** The list is newer than the startup check, so it wins; when it failed, what the startup check found still stands. */
export function updateState(installed: readonly string[], { listed, listError, startup }: UpdateSources): UpdateState {
    const usable = listed && !listError;
    const next = usable ? newestStable(listed) : startup?.version;
    if (next && installed.length && installed.every(v => compareVersions(v, next) < 0)) { return { state: 'newer', version: next }; }
    if (usable) { return { state: 'current' }; }
    const error = listError ?? startup?.error;
    return error ? { state: 'failed', error } : startup ? { state: 'current' } : { state: 'unchecked' };
}

export interface ChangeResult { ok: boolean; text: string }

/**
 * Runs the changes one after another and stops at the first that fails or when `cancelled` says so. The text
 * says what was done, why it stopped and what was therefore not started.
 */
export async function runInOrder<T>(steps: readonly T[], run: (step: T, index: number) => Promise<ChangeResult>, name: (step: T) => string, cancelled: () => boolean = () => false): Promise<ChangeResult & { failed?: T }> {
    const texts: string[] = [];
    for (const [i, step] of steps.entries()) {
        const stopped = cancelled();
        const result = stopped ? { ok: false, text: 'Cancelled.' } : await run(step, i);
        texts.push(result.text);
        if (!result.ok) {
            const rest = steps.slice(stopped ? i : i + 1).map(name);
            if (rest.length) { texts.push(`Not started: ${rest.join(', ')}.`); }
            return { ok: false, text: texts.join(' '), failed: step };
        }
    }
    return { ok: true, text: texts.join(' ') };
}
