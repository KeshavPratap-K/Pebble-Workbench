import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readZip, sourceChanged } from './artifact.js';
import { Platform, toLinuxPath, toWindowsPath } from './pebble.js';
import { pathKey } from './host-path.js';
import { RUNTIME, startPebbleUserProcess } from './wsl.js';

/**
 * App crashes in a watch log: finds the firmware's "App fault!" lines, and turns their addresses into source
 * lines with the SDK's addr2line and the ELF file of exactly the build that was installed. pebble-tool does this
 * only when it runs in the project folder (Workbench does not, so that the folder is not locked), and it does
 * not check that the ELF belongs to the installed app.
 */

export interface CrashLine {
    process: 'app' | 'worker';
    uuid: string;
    /** Offsets in the app, or addresses outside it; undefined when the firmware prints "???". */
    pc?: number;
    lr?: number;
}

/** What the user is told. The paths are Windows paths of files in the project. */
export interface CrashReport {
    /** For example "My App crashed in update_time (main.c:42)". */
    message: string;
    file?: string;
    /** 1-based. */
    line?: number;
}

/** The app as it was installed. */
export interface InstalledBuild {
    /** Undefined for a chosen .pbw: its sources are not known. */
    projectDir?: string;
    uuid: string;
    name: string;
    sha256: string;
    /** The binaries by "<platform>/pebble-<app or worker>". */
    binaries: Map<string, Buffer>;
}

const ADDRESS = '(0x[0-9a-f]{1,8}|\\?+)';
/** pebble-tool's "[hh:mm:ss] file:line> " and the firmware's message, and nothing else on the line. */
const FAULT = new RegExp(`^\\[\\d\\d:\\d\\d:\\d\\d\\] [^\\s>]+> (App|Worker) fault! \\{([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\\} PC: ${ADDRESS} LR: ${ADDRESS}$`, 'i');

const address = (text: string) => text.startsWith('?') ? undefined : parseInt(text, 16);
const hex = (value: number | undefined) => value === undefined ? '???' : `0x${value.toString(16)}`;

export function parseCrash(line: string): CrashLine | undefined {
    const m = FAULT.exec(line);
    return m ? { process: m[1].toLowerCase() as CrashLine['process'], uuid: m[2].toLowerCase(), pc: address(m[3]), lr: address(m[4]) } : undefined;
}

/** Reads what a later crash is matched with. Undefined when the .pbw (in <project>/build) cannot be read. */
export function installedBuild(pbw: string): InstalledBuild | undefined {
    try {
        const data = fs.readFileSync(pbw);
        const { files } = readZip(data, name => name === 'appinfo.json' || /^[a-z]+\/pebble-(app|worker)\.bin$/.test(name));
        const { uuid, displayName, shortName } = JSON.parse(files.get('appinfo.json')!.toString('utf8')) as Record<string, unknown>;
        files.delete('appinfo.json');
        return {
            projectDir: path.dirname(path.dirname(pbw)), uuid: String(uuid).toLowerCase(), name: String(displayName || shortName || 'The app'),
            sha256: createHash('sha256').update(data).digest('hex'), binaries: new Map([...files].map(([name, content]) => [name.slice(0, -'.bin'.length), content])),
        };
    } catch { return undefined; }
}

export interface AppElf {
    /** The linker's build ID note, which is also in the installed binary at `at`. */
    buildId?: { at: number; note: Buffer };
    text: { at: number; code: Buffer };
}

/** The sections needed of a 32-bit little-endian ELF file. Throws when it is not a complete one. */
export function readElf(data: Buffer): AppElf {
    if (data.readUInt32BE(0) !== 0x7f454c46 || data[4] !== 1 || data[5] !== 1) { throw new Error('not an ELF file'); }
    const table = data.readUInt32LE(32), entry = data.readUInt16LE(46), count = data.readUInt16LE(48);
    const header = (i: number) => [0, 12, 16, 20].map(o => data.readUInt32LE(table + i * entry + o));
    const names = header(data.readUInt16LE(50))[2];
    const sections = new Map<string, { at: number; content: Buffer }>();
    for (let i = 0; i < count; i++) {
        const [name, at, offset, size] = header(i);
        const start = names + name;
        sections.set(data.toString('latin1', start, data.indexOf(0, start)), { at, content: data.subarray(offset, offset + size) });
    }
    const id = sections.get('.note.gnu.build-id'), text = sections.get('.text');
    if (!text) { throw new Error('no code'); }
    return { buildId: id && id.content.length > 0 ? { at: id.at, note: id.content } : undefined, text: { at: text.at, code: text.content } };
}

/** Is this address in the app's code? */
const inCode = ({ text }: AppElf, value: number | undefined): value is number => value !== undefined && value >= text.at && value < text.at + text.code.length;

