import { OperationResult, PebbleWorkflow, WindowButtons, WorkflowEvents } from './pebble.js';
import { SharedWork } from './shared-work.js';
import { WatchConnection, WatchDeployment, WatchEvents, connectionArgs } from './watch.js';

/** What a window is told; only about its own work. */
export type WindowEvents = Pick<WorkflowEvents, 'onState' | 'onCrash'> & Pick<WatchEvents, 'onWatchState'> & { onOutput(channel: 'build' | 'logs' | 'watch', text: string): void };

/** The work of one IDE window. */
export interface WorkbenchWindow<C> {
    readonly id: string;
    readonly workflow: PebbleWorkflow;
    readonly watch: WatchDeployment;
    readonly buttons: WindowButtons;
    /** Undefined while the window is disconnected. */
    client: C | undefined;
    /** It said that it closes or reloads, so it does not come back. */
    closing: boolean;
    grace?: ReturnType<typeof setTimeout>;
}

const refused = (message: string, action?: string): OperationResult => ({ ok: false, diagnostics: [{ severity: 'error', message, action }] });

/**
 * The windows connected to the one backend, each with its own workflow and watch deployment. Closing or
 * reloading a window ends its work only. A window that disconnects without a word (its connection dropped, or
 * it crashed) keeps its work for `graceMs`, in which it can come back with its id.
 */
export class WorkbenchWindows<C extends WindowEvents> {
    readonly shared = new SharedWork();
    protected readonly windows = new Set<WorkbenchWindow<C>>();

    constructor(protected readonly graceMs = 30_000,
        protected readonly newWorkflow = (events: WorkflowEvents, shared: SharedWork) => new PebbleWorkflow(events, shared),
        protected readonly newWatch = (events: WatchEvents) => new WatchDeployment(events)) { }

    get clients(): C[] { return [...this.windows].flatMap(w => w.client ?? []); }

    /** The window with this id (one per page load), new or connected again. */
    attach(id: string, client: C): WorkbenchWindow<C> {
        const known = [...this.windows].find(w => w.id === id && !w.closing);
        if (known) {
            clearTimeout(known.grace);
            known.client = client;
            client.onState(known.workflow.state);
            client.onWatchState(known.watch.state);
            return known;
        }
        const account = [...this.windows].map(w => w.watch.state.account).find(a => a.state !== 'unknown');
        const window: { client: C | undefined } = { client };
        const workflow = this.newWorkflow({
            onOutput: (channel, text) => window.client?.onOutput(channel, text),
            onState: state => window.client?.onState(state),
            onCrash: report => window.client?.onCrash?.(report),
        }, this.shared);
        const watch = this.newWatch({
            onOutput: (channel, text) => window.client?.onOutput(channel, text),
            onCrash: report => window.client?.onCrash?.(report),
            onWatchState: state => {
                window.client?.onWatchState(state);
                // The account belongs to the runtime, not to a window.
                for (const other of this.windows) { if (other.watch !== watch) { other.watch.adoptAccount(state.account); } }
            },
        });
        const added: WorkbenchWindow<C> = Object.assign(window, { id, workflow, watch, buttons: new WindowButtons(workflow), closing: false });
        this.windows.add(added);
        if (account) { watch.adoptAccount(account); }
        return added;
    }

    /** The window closes or reloads: stops what it started, and nothing else. */
    async close(window: WorkbenchWindow<C>): Promise<void> {
        window.closing = true;
        await Promise.all([window.workflow.stopAll().catch(() => undefined), window.watch.dispose()]);
    }

    /** The connection of `client` ended. */
    detach(window: WorkbenchWindow<C>, client: C): void {
        // The window may be connected again already.
        if (window.client !== client) { return; }
        window.client = undefined;
        // The watch buttons it holds are let go at once: a lost window sends no release.
        void window.buttons.releaseAll();
        if (window.closing) { void this.end(window); return; }
        window.grace = setTimeout(() => void this.end(window), this.graceMs);
        window.grace.unref?.();
    }

