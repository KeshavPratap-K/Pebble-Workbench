import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { CommandService } from '@theia/core/lib/common/command';
import { ClipboardService } from '@theia/core/lib/browser/clipboard-service';
import { WindowService } from '@theia/core/lib/browser/window/window-service';
import { FrontendApplicationContribution, OnWillStopAction } from '@theia/core/lib/browser';
import { FileDialogService } from '@theia/filesystem/lib/browser';
import { RecoveryAction, SetupEvent, SetupResult, SetupSnapshot, PebbleWorkbenchService } from '../common/pebble-runtime-protocol.js';
import { applyEvent, diagnosticsText, isSettled, replay, viewOf } from '@pebble-workbench/core/lib/setup-view';
import { confirmAction } from './pebble-dialog.js';
import { PebbleModel } from './pebble-model.js';
import { OPEN_RUNTIME_TERMINAL } from './pebble-terminal.js';
import { RuntimeSetupDialog } from './pebble-runtime-setup.js';

/** How long a closing window waits for the cleanup of its setup (measured: about 5 s). What is left then is offered at the next start. */
const CLOSE_CLEANUP_MS = 30_000;

/**
 * The Runtime Setup wizard's state, outside the dialog: the backend's snapshot, kept current by its events,
 * and the operations the wizard may call. It never invents progress and never sets Ready; it only folds in
 * what the backend sent (stale events of another transaction are dropped by `applyEvent`). Because it lives
 * outside the dialog, closing and reopening the wizard shows the same running setup, and the status bar and
 * the window-close guard see it too.
 */
@injectable()
export class RuntimeSetupController implements FrontendApplicationContribution {
    @inject(PebbleWorkbenchService) readonly service!: PebbleWorkbenchService;
    @inject(PebbleModel) readonly model!: PebbleModel;
    @inject(CommandService) protected readonly commands!: CommandService;
    @inject(ClipboardService) readonly clipboard!: ClipboardService;
    @inject(WindowService) readonly windowService!: WindowService;
    @inject(FileDialogService) readonly fileDialogs!: FileDialogService;

    /** The running or last setup of this window, until the user leaves its result. */
    snapshot: SetupSnapshot | undefined;
    /** A start or a recovery call is in flight (guards double clicks). */
    starting = false;
    /** A cancel request is in flight. */
    cancelling = false;
    /** The last refusal that had no transaction (trust missing, busy, ...). */
    refusal = '';
    /** The setup this window started. Every window shows a running setup, but only this one cancels it by closing. */
    protected startedHere: string | undefined;
    /** The snapshot ended through Clean up, not a cancel. */
    recovered = false;
    protected buffered: SetupEvent[] = [];
    protected expecting = false;
    protected dialog: RuntimeSetupDialog | undefined;
    protected readonly changed = new Emitter<void>();
    readonly onDidChange: Event<void> = this.changed.event;

    @postConstruct()
    protected init(): void {
        this.model.onDidSetupEvent(event => this.onEvent(event));
    }

    protected fire(): void { this.changed.fire(); }

    /** A transaction is in flight: nothing may be started, the window should not close silently. */
    get active(): boolean {
        return this.starting || (!!this.snapshot?.transactionId && !isSettled(this.snapshot.state));
    }
    get view() { return this.snapshot ? viewOf(this.snapshot) : undefined; }

    /** What stops the runtime from being replaced now (the backend checks the same rule again). */
    inUseReason(): string | undefined {
        const { state, watch } = this.model;
        if (state.operation !== 'none') { return 'A build, run or other operation is in progress.'; }
        if ((state.emulators?.length ?? 0) > 0) { return 'An emulator is running.'; }
        if (watch.phase !== 'idle' || watch.logs !== 'off') { return 'A watch deployment or its log is running.'; }
        return undefined;
    }