/**
 * The call that `lr` returns to, or undefined: the register can also hold a firmware address or any other value.
 * A return address is odd (Thumb) and follows a BL or BLX instruction.
 */
export function callBefore(elf: AppElf, lr: number | undefined): number | undefined {
    if (lr === undefined || !(lr & 1)) { return undefined; }
    const end = lr - 1 - elf.text.at;
    if (end < 2 || end > elf.text.code.length) { return undefined; }
    const last = elf.text.code.readUInt16LE(end - 2);
    if ((last & 0xff87) === 0x4780) { return lr - 3; }
    return end >= 4 && (last & 0xd000) === 0xd000 && (elf.text.code.readUInt16LE(end - 4) & 0xf800) === 0xf000 ? lr - 5 : undefined;
}

export interface SourcePlace { function?: string; file?: string; line?: number }

/** `addr2line -a -f` prints three lines per address: the address, the function and file:line. */
export function parseAddr2line(output: string, addresses: number[]): SourcePlace[] {
    const lines = output.split(/\r?\n/);
    return addresses.map((a, i) => {
        const [at, name, place] = lines.slice(i * 3, i * 3 + 3);
        if (place === undefined || Number(at) !== a) { throw new Error('unexpected addr2line output'); }
        const m = /^(.+):(\d+)(?: \(discriminator \d+\))?$/.exec(place);
        const known = m && m[1] !== '??' && Number(m[2]) > 0;
        return { function: name === '??' ? undefined : name, file: known ? m[1] : undefined, line: known ? Number(m[2]) : undefined };
    });
}

/** Runs the active SDK's addr2line; which SDK does not matter, because it only reads the file. */
async function addr2line(elf: string, addresses: number[]): Promise<string> {
    const tool = `${RUNTIME.sdkData}/SDKs/current/toolchain/arm-none-eabi/bin/arm-none-eabi-addr2line`;
    const r = await startPebbleUserProcess(tool, ['-a', '-f', '-e', await toLinuxPath(elf), ...addresses.map(hex)], undefined, { timeoutMs: 30_000 }).result;
    if (r.exitCode !== 0) { throw new Error(r.stderr.trim().split('\n').pop() || `exit ${r.exitCode}`); }
    return r.stdout;
}

export type Symbolizer = typeof addr2line;

/** The lines for the log, and the report for the notification. */
export interface ExplainedCrash { text: string; report: CrashReport }

