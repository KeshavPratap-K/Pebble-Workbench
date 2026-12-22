/**
 * Deterministic colouring of the Output channels: ANSI clean-up for a chunked stream, Pebble log
 * levels, and a classifier for single lines. It adds styles and never changes visible text. No imports,
 * so the frontend can bundle this file without the rest of the package.
 */

export type LogKind = 'build' | 'logs' | 'git';
export type LogLevel = 'debug' | 'warning' | 'error';
export type LogStyle = 'muted' | 'info' | 'success' | 'warning' | 'error' | 'fatal' | 'command';

/** Columns are 0-based, `end` is exclusive. */
export interface LogSpan { start: number; end: number; style: LogStyle }

/** What the stream knows about one line of a chunk. */
export interface LineInfo {
    /** From pebble-tool's level colours. */
    level?: LogLevel;
    /** The program coloured this line itself, so it is not classified. */
    ansi: boolean;
}

export interface StyledChunk {
    /** The chunk for the channel: the same visible text, with only SGR sequences the channel can show. */
    text: string;
    /** One entry for each line the chunk touches (line breaks + 1). */
    lines: LineInfo[];
}

/* eslint-disable no-control-regex */
// CSI, OSC (ended by BEL or ESC \) and two-character escapes.
const ESCAPE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\^_])/g;
const PARTIAL_ESCAPE = /\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*\x1b?)?$/;
const MAX_PARTIAL = 256;

/** pebble-tool 5.3.0 `PebbleLogPrinter.colour_scheme` (colorama), written before the "[hh:mm:ss] " of a watch log. */
const PEBBLE_LEVELS: readonly [string, LogLevel][] = [
    ['\x1b[41m\x1b[1m\x1b[37m', 'error'],
    ['\x1b[1m\x1b[31m', 'warning'],
    ['\x1b[36m', 'debug'],
    ['\x1b[35m', 'debug'],
];
const PEBBLE_RESET = '\x1b[0m';
const TIME = '\\[\\d\\d:\\d\\d:\\d\\d\\] ';
const LEVEL_START = new RegExp(`(${PEBBLE_LEVELS.map(([code]) => code.replace(/[\x1b[]/g, c => c === '[' ? '\\[' : '\\x1b')).join('|')})(?=${TIME})`);

/**
 * Keeps only what Theia's channel renders: SGR with the 16 base colours. Other escapes are dropped;
 * 256-colour and true-colour parameters are removed or mapped, because the channel reads their numbers
 * as separate codes.
 */
function sanitizeEscape(sequence: string): string {
    const sgr = /^\x1b\[([0-9;]*)m$/.exec(sequence);
    if (!sgr) { return ''; }
    if (!/(^|;)(38|48)(;|$)/.test(sgr[1])) { return sequence; }
    const codes = sgr[1].split(';').map(Number);
    const kept: number[] = [];
    for (let i = 0; i < codes.length; i++) {
        const code = codes[i];
        if (code !== 38 && code !== 48) { kept.push(code); continue; }
        const mode = codes[i + 1];
        if (mode === 5) {
            const n = codes[i + 2];
            if (n >= 0 && n < 16) { kept.push((n < 8 ? 30 + n : 90 + n - 8) + (code === 48 ? 10 : 0)); }
            i += 2;
        } else {
            i += mode === 2 ? 4 : codes.length;
        }
    }
    return kept.length ? `\x1b[${kept.join(';')}m` : '';
}

/** State of one channel's stream between appends. */
export class LogStream {
    protected partial = '';
    protected level: LogLevel | undefined;
    protected readonly colours = new Set<string>();
    /** What earlier chunks saw of the line that has no line break yet. */
    protected open: LineInfo = { ansi: false };

    constructor(readonly kind?: LogKind) { }

    reset(): void {
        this.partial = '';
        this.level = undefined;
        this.colours.clear();
        this.open = { ansi: false };
    }

    push(chunk: string): StyledChunk {
        let text = this.partial + chunk;
        this.partial = '';
        const cut = this.incompleteFrom(text);
        if (cut >= 0) {
            this.partial = text.slice(cut);
            text = text.slice(0, cut);
        }
        const lines: LineInfo[] = [];
        let out = '';
        for (const [index, part] of text.split('\n').entries()) {
            if (index > 0) { out += '\n'; }
            const line = this.pushLine(part);
            out += line.text;
            lines.push(index > 0 ? line.info : { level: line.info.level ?? this.open.level, ansi: line.info.ansi || this.open.ansi });
        }
        this.open = lines[lines.length - 1];
        return { text: out, lines };
    }

    /** Index from which the text has to wait for the next chunk, or -1. */
    protected incompleteFrom(text: string): number {
        const escape = PARTIAL_ESCAPE.exec(text);
        const cut = escape && text.length - escape.index <= MAX_PARTIAL ? escape.index : -1;
        if (this.kind === 'logs') {
            // A level colour counts only with the time after it, so both have to be in one piece.
            const opener = /((?:\x1b\[[0-9;]*m)+)(?:\[[\d:]{0,8}\]?)?$/.exec(cut >= 0 ? text.slice(0, cut) : text);
            const run = opener?.[1] ?? '';
            for (let at = run.indexOf('\x1b'); at >= 0; at = run.indexOf('\x1b', at + 1)) {
                if (PEBBLE_LEVELS.some(([code]) => code.startsWith(run.slice(at)))) { return opener!.index + at; }
            }
        }
        return cut;
    }

    protected pushLine(line: string): { text: string; info: LineInfo } {
        let level = this.level;
        let rest = line;
        let text = '';
        let ansi = this.colours.size > 0;
        const plain = (piece: string) => piece.replace(ESCAPE, sequence => {
            const kept = sanitizeEscape(sequence);
            if (kept) {
                for (const code of kept.slice(2, -1).split(';').map(Number)) {
                    if (code === 0) { this.colours.clear(); }
                    else if (code === 39) { this.colours.delete('fg'); }
                    else if (code === 49) { this.colours.delete('bg'); }
                    else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) { this.colours.add('fg'); ansi = true; }
                    else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) { this.colours.add('bg'); ansi = true; }
                }
            }
            return kept;
        });
        while (this.kind === 'logs') {
            if (this.level) {
                const end = rest.indexOf(PEBBLE_RESET);
                if (end < 0) { break; }
                text += plain(rest.slice(0, end));
                rest = rest.slice(end + PEBBLE_RESET.length);
                this.level = undefined;
            } else {
                const start = LEVEL_START.exec(rest);
                if (!start) { break; }
                text += plain(rest.slice(0, start.index));
                rest = rest.slice(start.index + start[0].length);
                this.level = level = PEBBLE_LEVELS.find(([code]) => code === start[0])![1];
            }
        }
        text += plain(rest);
        return { text, info: { level, ansi } };
    }
}

