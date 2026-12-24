import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathKey } from './host-path.js';
import type { Diagnostic, Operation, OperationResult, PebbleWorkflow, Platform } from './pebble.js';

/** What one workflow uses now, for the others that share the runtime with it. */
export interface WorkflowUse {
    operation: Operation;
    /** Nothing else may run beside this operation (SDK change, Reset, screenshots of every platform). */
    exclusive: boolean;
    /** The project folder the operation works in, as folderKey gives it. */
    folder?: string;
    /** Platforms with a running emulator, or one that starts or is being replaced. */
    platforms: Platform[];
    emulators: number;
    /** Processes ("pid name") and VNC displays of its emulators; a display also before its processes are known. */
    processes: string[];
    displays: number[];
}

const DOING: Record<Exclude<Operation, 'none'>, string> = {
    creating: 'creating a project', building: 'building', cleaning: 'cleaning', installing: 'installing into an emulator', stopping: 'stopping an emulator',
    versions: 'changing the SDK or pebble-tool', screenshots: 'taking screenshots of every platform',
};

/** One key per folder on disk: two spellings of a path, or a link to it, are the same project. */
export function folderKey(dir: string): string {
    let real = dir;
    try { real = fs.realpathSync.native(dir); } catch { /* not there yet (a new project) */ }
    return pathKey(path.resolve(real));
}

const refused = (message: string, action: string): OperationResult => ({ ok: false, diagnostics: [{ severity: 'error', message, action } satisfies Diagnostic] });

/**
 * What the workflows of several windows share: one distribution, in which pebble-tool runs one emulator per
 * platform and keeps all of them in one file, and the project folders. Every check here is synchronous, and the
 * caller notes its own claim (operation, folder, platform) before it awaits anything, so two windows cannot both pass.
 */
export class SharedWork {
    readonly workflows = new Set<PebbleWorkflow>();
    /** The SDK that builds now, as of the last runtime check. */
    activeSdk: string | undefined;
    /** Refreshes of compile_commands.json that run now, by folder: a build of that folder waits for them. */
    readonly refreshes = new Map<string, Promise<unknown>>();
    /** Why no operation may start in any window (a running Runtime Setup); set by the backend. */
    blocked: () => string | undefined = () => undefined;
    protected starter: PebbleWorkflow | undefined;

    protected others(me?: PebbleWorkflow): PebbleWorkflow[] { return [...this.workflows].filter(w => w !== me); }

    /** What another window does or (with `emulators`) runs, as a sentence, or undefined when all others are idle. */
    busyOthers(me?: PebbleWorkflow, emulators = true): string | undefined {
        for (const { use, projectName } of this.others(me)) {
            const what = [
                ...use.operation === 'none' ? [] : [`is ${DOING[use.operation]}${projectName && use.folder ? ` (${projectName})` : ''}`],
                ...emulators && use.platforms.length ? [`uses the ${use.platforms.join(', ')} emulator${use.platforms.length > 1 ? 's' : ''}`] : [],
            ];
            if (what.length) { return `Another Workbench window ${what.join(' and ')}.`; }
        }
        return undefined;
    }

    /** Why `me` cannot start an operation in `folder` now because of another window, or undefined when it can. */
    refusal(me: PebbleWorkflow, exclusive: boolean, folder: string | undefined): OperationResult | undefined {
        const blocked = this.blocked();
        if (blocked) { return refused(blocked, 'Wait for it or cancel it first.'); }
        const alone = this.others(me).find(w => w.use.exclusive);
        if (alone) { return refused(`Another Workbench window is ${DOING[alone.use.operation as keyof typeof DOING]}.`, 'Wait for it to finish.'); }
        const busy = exclusive ? this.busyOthers(me) : undefined;
        if (busy) { return refused(`${busy} Nothing was changed.`, 'Stop it in that window first.'); }
        const same = folder && this.others(me).find(w => w.use.folder === folder);
        if (same) { return refused(`Another Workbench window is ${DOING[same.use.operation as keyof typeof DOING]} in this project folder.`, 'Wait for it to finish, or stop it in that window.'); }
        return undefined;
    }

    /** Whether another window's operation in `folder`, or one that must run alone, keeps `me` from running waf there. */
    folderInUse(me: PebbleWorkflow, folder: string): boolean {
        return this.others(me).some(w => w.use.exclusive || w.use.folder === folder);
    }

    /** The other window whose emulator of `platform` runs, starts or is being replaced. */
    holderOf(platform: Platform, me: PebbleWorkflow): PebbleWorkflow | undefined {
        return this.others(me).find(w => w.use.platforms.includes(platform));
    }

    get emulatorCount(): number { return [...this.workflows].reduce((n, w) => n + w.use.emulators, 0); }
    get displays(): number[] { return [...this.workflows].flatMap(w => w.use.displays); }
    othersEmulators(me: PebbleWorkflow): { processes: string[]; displays: number[] } {
        const uses = this.others(me).map(w => w.use);
        return { processes: uses.flatMap(u => u.processes), displays: uses.flatMap(u => u.displays) };
    }

    /** Another window starts emulators now, so a process that no window lists may be one of its. */
    startingElsewhere(me: PebbleWorkflow): boolean {
        return (this.starter !== undefined && this.starter !== me) || this.others(me).some(w => w.use.exclusive);
    }

    /**
     * Runs `body` when no other window starts an emulator: each start of pebble-tool rewrites its whole record of
     * emulators (so of two at once one is lost), and display numbers are free only until the next start takes them.
     * Undefined when `cancelled` while it waited.
     */
    async startAlone<T>(me: PebbleWorkflow, cancelled: () => boolean, waiting: () => void, body: () => Promise<T>): Promise<T | undefined> {
        if (this.starter) { waiting(); }
        while (this.starter) {
            await new Promise(resolve => setTimeout(resolve, 100));
            if (cancelled()) { return undefined; }
        }
        this.starter = me;
        try { return await body(); } finally { this.starter = undefined; }
    }
}