export async function explainCrash(crash: CrashLine, build: InstalledBuild | undefined, platform: Platform | undefined, symbolize: Symbolizer = addr2line): Promise<ExplainedCrash> {
    const mine = build?.uuid === crash.uuid ? build : undefined;
    const who = `${mine?.name ?? `The app {${crash.uuid}}`}${crash.process === 'worker' ? '\'s worker' : ''}`;
    const raw = `PC ${hex(crash.pc)}, LR ${hex(crash.lr)}`;
    const unresolved = (why: string): ExplainedCrash => {
        const message = `${who} crashed (${raw}). No source line: ${why}`;
        return { text: `[crash] ${message}\n`, report: { message } };
    };
    if (!mine) { return unresolved('this is not the app that this window installed, or its build is not known.'); }
    const { projectDir } = mine;
    if (projectDir === undefined) { return unresolved('it was installed from a PBW file, so its source code is not known.'); }
    // The log of a physical watch does not name the platform; a build for one platform leaves no doubt.
    const platforms = [...new Set([...mine.binaries.keys()].map(k => k.split('/')[0]))];
    const target = platform ?? (platforms.length === 1 ? platforms[0] : undefined);
    if (!target) { return unresolved(`the app is built for ${platforms.join(', ')}, and the log does not say which one this watch runs.`); }
    const name = `${target}/pebble-${crash.process}`;
    const binary = mine.binaries.get(name);
    if (!binary) { return unresolved(`the installed app has no ${crash.process} build for ${target}.`); }
    const file = path.join(projectDir, 'build', target, `pebble-${crash.process}.elf`);
    const elfPath = path.join('build', target, `pebble-${crash.process}.elf`);
    const load = (): AppElf | string => {
        if (!fs.existsSync(file)) { return `${elfPath} is gone. Run the app again.`; }
        let elf: AppElf;
        try { elf = readElf(fs.readFileSync(file)); } catch (e) { return `${elfPath} cannot be read (${(e as Error).message}).`; }
        const id = elf.buildId;
        if (!id) { return 'the build has no build ID, so it cannot be matched with the installed app.'; }
        return binary.subarray(id.at, id.at + id.note.length).equals(id.note) ? elf : 'the project was built again after this app was installed. Run the app again.';
    };
    const elf = load();
    if (typeof elf === 'string') { return unresolved(elf); }
    const pc = inCode(elf, crash.pc) ? crash.pc : undefined;
    const call = callBefore(elf, crash.lr);
    const wanted = [pc, call].filter(a => a !== undefined);
    if (wanted.length === 0) {
        return unresolved(crash.pc || crash.lr ? 'both addresses are outside the app: in the firmware, or not valid.' : 'the firmware gave no address, for example after a stack overflow.');
    }
    let places: SourcePlace[];
    try { places = parseAddr2line(await symbolize(file, wanted), wanted); } catch (e) { return unresolved(`addr2line failed: ${(e as Error).message}`); }
    // A build that ran meanwhile may have replaced the file under addr2line.
    const after = load();
    if (typeof after === 'string') { return unresolved(after); }

    const root = pathKey(path.normalize(projectDir)) + path.sep;
    const locate = (place: SourcePlace) => {
        const mapped = place.file && path.normalize(toWindowsPath(place.file, projectDir));
        const own = mapped && pathKey(mapped).startsWith(root) && fs.existsSync(mapped) ? mapped : undefined;
        const base = mapped && path.basename(mapped);
        const fn = place.function ?? 'an unknown function';
        return {
            fn: place.function, file: own, line: place.line, base,
            short: `${fn} (${base ? `${base}:${place.line}` : 'no line information'})`,
            // "(line)" and not ":line": Theia links only this form when the path below the project has a space.
            long: `${fn}  ${base ? `${own ?? base}(${place.line})` : '(no line information)'}`,
        };
    };
    const at = pc === undefined ? undefined : locate(places[0]);
    const from = call === undefined ? undefined : locate(places[places.length - 1]);
    // After a call returned, LR still points into the function itself and says nothing about its caller.
    const caller = from && !(at?.fn && at.fn === from.fn) ? from : undefined;
    const message = at ? `${who} crashed in ${at.short}` : `${who} crashed outside its own code, called from ${from!.short}`;
    const lines = [message,
        `  PC ${hex(crash.pc)}  ${at ? at.long : 'in the firmware, or not a valid address (a bad function pointer)'}`,
        `  LR ${hex(crash.lr)}  ${caller ? `called from ${caller.long}` : from ? 'after a call in the same function, so the caller is not known' : 'not a return address in the app, so the caller is not known'}`];
    const shown = at ?? from!;
    const changed = [...new Set([at, caller].filter(p => p?.file && sourceChanged(projectDir, mine.sha256, p.file, file)).map(p => p!.base!))];
    const note = changed.length ? `${changed.join(' and ')} changed after this build, so the line may have moved.` : undefined;
    if (note) { lines.push(`  ${note}`); }
    return {
        text: lines.map(l => `[crash] ${l}\n`).join(''),
        report: { message: note ? `${message}. ${note}` : message, ...(shown.file ? { file: shown.file, line: shown.line } : {}) },
    };
}

/** Different crashes explained per log stream; an app can print any number of made-up fault lines. */
export const MAX_CRASHES = 10;
const MAX_LINE = 2000;

/**
 * Follows one log stream of one installed app. The stream is shown as it arrives; the explanation of a crash
 * follows when it is ready, at the start of a line. Each crash is explained in the log (one that repeats while
 * its explanation is still being made only once), and the same crash is reported once.
 */
export class CrashWatcher {
    protected tail = '';
    protected ready = '';
    protected queue: Promise<void> = Promise.resolve();
    protected readonly known = new Set<string>();
    protected readonly pending = new Set<string>();

    constructor(protected readonly output: (text: string) => void, protected readonly onCrash: (report: CrashReport) => void,
        protected readonly explain: (crash: CrashLine) => Promise<ExplainedCrash>) { }

    /** Text without escape sequences that has already been shown. */
    push(text: string): void {
        const lines = (this.tail + text).split('\n');
        this.tail = lines.pop()!.slice(0, MAX_LINE + 1);
        for (const line of lines) {
            const crash = line.length <= MAX_LINE ? parseCrash(line.trimEnd()) : undefined;
            if (crash) { this.add(crash); }
        }
        this.flush();
    }

    /** The stream has ended, and what was shown after it ends with a line break. */
    end(): void {
        this.tail = '';
        this.flush();
    }

    protected add(crash: CrashLine): void {
        const key = JSON.stringify(crash);
        const first = !this.known.has(key);
        if (this.pending.has(key) || (first && this.known.size >= MAX_CRASHES)) { return; }
        this.known.add(key);
        this.pending.add(key);
        this.queue = this.queue.then(async () => {
            const { text, report } = await this.explain(crash);
            this.ready += text;
            this.flush();
            if (first) { this.onCrash(report); }
        }).catch(e => console.warn(`A crash was not explained: ${(e as Error).message}`)).finally(() => this.pending.delete(key));
    }

    /** Never into a line that is still arriving. */
    protected flush(): void {
        if (this.tail || !this.ready) { return; }
        const text = this.ready;
        this.ready = '';
        this.output(text);
    }
}