    /** Stops what `inUseReason` names; only on the user's click. */
    async stopEverything(): Promise<void> {
        await this.service.cancelWatch().catch(() => undefined);
        await this.service.stopWatchLogs().catch(() => undefined);
        await this.service.stop().catch(() => undefined);
        await this.service.stopAll().catch(() => undefined);
        this.fire();
    }

    protected onEvent(event: SetupEvent): void {
        if (this.expecting) { this.buffered.push(event); }
        if (!this.snapshot) { return; }
        const next = applyEvent(this.snapshot, event);
        if (next === this.snapshot) { return; }
        this.snapshot = next;
        this.fire();
        // Events carry the state, the stages and the log. The check rows, the archive and distribution summaries and the
        // cleanup details live in the backend's snapshot, which is taken again when they can have changed.
        if ((event.kind === 'state' && isSettled(event.state)) || (event.kind === 'stage' && ['archive', 'inspect', 'validate'].includes(event.stage.id))) { this.scheduleSync(); }
        if (event.kind === 'state' && event.state === 'ready') {
            // The backend committed the runtime: the toolbar and the checks follow its status.
            void this.commands.executeCommand('pebble.checkRuntime', false);
        }
    }

    /** Takes the backend's own view (a running, failed or interrupted setup); changes nothing there. */
    async refresh(): Promise<SetupSnapshot> {
        const fresh = await this.service.setupState();
        if (!this.starting) {
            this.snapshot = this.adopt(fresh);
            this.fire();
        }
        return fresh;
    }

    protected syncTimer: ReturnType<typeof setTimeout> | undefined;
    protected scheduleSync(): void {
        if (this.syncTimer) { return; }
        this.syncTimer = setTimeout(() => { this.syncTimer = undefined; void this.sync(); }, 120);
    }

    /** Takes the backend's snapshot of the same transaction when it is not older than ours; never swaps in another transaction. */
    protected async sync(): Promise<void> {
        const mine = this.snapshot;
        if (!mine?.transactionId || this.starting) { return; }
        const fresh = await this.service.setupState().catch(() => undefined);
        if (!fresh || fresh.transactionId !== mine.transactionId || !this.snapshot || this.snapshot.transactionId !== mine.transactionId || fresh.seq < this.snapshot.seq) { return; }
        this.snapshot = fresh;
        this.fire();
    }

    /** An idle snapshot with no transaction means there is nothing to show. */
    protected adopt(fresh: SetupSnapshot): SetupSnapshot | undefined {
        return fresh.transactionId || fresh.busyElsewhere || fresh.state !== 'idle' ? fresh : undefined;
    }

    /** Leaves a result behind (Back to the methods, Done); the backend keeps its record until the next setup. */
    dismiss(): void {
        this.snapshot = undefined;
        this.refusal = '';
        this.recovered = false;
        this.fire();
    }

    /** Runs one start call. The events that arrive before it returns are held and replayed on the snapshot it produced. */
    async start(call: () => Promise<SetupResult>): Promise<SetupResult> {
        if (this.active) { return { ok: false, reason: 'A setup is already running.' }; }
        this.starting = true;
        this.refusal = '';
        this.recovered = false;
        this.expecting = true;
        this.buffered = [];
        this.fire();
        let result: SetupResult;
        try {
            result = await call();
        } catch (e) {
            result = { ok: false, reason: `The request failed: ${(e as Error).message}` };
        }
        try {
            if (result.transactionId || result.ok) {
                this.startedHere = result.transactionId;
                try {
                    const fresh = this.adopt(await this.service.setupState());
                    this.snapshot = fresh && replay(fresh, this.buffered);
                    this.startedHere ??= this.snapshot?.transactionId;
                } catch (e) {
                    // The setup began, but its state could not be read: say so instead of showing no setup at all.
                    this.refusal = `The setup started, but its state could not be read: ${(e as Error).message}`;
                }
            } else {
                this.refusal = result.failure?.message ?? result.reason ?? result.needs?.message ?? 'Setup could not start.';
                if (result.failure) { this.snapshot = undefined; }
            }
        } finally {
            this.expecting = false;
            this.buffered = [];
            this.starting = false;
            this.fire();
        }
        return result;
    }

