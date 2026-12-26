import { CrashReport, CrashWatcher, InstalledBuild, explainCrash, installedBuild } from './crash.js';
import { pcTimeZone } from './device.js';
import { PbwFileError, copyPbwFile, removePbwCopy } from './pbw-file.js';
import { Diagnostic, OperationResult, lastLine, stripAnsi, toLinuxPath } from './pebble.js';
import { LOST_RE, WATCH_LINK } from './watch-link.js';
import { RUNTIME, WslProcess, WslResult, WslRunOptions, startPebbleUserProcess } from './wsl.js';

/**
 * A physical watch through the phone's Developer Connection, with the official commands of pebble-tool
 * 5.3.0 only: `login`, `login --status`, `install` and `logs` with --cloudpebble or --phone <ip>. The
 * `install` and `logs` run through a small script (watch-link.ts) that notices a lost connection. The
 * account's credentials stay with pebble-tool in the managed runtime: nothing here reads them, and what
 * a sign-in prints is never forwarded. Independent of PebbleWorkflow, so Stop and the emulator do not
 * touch it, and the other way round. Each window has its own; the account is the same for all (windows.ts).
 */

export type WatchConnection =
    /** The CloudPebble proxy; needs a Pebble account signed in here and in the phone app. */
    | { kind: 'cloudpebble' }
    /** Directly to the phone app's LAN connection: IPv4 address, optionally with a port (default 9000). */
    | { kind: 'phone'; address: string };

export type WatchPhase = 'idle' | 'signingIn' | 'connecting' | 'waitingForPhone' | 'waitingForWatch' | 'installing';

/**
 * What `pebble login --status` says. `signedIn`: Pebble's server accepted the stored sign-in just now.
 * `unverified`: one is stored, but that check failed. None of them says anything about a watch.
 */
export interface WatchAccount {
    state: 'unknown' | 'signedOut' | 'signedIn' | 'unverified';
    email?: string;
    detail?: string;
}

export type WatchOutcome = 'installed' | 'authRequired' | 'authFailed' | 'connectionFailed' | 'timeout' | 'unsupportedPlatform'
    | 'connectionLost' | 'missingArtifact' | 'cancelled' | 'failed' | 'unverified';

export interface WatchState {
    phase: WatchPhase;
    /** `waiting`: the command runs, but no log line has arrived yet (it does not say when it is connected). */
    logs: 'off' | 'waiting' | 'receiving';
    account: WatchAccount;
    /** How the last install ended. */
    last?: { outcome: WatchOutcome; message: string; action?: string };
}

export type WatchResult = OperationResult & { outcome: WatchOutcome };

export interface WatchEvents {
    onOutput(channel: 'watch', text: string): void;
    onWatchState(state: WatchState): void;
    /** As in WorkflowEvents. */
    onCrash?(report: CrashReport): void;
}

/**
 * Longest time in each phase. pebble-tool itself waits without a limit for the proxy's phone, 15 s for the watch and
 * 300 s for the install, which a slow watch may need. A connection that is gone ends earlier (watch-link.ts):
 * `silent` is the time without a sign of life from the network, enough for a phone that changes its Wi-Fi access
 * point; `quiet` the time for the phone behind CloudPebble to say something, plus that for the app at 2 KB/s.
 * `killing` is how long a stopped command may take to end before nothing waits for it any more.
 */
export const WATCH_TIMEOUTS = {
    signingIn: 300_000, connecting: 45_000, waitingForPhone: 90_000, waitingForWatch: 30_000, installing: 320_000,
    silent: 30_000, quiet: 60_000, killing: 3000,
};

/** Returns the normalized address, or throws with the reason. pebble-tool takes IPv4 only (it splits at ":"). */
export function parsePhoneAddress(text: string): string {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?::(\d{1,5}))?$/.exec(text.trim());
    if (!m) { throw new Error('Enter the phone\'s IPv4 address, for example 192.168.1.20.'); }
    const octets = m.slice(1, 5).map(Number), port = m[5] === undefined ? undefined : Number(m[5]);
    if (octets.some(o => o > 255) || octets[0] === 0 || octets[0] >= 224) { throw new Error(`${octets.join('.')} is not the address of a device.`); }
    if (port !== undefined && (port < 1 || port > 65535)) { throw new Error('The port must be 1 to 65535.'); }
    return octets.join('.') + (port === undefined ? '' : `:${port}`);
}

