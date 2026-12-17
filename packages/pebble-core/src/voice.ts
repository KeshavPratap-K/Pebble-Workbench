/**
 * The Sensors tab's Voice controls (dictation replies, microphone input and permission) and the Phone tab's
 * data logging, as pebble-tool 5.4.0 offers them: `pebble transcribe`, `emu-mic`, `emu-permission` and
 * `data-logging`. Everything is made-up test input; nothing is recorded from this PC's microphone.
 */

/** The errors `pebble transcribe --error` can answer with. */
export const DICTATION_ERRORS = ['connectivity', 'disabled', 'no-speech-detected'] as const;
export type DictationError = typeof DICTATION_ERRORS[number];
/** What every dictation session gets while the reply is set: a text, or an error. */
export type DictationReply = { text: string; error?: undefined } | { error: DictationError; text?: undefined };
export const DICTATION_TEXT_MAX = 256;

/**
 * The arguments of `pebble transcribe` for `reply`, with `--emulator` before the text: the text comes after
 * `--`, so one that starts with a dash is not read as an option. No double quotes (wsl.ts refuses them).
 */
export function dictationArgs(reply: DictationReply, platform: string): string[] {
    if (reply?.error !== undefined) {
        if (!DICTATION_ERRORS.includes(reply.error)) { throw new Error(`Unknown dictation error ${String(reply.error)}.`); }
        return ['transcribe', '--emulator', platform, '--error', reply.error];
    }
    const text = typeof reply?.text === 'string' ? reply.text.trim() : '';
    // eslint-disable-next-line no-control-regex
    if (!text || text.length > DICTATION_TEXT_MAX || /["\x00-\x1f]/.test(text)) {
        throw new Error(`A dictation reply is 1 to ${DICTATION_TEXT_MAX} characters on one line, without double quotes.`);
    }
    return ['transcribe', '--emulator', platform, '--', text];
}

/** What `pebble emu-mic` plays into the watch's microphone: a tone, white noise or a WAV file. */
export type MicInput =
    | { source: 'tone'; hz: number; volume: number; duration?: number }
    | { source: 'noise'; volume: number; duration?: number }
    | { source: 'file'; file: string; loop: boolean; duration?: number };
/** The watch microphone samples at 16 kHz (MIC_CAPTURE_SAMPLE_RATE), so a tone above 8 kHz cannot be captured. */
export const MIC_TONE_RANGE = { min: 20, max: 8000 } as const;
export const MIC_DURATION_MAX = 3600;

/** The arguments of `pebble emu-mic` for `input`; a file is given as the path WSL reads it at. */
export function micArgs(input: MicInput, linuxFile?: string): string[] {
    const args = ['emu-mic'];
    const volume = (v: unknown) => {
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 1 || v > 100) { throw new Error('Volume must be 1 to 100 %.'); }
        return String(Math.round(v));
    };
    switch (input?.source) {
        case 'tone':
            if (typeof input.hz !== 'number' || !Number.isFinite(input.hz) || input.hz < MIC_TONE_RANGE.min || input.hz > MIC_TONE_RANGE.max) {
                throw new Error(`A tone is ${MIC_TONE_RANGE.min} to ${MIC_TONE_RANGE.max} Hz.`);
            }
            args.push('--tone', String(Math.round(input.hz)), '--volume', volume(input.volume));
            break;
        case 'noise':
            args.push('--noise', '--volume', volume(input.volume));
            break;
        case 'file':
            if (!linuxFile || !linuxFile.startsWith('/') || linuxFile.includes('"')) { throw new Error('Choose a WAV file.'); }
            if (typeof input.loop !== 'boolean') { throw new Error('Loop must be on or off.'); }
            args.push('--file', linuxFile, ...input.loop ? ['--loop'] : []);
            break;
        default:
            throw new Error('Play a tone, noise or a WAV file.');
    }
    if (input.duration !== undefined) {
        if (typeof input.duration !== 'number' || !Number.isFinite(input.duration) || input.duration <= 0 || input.duration > MIC_DURATION_MAX) {
            throw new Error(`Duration must be more than 0 and at most ${MIC_DURATION_MAX} s.`);
        }
        args.push('--duration', String(input.duration));
    }
    return args;
}