    /** What it uses stays noted until it has really stopped. */
    protected async end(window: WorkbenchWindow<C>): Promise<void> {
        await this.close(window);
        await window.workflow.whenIdle();
        await window.workflow.dispose();
        this.windows.delete(window);
    }

    /** For backend shutdown. */
    async dispose(): Promise<void> {
        await Promise.all([...this.windows].flatMap(w => [w.workflow.dispose(), w.watch.dispose()]));
    }

    // ---- What concerns every window ----

    /** What windows other than `me` do or run, as a sentence; undefined when they are idle. */
    busyElsewhere(me: WorkbenchWindow<C>): string | undefined {
        return this.shared.busyOthers(me.workflow) ?? this.watchBusyElsewhere(me);
    }

    /**
     * The work of other windows, or a Runtime Setup, that quitting the app would interrupt. Running emulators and log
     * streams do not count: quitting stops them (`updateRestartBlocker` says the same of the own window).
     */
    unfinishedElsewhere(me: WorkbenchWindow<C>): string | undefined {
        return this.shared.blocked() ?? this.shared.busyOthers(me.workflow, false) ?? this.watchBusyElsewhere(me, false);
    }

    protected watchBusyElsewhere(me: WorkbenchWindow<C>, logStreams = true): string | undefined {
        for (const { watch } of this.others(me)) {
            const { phase, logs } = watch.state;
            if (phase === 'signingIn') { return 'Another Workbench window has a Pebble sign-in open.'; }
            if (phase !== 'idle') { return 'Another Workbench window is installing on a watch.'; }
            if (logStreams && logs !== 'off') { return 'Another Workbench window is streaming the logs of a watch.'; }
        }
        return undefined;
    }

    protected others(me: WorkbenchWindow<C>): WorkbenchWindow<C>[] { return [...this.windows].filter(w => w !== me); }

    /** Why the runtime cannot be replaced now, or undefined when every window is idle. */
    runtimeInUse(me: WorkbenchWindow<C>): string | undefined {
        const { workflow, watch } = me;
        if (workflow.state.operation !== 'none' || workflow.use.platforms.length > 0 || watch.state.phase !== 'idle' || watch.state.logs !== 'off') {
            return 'Stop the emulators and any running operation or watch log first.';
        }
        const busy = this.busyElsewhere(me);
        return busy && `${busy} Stop it in that window first.`;
    }

    /** Why an SDK or pebble-tool change cannot start because of a watch; the rest is the workflow's own check. */
    watchInUse(me: WorkbenchWindow<C>): OperationResult | undefined {
        if (me.watch.state.phase !== 'idle' || me.watch.state.logs !== 'off') { return refused('A watch operation or watch log is running, so nothing was changed.', 'Stop it first.'); }
        const busy = this.watchBusyElsewhere(me);
        return busy ? refused(`${busy} Nothing was changed.`, 'Stop it in that window first.') : undefined;
    }

    /**
     * Why a sign-in, installation or watch log cannot start now because of a version change (pebble-tool and the
     * account it uses are being replaced then) or another window: one sign-in at a time, none beside an
     * installation, and one window per watch connection.
     */
    watchRefusal(me: WorkbenchWindow<C>, use: 'signIn' | WatchConnection): OperationResult | undefined {
        if ([...this.windows].some(w => w.workflow.state.operation === 'versions')) { return refused('Wait until the version change has finished.'); }
        let connection: string | undefined;
        // An invalid address is reported by the installation itself.
        try { connection = use === 'signIn' ? undefined : connectionArgs(use).join(' '); } catch { /* see above */ }
        for (const { watch } of this.others(me)) {
            const { phase } = watch.state;
            if (phase === 'signingIn') { return refused('A sign-in is open in another Workbench window.', 'Finish or cancel it there first.'); }
            if (use === 'signIn' && phase !== 'idle') { return refused('Another Workbench window is installing on a watch.', 'Wait for it, or cancel it there.'); }
            if (connection !== undefined && watch.connection === connection) {
                return refused(`Another Workbench window uses this watch connection (${phase === 'idle' ? 'its log stream' : 'an installation'}).`, 'Stop it in that window first.');
            }
        }
        return undefined;
    }
}