export const connectionArgs = (connection: WatchConnection): string[] =>
    connection.kind === 'cloudpebble' ? ['--cloudpebble'] : ['--phone', parsePhoneAddress(connection.address)];

/** These select a connection too, and can win over the argument (official docs), so they are removed. */
const CONNECTION_VARIABLES = ['PEBBLE_PHONE', 'PEBBLE_CLOUDPEBBLE', 'PEBBLE_EMULATOR', 'PEBBLE_QEMU', 'PEBBLE_ADB', 'PEBBLE_BT_SERIAL'];

/** pebble-tool prints no tokens here; this is for error texts of servers and libraries. */
export const redact = (text: string) => text.replace(/eyJ[\w-]+(\.[\w-]+)*/g, '<token>').replace(/\b((?:[a-z]+_)?(?:key|token|code)=)[^&\s'")]+/gi, '$1<hidden>');

const PHONE_HELP = 'In the Pebble app on the phone, open Devices, the watch\'s menu, and turn on Dev Connection.';
const LAN_HELP = 'In the Pebble app on the phone, turn on Settings > Phone > Connectivity > Use LAN developer connection, then turn Dev Connection in the menu of the watch off and on. Use the address shown there, and keep the phone and this PC in the same network.';

/** Whether a line says that a .pbw file does not exist. Plain searches: one regular expression for this gets slow when the phrase repeats. */
const missingPbw = (output: string) => output.split(/[\r\n]/).some(line => {
    const at = line.indexOf('No such file or directory: ');
    return at >= 0 && line.includes('.pbw', at);
});

/** What the output of `pebble install` or `pebble logs` means once the command has ended without success. `chosenFile`: the app is a .pbw that the user chose, not a build of the project. */
export function explainWatchFailure(output: string, connection: WatchConnection, chosenFile = false): { outcome: WatchOutcome; message: string; action?: string } {
    const lan = connection.kind === 'phone';
    const network = lan ? LAN_HELP
        : `Check the internet connection. ${PHONE_HELP}`;
    const line = lastLine(output);
    const lost = LOST_RE.exec(output);
    if (lost) {
        const phone = lost[1] === 'left' || lost[1] === 'quiet' || lan;
        // "sent" only says that the app left this computer, so the phone may have passed it on.
        const app = !/^Installing app\.\.\./m.test(output) || /^App install succeeded\./m.test(output) ? ''
            : lost[2] === 'sent' ? ' The watch may have received the app anyway: look at it.' : ' The app was not sent completely, so it was not installed.';
        return {
            outcome: 'connectionLost', message: `The connection to ${phone ? 'the phone' : 'CloudPebble'} was lost.${app}`,
            action: `Turn Dev Connection on again in the Pebble app${lan ? ', and check the address shown there' : ''}, then try again.`,
        };
    }
    if (/must be logged in|Not logged in/i.test(output)) {
        return { outcome: 'authRequired', message: 'CloudPebble needs a Pebble account, and none is signed in here.', action: 'Sign in, then install again.' };
    }
    if (/Failed to authenticate to the CloudPebble proxy/.test(output)) {
        return { outcome: 'authFailed', message: 'CloudPebble did not accept the stored sign-in; it may have expired.', action: 'Sign in again, then install again.' };
    }
    const unsupported = /This pbw has no (\S+) build[^\r\n]*/.exec(output);
    if (unsupported) {
        return { outcome: 'unsupportedPlatform', message: `The connected watch is ${unsupported[1]}, and this ${chosenFile ? 'file' : 'build'} has nothing for it.`, action: chosenFile ? 'Choose a file that supports this watch.' : `Add "${unsupported[1]}" to targetPlatforms in package.json, then build and install again.` };
    }
    if (missingPbw(output)) { return chosenFile ? { outcome: 'missingArtifact', message: 'The temporary copy of the file is gone.', action: 'Install again.' } : { outcome: 'missingArtifact', message: 'The built file is gone.', action: 'Build the project, then install again.' }; }
    if (/Timed out waiting for install confirmation/.test(output)) {
        return { outcome: 'timeout', message: 'The phone did not confirm the installation. It may still have happened: look at the watch.', action: 'Keep the watch close to the phone and try again.' };
    }
    if (/App install failed/.test(output)) { return { outcome: 'failed', message: 'The phone reported that the installation failed.', action: 'Check that the watch is connected in the Pebble app, then try again.' }; }
    if (/the watch didn't answer/.test(output)) { return { outcome: 'connectionFailed', message: 'The phone answered, but the watch did not.', action: 'Check that the watch is connected in the Pebble app, then try again.' }; }
    if (/Unexpected message when waiting for phone connection/.test(output)) { return { outcome: 'connectionFailed', message: 'CloudPebble has no connection to the phone.', action: PHONE_HELP + ' Use the same Pebble account in both.' }; }
    if (/refused|timed out|no route|unreachable|name resolution|getaddrinfo|reset by peer|broken pipe|handshake|gracefully closed|connection to remote host was lost|WebSocket\w*Exception|ConnectionError|SSL/i.test(output)) {
        return { outcome: 'connectionFailed', message: `${lan ? 'The phone' : 'CloudPebble'} could not be reached: ${redact(line)}`, action: network };
    }
    return { outcome: 'failed', message: `pebble-tool stopped: ${redact(line) || 'it gave no reason'}`, action: 'See the Physical Watch Logs output.' };
}

/** What `pebble login` (without --status) says when it has ended without success. */
export function explainSignInFailure(output: string): string {
    if (/Address already in use/.test(output)) { return `Port 60000 ${RUNTIME.where} is in use, probably by another "pebble login".`; }
    if (/ConnectionError|Max retries|timed out|name resolution/i.test(output) && !/OAuth/.test(lastLine(output))) { return 'Pebble\'s sign-in service could not be reached.'; }
    return `The sign-in did not succeed: ${redact(lastLine(output)) || 'pebble-tool gave no reason'}`;
}

export function parseAccountStatus(output: string): WatchAccount {
    const value = (label: string) => { const v = new RegExp(`^${label}: (.*)$`, 'm').exec(output)?.[1].trim(); return v && v !== 'unknown' ? v : undefined; };
    const login = value('Firebase login status');
    if (login === 'logged out') { return { state: 'signedOut' }; }
    if (login !== 'logged in') { return { state: 'unknown', detail: redact(lastLine(output)) || 'pebble login --status gave no answer.' }; }
    const email = value('Email');
    // Any answer about the developer account means that the server accepted the sign-in. It needs none for a watch.
    return /^(not )?linked$/.test(value('Developer link') ?? '') ? { state: 'signedIn', email }
        : { state: 'unverified', email, detail: redact(value('Developer link error') ?? 'Pebble\'s server did not confirm it.') };
}

/** The process, except that after a kill its result comes within `graceMs` even if the process does not end. */
function endsWhenKilled(proc: WslProcess, graceMs: number): WslProcess {
    let giveUp: (() => void) | undefined;
    const result = new Promise<WslResult>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        giveUp = () => {
            timer ??= setTimeout(() => resolve({ commandLine: [], exitCode: null, stdout: '', stderr: '', timedOut: false, cancelled: true, truncated: false, durationMs: graceMs }), graceMs);
        };
        proc.result.finally(() => clearTimeout(timer)).then(resolve, reject);
    });
    return { result, kill: () => { giveUp?.(); proc.kill(); } };
}

export class WatchDeployment {
    protected operation: WslProcess | undefined;
    protected logs: WslProcess | undefined;
    protected signIn: Promise<OperationResult> | undefined;
    protected _state: WatchState = { phase: 'idle', logs: 'off', account: { state: 'unknown' } };

    constructor(protected readonly events: WatchEvents, protected readonly timeouts = WATCH_TIMEOUTS) { }

    get state(): WatchState { return { ...this._state }; }

    protected used: string | undefined;
    /** The connection that an installation or a log stream uses now, as connectionArgs gives it. */
    get connection(): string | undefined {
        return (this._state.phase === 'idle' || this._state.phase === 'signingIn') && this._state.logs === 'off' ? undefined : this.used;
    }

    /** What another window found out about the account. */
    adoptAccount(account: WatchAccount): void {
        if (JSON.stringify(account) !== JSON.stringify(this._state.account)) { this.setState({ account }); }
    }

    protected setState(patch: Partial<WatchState>): void {
        this._state = { ...this._state, ...patch };
        this.events.onWatchState(this.state);
    }

    /** Explains crashes in a stream whose text has already been shown. */
    protected watchCrashes(build?: InstalledBuild): CrashWatcher {
        return new CrashWatcher(text => this.events.onOutput('watch', text), report => this.events.onCrash?.(report), crash => explainCrash(crash, build, undefined));
    }

    /** The arguments of /usr/bin/env for a pebble command. */
    protected command(args: string[]): string[] {
        const seconds = (ms: number) => String(ms / 1000);
        const tool = args[0] === 'login' ? [RUNTIME.pebbleTool]
            : [RUNTIME.pebbleToolPython, '-I', '-u', '-c', WATCH_LINK, seconds(this.timeouts.silent), seconds(this.timeouts.quiet), RUNTIME.pebbleTool];
        // Unbuffered, because the phases are read from the output.
        return [...CONNECTION_VARIABLES.flatMap(v => ['-u', v]), 'PYTHONUNBUFFERED=1', `TZ=${pcTimeZone().tz}`, ...tool, ...args];
    }

    protected start(args: string[], options: WslRunOptions): WslProcess {
        // In the home folder, so that the project is not locked.
        return startPebbleUserProcess('/usr/bin/env', this.command(args), RUNTIME.home, options);
    }

    /** start(), for what the user can stop. */
    protected startStoppable(args: string[], options: WslRunOptions): WslProcess {
        return endsWhenKilled(this.start(args, options), this.timeouts.killing);
    }

    protected linuxPath(windowsPath: string): Promise<string> { return toLinuxPath(windowsPath); }

    protected busy(): Diagnostic | undefined {
        return this._state.phase === 'idle' ? undefined
            : { severity: 'error', message: this._state.phase === 'signingIn' ? 'A sign-in is still open.' : 'An installation on the watch is still running.', action: 'Finish or cancel it first.' };
    }

    /** Asks pebble-tool (and through it Pebble's server) about the stored sign-in. */
    async checkAccount(): Promise<WatchAccount> {
        let account: WatchAccount;
        try {
            const r = await this.start(['login', '--status'], { timeoutMs: 60_000 }).result;
            account = r.timedOut ? { state: 'unknown', detail: 'Pebble\'s server did not answer in time.' } : parseAccountStatus(stripAnsi(r.stdout + r.stderr));
        } catch (e) {
            account = { state: 'unknown', detail: (e as Error).message };
        }
        this.setState({ account });
        return account;
    }

    /**
     * Starts `pebble login` and returns the address of Pebble's sign-in page, for the system browser. The
     * page returns to pebble-tool, which listens on localhost:60000 in Pebble-Dev (WSL forwards it).
     * finishSignIn() tells how it ended.
     */
    async startSignIn(): Promise<OperationResult & { url?: string }> {
        const busy = this.busy();
        if (busy) { return { ok: false, diagnostics: [busy] }; }
        this.setState({ phase: 'signingIn' });
        this.events.onOutput('watch', '> pebble login --no-open-browser   (its output is not shown)\n');
        return new Promise(resolve => {
            let seen = '';
            let proc: WslProcess;
            try {
                proc = this.operation = this.startStoppable(['login', '--no-open-browser'], {
                    timeoutMs: this.timeouts.signingIn,
                    onOutput: text => {
                        seen += text;
                        const url = /Open this URL in your browser:\s+(https:\/\/\S+|http:\/\/localhost[:/]\S*)\s/.exec(seen)?.[1];
                        if (url) { resolve({ ok: true, diagnostics: [], url }); }
                    },
                });
            } catch (e) {
                // Not started (an unusable runtime choice): nothing is open, so nothing may stay busy.
                this.setState({ phase: 'idle' });
                resolve({ ok: false, diagnostics: [{ severity: 'error', message: (e as Error).message }] });
                return;
            }
            this.signIn = this.endSignIn(proc);
            void this.signIn.then(r => resolve(r.ok ? { ok: false, diagnostics: [{ severity: 'error', message: 'pebble login ended without a sign-in page.' }] } : r));
        });
    }

    protected async endSignIn(proc: WslProcess): Promise<OperationResult> {
        const fail = (message: string, severity: Diagnostic['severity'] = 'error'): OperationResult => ({ ok: false, diagnostics: [{ severity, message }] });
        let result: OperationResult;
        try {
            const r = await proc.result;
            const output = stripAnsi(r.stdout + r.stderr);
            if (r.timedOut) {
                result = fail(`The sign-in was not completed within ${Math.round(this.timeouts.signingIn / 60_000)} minutes.`);
            } else if (r.cancelled) {
                result = fail('Sign-in cancelled.', 'info');
            } else if (r.exitCode !== 0 || !/Firebase authentication successful/.test(output)) {
                result = fail(explainSignInFailure(output));
            } else {
                const account = await this.checkAccount();
                result = account.state === 'signedIn' ? { ok: true, diagnostics: [] }
                    : fail(`pebble-tool reported a sign-in, but it could not be confirmed: ${account.detail ?? account.state}`, 'warning');
            }
        } catch (e) {
            result = fail((e as Error).message);
        }
        this.operation = undefined;
        this.setState({ phase: 'idle' });
        this.events.onOutput('watch', `[sign-in: ${result.ok ? 'done' : result.diagnostics[0].message}]\n`);
        return result;
    }

    finishSignIn(): Promise<OperationResult> {
        return this.signIn ?? Promise.resolve({ ok: false, diagnostics: [{ severity: 'error', message: 'No sign-in was started.' }] });
    }

    /** Installs the project's .pbw (Windows path). With `logs` the same command then streams the watch's logs. */
    install(pbw: string, connection: WatchConnection, logs: boolean): Promise<WatchResult> {
        return this.send(async () => ({ file: await this.linuxPath(pbw), build: logs ? installedBuild(pbw) : undefined }), connection, logs, false);
    }

    /** Installs a .pbw that the user chose, if it is still the one with this SHA-256. pebble-tool gets a copy (copyPbwFile). */
    async installFile(pbw: string, sha256: string, connection: WatchConnection, logs: boolean): Promise<WatchResult> {
        let copying: Promise<string> | undefined;
        try {
            return await this.send(async () => {
                const copy = await (copying = copyPbwFile(pbw, sha256));
                const build = logs ? installedBuild(copy) : undefined;
                return { file: await this.linuxPath(copy), build: build && { ...build, projectDir: undefined } };
            }, connection, logs, true);
        } finally {
            // After a cancel the copy may still be on its way.
            void copying?.then(removePbwCopy, () => undefined);
        }
    }

    /** `prepare` gives the .pbw as the runtime sees it. */
    protected async send(prepare: () => Promise<{ file: string; build?: InstalledBuild }>, connection: WatchConnection, logs: boolean, chosenFile: boolean): Promise<WatchResult> {
        const busy = this.busy();
        if (busy) { return { ok: false, outcome: 'failed', diagnostics: [busy] }; }
        let args: string[];
        try {
            args = ['install', ...connectionArgs(connection)];
        } catch (e) {
            return { ok: false, outcome: 'failed', diagnostics: [{ severity: 'error', message: (e as Error).message }] };
        }
        this.cancelled = false;
        const cancelled = new Promise<void>(resolve => { this.onCancel = resolve; });
        this.used = args.slice(1).join(' ');
        this.setState({ phase: 'connecting', last: undefined });
        // One connection at a time: a running log stream would compete for the phone.
        this.stopLogs();
        let build: InstalledBuild | undefined;
        try {
            const prepared = await Promise.race([prepare(), cancelled]);
            if (prepared) {
                build = prepared.build;
                args.push(...(logs ? ['--logs'] : []), prepared.file);
            }
        } catch (e) {
            if (!this.cancelled) {
                const { message } = e as Error;
                return this.finish(e instanceof PbwFileError ? { outcome: 'missingArtifact', message: `Nothing was installed. ${message}` } : { outcome: 'failed', message });
            }
        }
        if (this.cancelled) { return this.finish({ outcome: 'cancelled', message: 'Installation cancelled.' }); }
        this.events.onOutput('watch', `> pebble ${args.join(' ')}\n`);
        return new Promise(resolve => {
            let proc: WslProcess;
            let crashes: CrashWatcher | undefined;
            let seen = '', settled = false, timedOut = false;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const settle = (last: NonNullable<WatchState['last']>) => {
                if (settled) { return; }
                settled = true;
                clearTimeout(timer);
                if (this.operation === proc) { this.operation = undefined; }
                resolve(this.finish(last));
            };
            const enter = (phase: 'connecting' | 'waitingForPhone' | 'waitingForWatch' | 'installing') => {
                clearTimeout(timer);
                timer = setTimeout(() => { timedOut = true; proc.kill(); }, this.timeouts[phase]);
                if (this._state.phase !== phase) { this.setState({ phase }); }
            };
            const onOutput = (text: string) => {
                const clean = redact(stripAnsi(text));
                this.events.onOutput('watch', redact(text));
                seen += clean;
                if (settled) { seen = seen.slice(-8192); this.sawLogs(proc, clean); crashes?.push(clean); return; }
                if (/^App install succeeded\./m.test(seen)) {
                    if (logs) {
                        this.logs = proc;
                        crashes = this.watchCrashes(build);
                        crashes.push(seen.slice(seen.indexOf('App install succeeded')));
                        this.setState({ logs: 'waiting' });
                    }
                    settle({ outcome: 'installed', message: 'The phone confirmed the installation.' });
                } else if (/^Installing app\.\.\./m.test(seen)) {
                    if (this._state.phase !== 'installing') { enter('installing'); }
                } else if (/^Waiting for the watch to answer/m.test(seen)) {
                    if (this._state.phase !== 'waitingForWatch') { enter('waitingForWatch'); }
                } else if (/^Waiting for phone to connect/m.test(seen) && this._state.phase === 'connecting') {
                    enter('waitingForPhone');
                }
            };
            try {
                proc = this.operation = this.startStoppable(args, { onOutput });
            } catch (e) {
                resolve(this.finish({ outcome: 'failed', message: (e as Error).message }));
                return;
            }
            enter('connecting');
            proc.result.then(r => {
                this.endedLogs(proc, r, seen, connection);
                crashes?.end();
                const phase = this._state.phase;
                if (timedOut) {
                    settle(phase === 'installing' ? explainWatchFailure('Timed out waiting for install confirmation.', connection)
                        : {
                            outcome: 'timeout', action: phase === 'waitingForPhone' ? `${PHONE_HELP} Use the same Pebble account in both.` : connection.kind === 'phone' ? LAN_HELP : PHONE_HELP,
                            message: phase === 'waitingForPhone' ? 'CloudPebble is reachable, but the phone did not connect to it.' : phase === 'waitingForWatch' ? 'The phone is connected, but the watch did not answer.' : 'No connection to the watch within the time limit.',
                        });
                } else if (r.cancelled) {
                    settle(phase === 'installing' ? { outcome: 'cancelled', message: 'Cancelled while the app was being sent. The watch may have received it anyway.' } : { outcome: 'cancelled', message: 'Installation cancelled.' });
                } else if (r.exitCode === 0) {
                    settle({ outcome: 'unverified', message: 'pebble-tool ended without an error, but did not confirm the installation.', action: 'Look at the watch, or install again.' });
                } else {
                    settle(explainWatchFailure(seen, connection, chosenFile));
                }
            }, e => settle({ outcome: 'failed', message: (e as Error).message }));
        });
    }

    protected cancelled = false;
    protected onCancel: (() => void) | undefined;

    protected finish(last: NonNullable<WatchState['last']>): WatchResult {
        this.setState({ phase: 'idle', last, ...(last.outcome === 'authRequired' ? { account: { state: 'signedOut' } as const } : last.outcome === 'authFailed' ? { account: { ...this._state.account, state: 'unverified', detail: last.message } as const } : {}) });
        this.events.onOutput('watch', `[install: ${last.outcome}. ${last.message}]\n`);
        const ok = last.outcome === 'installed';
        return { ok, outcome: last.outcome, diagnostics: ok ? [] : [{ severity: last.outcome === 'cancelled' ? 'info' : 'error', message: last.message, action: last.action }] };
    }

    /** `pebble logs` until it is stopped or the connection ends. Resolves with the start only. */
    async startLogs(connection: WatchConnection): Promise<OperationResult> {
        const busy = this.busy();
        if (busy) { return { ok: false, diagnostics: [busy] }; }
        if (this.logs) { return { ok: false, diagnostics: [{ severity: 'info', message: 'The watch logs are already being streamed.' }] }; }
        let args: string[];
        // pebble-tool shows a watch log's level only as colour; the Output channel turns it into a level.
        try { args = ['logs', ...connectionArgs(connection), '--color']; } catch (e) { return { ok: false, diagnostics: [{ severity: 'error', message: (e as Error).message }] }; }
        this.used = connectionArgs(connection).join(' ');
        this.events.onOutput('watch', `> pebble ${args.join(' ')}\n`);
        let seen = '';
        const crashes = this.watchCrashes();
        const proc = this.logs = this.startStoppable(args, {
            onOutput: text => {
                const clean = redact(stripAnsi(text));
                seen = (seen + clean).slice(-8192);
                this.events.onOutput('watch', redact(text));
                this.sawLogs(proc, clean);
                crashes.push(clean);
            },
        });
        this.setState({ logs: 'waiting' });
        proc.result.then(r => {
            this.endedLogs(proc, r, seen, connection);
            crashes.end();
        }, e => { this.events.onOutput('watch', `[${(e as Error).message}]\n`); this.endedLogs(proc); });
        return { ok: true, diagnostics: [] };
    }

    protected sawLogs(proc: WslProcess, text: string): void {
        if (this.logs === proc && this._state.logs === 'waiting' && /^\[\d\d:\d\d:\d\d\] /m.test(text)) { this.setState({ logs: 'receiving' }); }
    }

    /** Also for a stream that ended by itself: the phone, the watch or the network went away. */
    protected endedLogs(proc: WslProcess, r?: WslResult, seen = '', connection?: WatchConnection): void {
        if (this.logs !== proc) { return; }
        this.logs = undefined;
        this.setState({ logs: 'off' });
        this.events.onOutput('watch', `[watch log stream ended: exit ${r?.exitCode ?? null}]\n`);
        if (r && connection && !r.cancelled && (r.exitCode !== 0 || LOST_RE.test(seen))) {
            const why = explainWatchFailure(seen, connection);
            this.events.onOutput('watch', `[${why.message}${why.action ? ' ' + why.action : ''}]\n`);
            if (why.outcome === 'authRequired') { this.setState({ account: { state: 'signedOut' } }); }
        }
    }

    stopLogs(): void {
        const logs = this.logs;
        if (!logs) { return; }
        this.logs = undefined;
        logs.kill();
        this.setState({ logs: 'off' });
        this.events.onOutput('watch', '[watch log stream stopped]\n');
    }

    /** Cancels a sign-in or an installation; the log stream goes on. */
    cancel(): void {
        this.cancelled = true;
        this.onCancel?.();
        this.operation?.kill();
    }

    /** For application shutdown: ends this object's own processes. */
    async dispose(): Promise<void> {
        const running = [this.operation, this.logs].filter(p => !!p);
        this.cancel();
        this.stopLogs();
        await Promise.all(running.map(p => p.result.catch(() => undefined)));
    }
}
