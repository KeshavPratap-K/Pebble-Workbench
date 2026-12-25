/** Which problem each open notification is about, so that it can be closed when that is solved. No UI here, so that it can be tested. */

export interface NotificationAbout {
    /** The problem, such as `build` or `emulator/emery/start`. */
    kind?: string;
    /** Closes the notification after this many milliseconds, also when it has buttons. */
    closeAfter?: number;
}

/** How long a notification that something was saved stays. */
export const SAVED_MS = 30_000;

/** `emulator` is the emulator's platform or its id (platform and number). */
export const emulatorKind = (emulator: string | undefined, action?: string) =>
    `emulator/${emulator?.replace(/-\d+$/, '') ?? 'none'}${action ? `/${action}` : ''}`;

export class NotificationKinds {
    protected readonly open = new Map<string, { kind?: string; timer?: ReturnType<typeof setTimeout> }>();

    /** `close` closes one notification; `closed` may be called from it. */
    constructor(protected readonly close: (id: string) => void) { }

    /** A notification is shown. The same one shown again is about what it was shown for last, and its time starts again. */
    shown(id: string, { kind, closeAfter }: NotificationAbout = {}): void {
        this.closed(id);
        if (!kind && !closeAfter) { return; }
        this.open.set(id, { kind, timer: closeAfter ? setTimeout(() => this.close(id), closeAfter) : undefined });
    }

    closed(id: string): void {
        clearTimeout(this.open.get(id)?.timer);
        this.open.delete(id);
    }

    /** Closes the notifications about `kind`, and about what is below it: `emulator/emery` has `emulator/emery/start`. */
    clear(kind: string): void {
        for (const [id, about] of [...this.open]) {
            if (about.kind === kind || about.kind?.startsWith(`${kind}/`)) { this.closed(id); this.close(id); }
        }
    }
}