/** A short description of `input`, for the panel. */
export function micSummary(input: MicInput): string {
    const until = input.duration ? ` for ${input.duration} s` : '';
    return input.source === 'tone' ? `${input.hz} Hz tone at ${input.volume} %${until}`
        : input.source === 'noise' ? `noise at ${input.volume} %${until}`
            : `${input.file.split(/[\\/]/).pop()}${input.loop ? ', looped' : ''}${until}`;
}

/** What `pebble emu-permission WatchMicrophone` can set: allowed, denied, or the emulator's default (allowed when the app declares it). */
export const MIC_PERMISSION_STATES = ['grant', 'deny', 'reset'] as const;
export type MicPermissionState = typeof MIC_PERMISSION_STATES[number];

export function micPermissionArgs(state: MicPermissionState, appUuid: string): string[] {
    if (!MIC_PERMISSION_STATES.includes(state)) { throw new Error(`Unknown permission state ${String(state)}.`); }
    if (!UUID_RE.test(appUuid)) { throw new Error('The running app has no valid UUID.'); }
    return ['emu-permission', 'WatchMicrophone', `--${state}`, '--uuid', appUuid];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A data logging session on the watch, as libpebble2's DataLoggingService.list() gives it. */
export interface DataLoggingSession { id: number; tag: number; appUuid: string; itemType: number; itemSize: number }

/**
 * Lists the watch's data logging sessions through the running emulator's pypkjs (argv[1]: its port), as JSON.
 * Not `pebble data-logging list`: pebble-tool 5.4.0 fails on every session there (it cannot pad a UUID), and
 * the emulator always has one of the system's own. No double quotes (wsl.ts refuses them).
 */
export const LIST_DATA_LOGGING = [
    'import sys, json',
    'from libpebble2.communication import PebbleConnection',
    'from libpebble2.communication.transports.websocket import WebsocketTransport',
    'from libpebble2.services.data_logging import DataLoggingService',
    'pebble = PebbleConnection(WebsocketTransport(\'ws://localhost:%d/\' % int(sys.argv[1])))',
    'pebble.connect()',
    'pebble.run_async()',
    'print(json.dumps([{k: v if isinstance(v, (int, str)) else str(v) for k, v in s.items()} for s in DataLoggingService(pebble).list()]))',
].join('\n');

/** The sessions in the last line of LIST_DATA_LOGGING's output. */
export function parseDataLoggingList(stdout: string): DataLoggingSession[] {
    const last = stdout.trim().split(/\r?\n/).pop() ?? '';
    let rows: unknown;
    try { rows = JSON.parse(last); } catch { rows = undefined; }
    if (!Array.isArray(rows)) { throw new Error(`Unexpected output of the data logging list: ${last || 'nothing'}`); }
    return rows.map(row => {
        const r = row as Record<string, unknown>;
        const int = (name: string) => { const v = Number(r[name]); return Number.isInteger(v) ? v : NaN; };
        const session = { id: int('session_id'), tag: int('log_tag'), appUuid: String(r.app_uuid ?? ''), itemType: int('data_item_type'), itemSize: int('data_item_size') };
        if (!Number.isInteger(session.id)) { throw new Error(`Unexpected session in the data logging list: ${JSON.stringify(row)}`); }
        return session;
    });
}

/** Data item types of the Data Logging API (DataLoggingItemType). */
export const DATA_LOGGING_TYPES: Record<number, string> = { 0: 'bytes', 2: 'uint', 3: 'int' };

/**
 * The arguments of `pebble data-logging download` of one session into `linuxFile` (which pebble-tool appends to, so
 * it must be new). The file right after `download`: argparse takes both positionals there, so a later one is refused.
 */
export function dataLoggingDownloadArgs(sessionId: number, linuxFile: string): string[] {
    if (!Number.isInteger(sessionId) || sessionId < 0 || sessionId > 0xFFFF) { throw new Error('Choose a session.'); }
    if (!linuxFile.startsWith('/') || linuxFile.includes('"')) { throw new Error('The download needs a file that WSL can write.'); }
    return ['data-logging', 'download', linuxFile, '--session-id', String(sessionId)];
}
