/**
 * Values of the Emulator panel that are sent as soon as they are finished, without an Apply button: what is being
 * edited, what is being sent, and one request at a time for each value of each emulator. What the watch has is not
 * kept here; the caller passes it in, so a failed change falls back to it by itself.
 */

/** A value's fields as its inputs show them. '' is one that the watch was not given from here. */
export type Fields = Record<string, string>;

export interface LiveValue {
    /** The fields as they are shown from now on (a typed 042 becomes 42). */
    fields: Fields;
    send(): Promise<boolean>;
}

/** What the fields give: the value, why they cannot be sent, or undefined while a field that is still to come is missing. */
export type ReadFields = (fields: Fields) => LiveValue | string | undefined;

export class LiveValues {
    protected readonly drafts = new Map<string, Fields>();
    protected readonly requests = new Map<string, LiveValue>();
    protected readonly sending = new Set<string>();

    constructor(protected readonly changed: () => void) { }

    /** What the emulator has, or gets with the request on its way. */
    base(emulator: string, key: string, known: Fields): Fields {
        return { ...known, ...this.requests.get(`${emulator} ${key}`)?.fields };
    }

    /** What the inputs show: what is being edited, else what is being sent, else what the emulator has. */
    fields(emulator: string, key: string, known: Fields): Fields {
        return { ...this.base(emulator, key, known), ...this.drafts.get(key) };
    }

    editing(key: string): boolean { return this.drafts.has(key); }

    edit(key: string, change: Fields): void {
        this.drafts.set(key, { ...this.drafts.get(key), ...change });
        this.changed();
    }

    /** Forgets what is being edited: one value, or every value when another emulator is shown. */
    discard(key?: string): void {
        if (key === undefined) { this.drafts.clear(); } else { this.drafts.delete(key); }
        this.changed();
    }

    /**
     * Editing is finished: with Enter or by letting go of a slider, or by leaving the value (`leaving`). Sends it
     * unless it is unchanged or invalid. Returns why it is invalid; leaving then gives up the edit, Enter keeps it.
     */
    finish(emulator: string, key: string, known: Fields, read: ReadFields, leaving = false): string | undefined {
        const draft = this.drafts.get(key), base = this.base(emulator, key, known);
        if (!draft) { return undefined; }
        if (Object.entries(draft).every(([k, v]) => v === base[k])) { this.discard(key); return undefined; }
        const value = read({ ...base, ...draft });
        if (typeof value === 'string') {
            if (leaving) { this.discard(key); }
            return value;
        }
        if (value) {
            this.drafts.delete(key);
            this.set(emulator, key, known, value);
        }
        return undefined;
    }

    /** Sends a value unless the emulator has it. While one is on its way, a later one only replaces the one sent next. */
    set(emulator: string, key: string, known: Fields, value: LiveValue): void {
        const id = `${emulator} ${key}`, base = this.base(emulator, key, known);
        if (Object.entries(value.fields).some(([k, v]) => v !== base[k])) {
            this.requests.set(id, value);
            if (!this.sending.has(id)) { void this.send(id); }
        }
        this.changed();
    }

    protected async send(id: string): Promise<void> {
        this.sending.add(id);
        for (let value = this.requests.get(id); value; value = this.requests.get(id)) {
            // The sender reports a failure; here it only means that the value is not the emulator's.
            await value.send().catch(() => false);
            if (this.requests.get(id) === value) { this.requests.delete(id); }
        }
        this.sending.delete(id);
        this.changed();
    }
}

/** Whether a text is a whole number within the limits. */
export const isWhole = (text: string | undefined, min: number, max: number): boolean =>
    /^\d+$/.test(text?.trim() ?? '') && Number(text) >= min && Number(text) <= max;