const whole = (line: string, style: LogStyle): LogSpan[] => line ? [{ start: 0, end: line.length, style }] : [];

type Rule = [RegExp, LogStyle];

const firstMatch = (rules: readonly Rule[], line: string): LogStyle | undefined => rules.find(([re]) => re.test(line))?.[1];

/** Lines that any of our channels can carry. All are anchored: a word inside a sentence is not enough. */
const COMMON: readonly Rule[] = [
    [/^> \S/, 'command'],
    [/^\[(pebble [^\]]*: )?exit 0( in [\d.]+ s)?\]$/, 'success'],
    [/^\[exit [^\]]*, cancelled\b[^\]]*\]$/, 'warning'],
    [/^\[(pebble [^\]]*: )?exit [^\]]*\]$/, 'error'],
    [/^\[(watch )?log stream (ended: exit (0|null)|stopped)\]$/, 'muted'],
    [/^\[(watch )?log stream ended: exit -?\d+\]$/, 'warning'],
    [/^\[(install: installed\.|sign-in: done\]).*/, 'success'],
    [/^\[install: (cancelled|unverified)\./, 'warning'],
    [/^\[(install: \w+\.|sign-in: )/, 'error'],
    [/^\[app settings closed: /, 'muted'],
    // Our explanation of a crash (crash.ts), and pebble-tool's, which needs the project folder.
    [/^\[crash\] {3}/, 'error'],
    [/^\[crash\] /, 'fatal'],
    [/^(?:Crashed, but no active project available to desym|An app crashed, but it wasn't the active project)\.$/, 'muted'],
    [/^App install succeeded\.$/, 'success'],
    [/^App install failed\.$/, 'error'],
    [/^Traceback \(most recent call last\):$/, 'error'],
    [/^(?:[a-z_]\w*\.)*[A-Z]\w*(?:Error|Exception): /, 'error'],
    // Python's default log format, used by pebble-tool and pypkjs.
    [/^CRITICAL:[\w.]*:/, 'fatal'],
    [/^ERROR:[\w.]*:/, 'error'],
    [/^WARNING:[\w.]*:/, 'warning'],
    [/^DEBUG:[\w.]*:/, 'muted'],
];

const BUILD: readonly Rule[] = [
    // gcc, ld and waf.
    [/^[^\s:][^:]*(?::[^\\/:][^:]*)?:\d+(?::\d+)?: fatal error: /, 'error'],
    [/^(?:[A-Za-z]:)?[^:]+:\d+(?::\d+)?: error: /, 'error'],
    [/^(?:[A-Za-z]:)?[^:]+:\d+(?::\d+)?: warning: /, 'warning'],
    [/^(?:[A-Za-z]:)?[^:]+:\d+(?::\d+)?: note: /, 'info'],
    [/^(?:[A-Za-z]:)?[^:]+: In (?:function|member function) /, 'muted'],
    [/(?::\d+|\(\.[\w.]+\+0x[0-9a-f]+\)): (?:undefined reference to |multiple definition of )/, 'error'],
    [/^(?:[\w./+-]*(?:gcc|g\+\+|ld|as|ar|cc1)(?:\.exe)?|collect2): (?:fatal )?error: /, 'error'],
    [/^[\w./+-]*(?:gcc|g\+\+|ld|as)(?:\.exe)?: .*(?:region [`'][^'`]+[`'] overflowed|will not fit in region)/, 'error'],
    [/^[\w./+-]*(?:gcc|g\+\+|ld|as)(?:\.exe)?: warning: /, 'warning'],
    [/^Build failed\b/, 'error'],
    [/^\s*-> task in '.*' failed\b/, 'error'],
    [/^'[\w-]+' finished successfully\b/, 'success'],
    [/^'[\w-]+' failed\b/, 'error'],
    // SDK, resource and JavaScript steps.
    [/^(?:\[(?:ERROR|FATAL)\]|ERROR:? |Error: |FATAL:? |ERROR in )/, 'error'],
    [/^(?:\[WARN(?:ING)?\]|WARNING:? |Warning: |WARNING in )/, 'warning'],
    [/^\[ ?\d+\/\d+\] /, 'info'],
    [/^(?:Waf: (?:Entering|Leaving) directory |Setting (?:top|out) to |Checking for |Found Pebble SDK |'[\w-]+' finished )/, 'muted'],
];

const GIT: readonly Rule[] = [
    [/^> git .*\(cancelled\)$/, 'warning'],
    [/^> git /, 'command'],
    // Git also writes "fatal:" for probes that are expected to fail, so it gets no more than an error.
    [/^fatal: /, 'error'],
    [/^error: /, 'error'],
    [/^ ! \[(?:remote )?rejected\]/, 'error'],
    [/^warning: /, 'warning'],
    [/^hint: /, 'info'],
];

/** Messages of watch and PebbleKit JS logs that carry no level: only an unambiguous start counts. */
const LOG_MESSAGE: readonly Rule[] = [
    [/^(?:App|Worker) fault! \{/, 'fatal'],
    [/^(?:\[FATAL\]|FATAL: )/, 'fatal'],
    [/^(?:Error running asynchronous JavaScript:|Uncaught |JavaScript Error:|\[ERROR\]|ERROR: |(?:Eval|Range|Reference|Syntax|Type|URI)?Error: )/, 'error'],
    [/^(?:\[WARN(?:ING)?\]|WARN(?:ING)?: |Warning: )/, 'warning'],
];

/** The format of VS Code log channels, which the Git extension writes to. */
const LOG_CHANNEL_LINE = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) (\[(trace|debug|info|warning|error)\]) /i;
const PEBBLE_LINE = new RegExp(`^(${TIME})([^\\s>]+)> `);

/** Longer lines are matched on their beginning only, so a huge line cannot slow the channel down. */
const MATCH_LENGTH = 4000;

export function classifyLine(kind: LogKind, line: string, level?: LogLevel): LogSpan[] {
    const head = line.length > MATCH_LENGTH ? line.slice(0, MATCH_LENGTH) : line;
    const levelStyle: LogStyle | undefined = level === 'debug' ? 'muted' : level;
    if (kind === 'git') {
        const m = LOG_CHANNEL_LINE.exec(head);
        if (!m) {
            const style = firstMatch(GIT, head);
            return style ? whole(line, style) : [];
        }
        const [prefix, time, tag, name] = m;
        const severity = name.toLowerCase();
        if (severity === 'trace' || severity === 'debug') { return whole(line, 'muted'); }
        const spans: LogSpan[] = [{ start: 0, end: time.length, style: 'muted' }];
        const tagStart = time.length + 1;
        const style = severity === 'info' ? firstMatch(GIT, head.slice(prefix.length)) : severity as LogStyle;
        spans.push({ start: tagStart, end: tagStart + tag.length, style: severity === 'info' ? 'info' : severity as LogStyle });
        if (style && line.length > prefix.length) { spans.push({ start: prefix.length, end: line.length, style }); }
        return spans;
    }
    if (kind === 'logs') {
        const m = PEBBLE_LINE.exec(head);
        if (m) {
            const [prefix, time, source] = m;
            const sourceEnd = time.length + source.length + 1;
            const spans: LogSpan[] = [
                { start: 0, end: time.length - 1, style: 'muted' },
                { start: time.length, end: sourceEnd, style: level === 'debug' ? 'muted' : 'info' },
            ];
            const style = levelStyle ?? firstMatch(LOG_MESSAGE, head.slice(prefix.length));
            if (style && line.length > prefix.length) { spans.push({ start: prefix.length, end: line.length, style }); }
            return spans;
        }
    }
    // A further line of a multiline message keeps its level.
    if (levelStyle) { return whole(line, levelStyle); }
    const style = firstMatch(COMMON, head) ?? (kind === 'build' ? firstMatch(BUILD, head) : undefined);
    return style ? whole(line, style) : [];
}