    openTerminal(): void { void this.commands.executeCommand(OPEN_RUNTIME_TERMINAL); }

    startFresh(): Promise<SetupResult> { return this.start(() => this.service.startFreshSetup()); }

    /** Cancels the running setup (the caller confirmed). The cleanup that follows arrives as events. */
    async cancel(): Promise<void> {
        const tx = this.snapshot?.transactionId;
        if (!tx || this.cancelling || !this.view?.canCancel) { return; }
        this.cancelling = true;
        this.fire();
        try {
            const result = await this.service.cancelSetup(tx);
            if (!result.ok) { this.refusal = result.reason ?? 'The setup could not be cancelled.'; }
        } catch (e) {
            this.refusal = `Cancel failed: ${(e as Error).message}`;
        } finally {
            this.cancelling = false;
            this.fire();
        }
    }

    /** Clean up, or clean up and start again, for an interrupted or failed setup. The backend allows only what it offered. */
    async recover(action: RecoveryAction): Promise<SetupResult> {
        const current = this.snapshot;
        if (this.active || !current) { return { ok: false, reason: 'Nothing to recover.' }; }
        const tx = current.interrupted?.transactionId ?? current.transactionId;
        const result = await this.start(async () => {
            // The call returns when the cleanup is over; its events carry the interrupted setup's id.
            this.snapshot = { ...current, state: 'rolling-back', interrupted: undefined, failure: undefined, cleanup: undefined, log: [] };
            this.fire();
            return this.service.recoverSetup(action, tx);
        });
        this.recovered = action !== 'finish';
        // A refused or failed call leaves the optimistic "cleaning up" state above; the backend's own record replaces it.
        if (!this.snapshot || (!result.ok && !result.transactionId)) { await this.refresh().catch(() => undefined); }
        this.fire();
        return result;
    }

    async copyDiagnostics(): Promise<void> {
        if (this.snapshot) { await this.clipboard.writeText(diagnosticsText(this.snapshot)); }
    }

    /** Opens the wizard, or brings back the one that is open. */
    async open(): Promise<void> {
        if (this.dialog) { return; }
        this.dialog = new RuntimeSetupDialog(this);
        try { await this.dialog.open(); } finally { this.dialog = undefined; }
    }

    // ---- Closing the window that started a setup follows Cancel ----

    protected get isOwn(): boolean { return !!this.snapshot?.transactionId && this.snapshot.transactionId === this.startedHere; }

    /** The window that started the running setup asks before it closes; then `cancelOnClose` runs. */
    onWillStop(): OnWillStopAction | undefined {
        if (!this.active || !(this.starting || this.isOwn) || !this.view?.closeMeansCancel) { return undefined; }
        // Not `true`: Theia then keeps the window open without a word.
        return {
            reason: 'Runtime Setup is running',
            action: () => confirmAction({
                title: 'Close window', question: 'Stop the setup and close this window?',
                text: 'The setup was started in this window and is still running. Closing the window stops it' + (this.model.nativeRuntime ? '. What is already installed stays.' : ' and removes what it created.'),
                ok: 'Stop and close', danger: true,
            }),
        };
    }

    /**
     * Cancels the setup of this window when nothing keeps the window open any more, and waits a while for the backend to
     * remove what was created: with the last window the backend ends too. Not `onStop`, whose calls no longer arrive.
     */
    async cancelOnClose(): Promise<void> {
        if (!this.isOwn || !this.view?.canCancel) { return; }
        await this.cancel();
        for (const end = Date.now() + CLOSE_CLEANUP_MS; this.active && Date.now() < end;) { await new Promise(resolve => setTimeout(resolve, 200)); }
    }
}
