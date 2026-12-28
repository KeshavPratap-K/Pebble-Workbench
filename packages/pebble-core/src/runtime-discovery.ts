import * as fs from 'node:fs';
import * as path from 'node:path';
import { DISTRO_RE, RuntimeChoice, loadRuntimeChoice, runtimeConfigPath, runtimeRoot, saveRuntimeChoice } from './runtime-config.js';
import { trimEndOf } from './trim-end.js';
import { WslResult, buildWslArgs, managedRuntime, startProcess, wslExePath } from './wsl.js';

/**
 * Which WSL distributions exist and who owns them, and the runtime descriptor that says which one the IDE
 * works with. Discovery only reads: `wsl --list --verbose` and the registry never start a distribution
 * (only reading the in-distro ownership marker does, and only for the one that is looked into), and
 * nothing is created, changed or removed. Ownership comes from evidence, never from a name.
 */

/** Distributions that belong to other programs. */
export const INTERNAL_DISTRO_RE = /^(docker-desktop(-data)?|rancher-desktop(-data)?|podman-.*)$/i;

export interface WslRegistration {
    name: string;
    /** From the registry; absent when only `wsl --list` knew the name. */
    guid?: string;
    basePath?: string;
    wslVersion?: number;
    /** The distribution's own default user; 0 is root. Commands here always name their user explicitly. */
    defaultUid?: number;
    isDefault: boolean;
    /** wsl.exe's own word (localized); `running` is only set when it is the English one. */
    stateText?: string;
    running?: boolean;
    /** Belongs to another program (Docker, Rancher, Podman). */
    internal: boolean;
}

const clean = (text: string) => text.replace(/^\uFEFF/, '').replace(/\0/g, '');

/**
 * Rows of `wsl --list --verbose`. The header is localized, so a row is any line that ends with the
 * version digits after a state word; the name is the rest (it can contain spaces). WSL writes UTF-16
 * unless WSL_UTF8 is honored: that arrives here with a NUL after every character, which is dropped.
 */
export function parseDistributionTable(output: string): { name: string; stateText: string; version: number; isDefault: boolean }[] {
    return clean(output).split(/\r?\n/).flatMap(line => {
        // In two steps from the end: one pattern for the whole row takes very long on a row with many tabs.
        const end = /\s(\S+)\s+(\d+)$/.exec(line.trimEnd());
        const start = end && /^(\*?)\s*(\S.*)$/.exec(line.slice(0, end.index).trim());
        return start ? [{ name: start[2], stateText: end[1], version: Number(end[2]), isDefault: start[1] === '*' }] : [];
    });
}

export interface RegistryEntry { guid: string; values: Record<string, string> }

/** The distributions in `reg query HKCU\...\Lxss /s`, and the default one's GUID. */
export function parseLxssRegistry(output: string): { entries: RegistryEntry[]; defaultGuid?: string } {
    const entries: RegistryEntry[] = [];
    let defaultGuid: string | undefined;
    let current: RegistryEntry | undefined;
    for (const line of clean(output).split(/\r?\n/)) {
        const key = /\\Lxss\\(\{[0-9A-Fa-f-]+\})\s*$/.exec(line);
        if (key) { current = { guid: key[1].toLowerCase(), values: {} }; entries.push(current); continue; }
        if (/\\Lxss\s*$/.test(line)) { current = undefined; continue; }
        const value = /^\s+(\S+)\s+REG_\w+\s(.*)$/s.exec(line);
        const text = value?.[2].trim() ?? '';
        if (!value || !/^.*$/.test(text)) { continue; }
        if (current) { current.values[value[1]] = text; } else if (value[1] === 'DefaultDistribution') { defaultGuid = text.toLowerCase(); }
    }
    return { entries: entries.filter(e => e.values.DistributionName), defaultGuid };
}

const dword = (text: string | undefined) => text !== undefined && /^0x[0-9a-f]+$/i.test(text) ? parseInt(text, 16) : undefined;
/** The registry stores long paths as \\?\C:\... */
const plainPath = (p: string | undefined) => p?.replace(/^\\\\\?\\/, '');

/** Joins the two views by name. Either can be missing (an old WSL without the registry layout, or a name only the registry has). */
export function mergeRegistrations(table: ReturnType<typeof parseDistributionTable>, registry: ReturnType<typeof parseLxssRegistry>): WslRegistration[] {
    const byName = new Map<string, WslRegistration>();
    for (const e of registry.entries) {
        const name = e.values.DistributionName;
        byName.set(name, {
            name, guid: e.guid, basePath: plainPath(e.values.BasePath), wslVersion: dword(e.values.Version), defaultUid: dword(e.values.DefaultUid),
            isDefault: e.guid === registry.defaultGuid, internal: INTERNAL_DISTRO_RE.test(name),
        });
    }
    for (const row of table) {
        const known = byName.get(row.name);
        const state = /^running$/i.test(row.stateText) ? true : /^stopped$/i.test(row.stateText) ? false : undefined;
        byName.set(row.name, {
            ...(known ?? { name: row.name, internal: INTERNAL_DISTRO_RE.test(row.name) }),
            wslVersion: row.version, isDefault: row.isDefault || (known?.isDefault ?? false), stateText: row.stateText, running: state,
        });
    }
    return [...byName.values()];
}

type Run = Pick<WslResult, 'exitCode' | 'stdout' | 'stderr' | 'timedOut'> & { cancelled?: boolean };

export interface DiscoveryHost {
    wslInstalled(): boolean;
    wsl(args: string[], timeoutMs: number, signal?: AbortSignal): Promise<Run>;
    /** Output of `reg query HKCU\Software\Microsoft\Windows\CurrentVersion\Lxss /s`; empty when the key does not exist. */
    registry(): Promise<string>;
    readText(file: string): string | undefined;
    env: NodeJS.ProcessEnv;
}

const LXSS_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss';

/**
 * `reg query <key> /s` as UTF-8. reg.exe writes in its console's code page, in which a user folder with a
 * letter such as ë or ж would not compare equal to the same folder from the file system. startProcess gives
 * cmd.exe a console of its own, so the code page is only changed for this one command. `key` is a constant,
 * never user input.
 */
export async function readRegistryKey(key: string): Promise<WslResult> {
    if (!/^[A-Za-z0-9\\-]+$/.test(key)) { throw new Error(`Refusing to read the registry key ${JSON.stringify(key)}.`); }
    const system32 = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
    return startProcess(path.win32.join(system32, 'cmd.exe'), ['/d', '/c', `chcp 65001 >nul & reg.exe query ${key} /s`], { timeoutMs: 15_000 }).result;
}

export const discoveryHost = (): DiscoveryHost => ({
    wslInstalled: () => fs.existsSync(wslExePath()),
    wsl: (args, timeoutMs, signal) => startProcess(wslExePath(), args, { timeoutMs, signal }).result,
    registry: async () => {
        const r = await readRegistryKey(LXSS_KEY);
        return r.exitCode === 0 ? r.stdout : '';
    },
    readText: file => { try { return fs.readFileSync(file, 'utf8'); } catch { return undefined; } },
    env: process.env,
});

export interface WslDiscovery {
    wslInstalled: boolean;
    distributions: WslRegistration[];
    /** Why the list could not be read (not for "no distributions"). */
    error?: string;
}

/** Reads the registrations without starting any distribution. */
export async function discoverWsl(host: DiscoveryHost = discoveryHost(), signal?: AbortSignal): Promise<WslDiscovery> {
    if (!host.wslInstalled()) { return { wslInstalled: false, distributions: [], error: 'WSL is not installed.' }; }
    const [list, registry] = await Promise.all([host.wsl(['--list', '--verbose'], 30_000, signal), host.registry().catch(() => '')]);
    const table = parseDistributionTable(list.stdout);
    const distributions = mergeRegistrations(table, parseLxssRegistry(registry));
    // Without any distribution wsl.exe exits non-zero too, which is not an error here.
    return { wslInstalled: true, distributions, error: list.timedOut ? 'WSL did not answer in time.' : undefined };
}

// ---- Ownership ----

export interface HostRecord {
    owner: 'pebble-workbench';
    distro: string;
    installId: string;
    installPath?: string;
    /** Where the root file system came from: an https URL of the Ubuntu base (fresh) or the local archive's path. */
    baseUrl?: string;
    status?: string;
}

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Where the runtime scripts keep the host record of `distro`, in the order they are read: `<runtimeRoot>\state\<distro>.json`
 * (common.ps1's Resolve-Root, also where Runtime Setup commits), then the legacy %LOCALAPPDATA%\PebbleWorkbench\state\<distro>.json.
 */
export function hostRecordPaths(distro: string, env: NodeJS.ProcessEnv = process.env): string[] {
    if (!DISTRO_RE.test(distro)) { return []; }
    const root = runtimeRoot(env);
    const legacy = env.LOCALAPPDATA && path.win32.isAbsolute(env.LOCALAPPDATA) ? path.win32.join(env.LOCALAPPDATA, 'PebbleWorkbench', 'state', `${distro}.json`) : undefined;
    return [root && path.win32.join(root, 'state', `${distro}.json`), legacy].filter((p): p is string => !!p);
}

/** The first of `hostRecordPaths`: where a new record is written. */
export const hostRecordPath = (distro: string, env: NodeJS.ProcessEnv = process.env): string | undefined => hostRecordPaths(distro, env)[0];

export function parseHostRecord(text: string, distro: string): { record?: HostRecord; problem?: string } {
    let v: Record<string, unknown>;
    try { v = JSON.parse(clean(text)); } catch { return { problem: 'the host record is not valid JSON' }; }
    if (v?.owner !== 'pebble-workbench') { return { problem: 'the host record is not from Pebble Workbench' }; }
    if (v.distro !== distro) { return { problem: `the host record is for ${JSON.stringify(v.distro)}` }; }
    if (typeof v.installId !== 'string' || !GUID_RE.test(v.installId)) { return { problem: 'the host record has no valid installId' }; }
    const text1 = (x: unknown) => typeof x === 'string' && x ? x : undefined;
    return { record: { owner: 'pebble-workbench', distro, installId: v.installId.toLowerCase(), installPath: text1(v.installPath), baseUrl: text1(v.baseUrl), status: text1(v.status) } };
}

export function readHostRecord(distro: string, host: Pick<DiscoveryHost, 'readText' | 'env'>): { record?: HostRecord; problem?: string } {
    const files = hostRecordPaths(distro, host.env);
    if (files.length === 0) { return { problem: 'the host record folder is unknown' }; }
    for (const file of files) {
        const text = host.readText(file);
        if (text !== undefined) { return parseHostRecord(text, distro); }
    }
    return {};
}

export type Marker =
    | { state: 'unchecked' }
    | { state: 'absent' }
    | { state: 'unreadable'; reason: string }
    | { state: 'present'; installId?: string };

/** The in-distro marker /etc/pebble-workbench/owner.json (the file's content, or undefined when it is not ours). */
export function parseMarker(text: string): Marker {
    try {
        const v = JSON.parse(clean(text));
        return v?.owner === 'pebble-workbench' ? { state: 'present', installId: typeof v.installId === 'string' ? v.installId.toLowerCase() : undefined } : { state: 'present' };
    } catch { return { state: 'unreadable', reason: 'the marker is not valid JSON' }; }
}

export type Ownership = 'workbench-managed' | 'external' | 'unknown';

const comparable = (p: string) => trimEndOf(path.win32.normalize(plainPath(p)!), '\\/').toLowerCase();
/** Same Windows path, ignoring case, a long-path prefix and trailing separators. */
export const samePath = (a: string, b: string) => comparable(a) === comparable(b);

/**
 * What the evidence supports. Managed needs all three to agree: the host record, the registered install
 * path and the marker's installId. A marker alone (it travels inside any exported archive) or a record alone proves
 * nothing; a distribution without any trace of ours is external. A name never counts.
 */
export function judgeOwnership(evidence: { record?: HostRecord; recordProblem?: string; basePath?: string; marker: Marker }): { ownership: Ownership; reason: string } {
    const { record, recordProblem, basePath, marker } = evidence;
    if (!record) {
        if (recordProblem) { return { ownership: 'unknown', reason: `Not claimed: ${recordProblem}.` }; }
        if (marker.state === 'absent') { return { ownership: 'external', reason: 'No host record and no marker: it was not created by Pebble Workbench.' }; }
        if (marker.state === 'present') { return { ownership: 'unknown', reason: 'It has a marker but there is no host record of this installation (an imported copy, or a record that was removed).' }; }
        return { ownership: 'unknown', reason: marker.state === 'unreadable' ? `Not claimed: ${marker.reason}.` : 'There is no host record; the marker was not read yet.' };
    }
    if (record.installPath && basePath && !samePath(record.installPath, basePath)) {
        return { ownership: 'unknown', reason: `The host record names ${record.installPath} but the distribution is registered at ${basePath}.` };
    }
    if (marker.state === 'unchecked') { return { ownership: 'unknown', reason: 'The host record exists; the marker in the distribution was not read yet.' }; }
    if (marker.state === 'absent') { return { ownership: 'unknown', reason: 'The host record exists but the distribution has no ownership marker.' }; }
    if (marker.state === 'unreadable') { return { ownership: 'unknown', reason: `Not claimed: ${marker.reason}.` }; }
    if (marker.installId !== record.installId) { return { ownership: 'unknown', reason: 'The marker and the host record belong to different installations.' }; }
    return { ownership: 'workbench-managed', reason: 'The host record, the install path and the marker agree.' };
}

/** Reads the marker as `user`, which starts the distribution if it is stopped. Read only. */
export async function readMarker(host: Pick<DiscoveryHost, 'wsl'>, distribution: string, user: string, markerPath = managedRuntime().ownerMarker, signal?: AbortSignal): Promise<Marker> {
    const r = await host.wsl(buildWslArgs({ distribution, user, executable: '/usr/bin/cat', args: [markerPath] }), 90_000, signal);
    if (r.timedOut) { return { state: 'unreadable', reason: 'the distribution did not answer in time' }; }
    if (r.cancelled) { return { state: 'unreadable', reason: 'cancelled' }; }
    if (r.exitCode === 1 && /No such file/i.test(r.stderr)) { return { state: 'absent' }; }
    return r.exitCode === 0 ? parseMarker(r.stdout) : { state: 'unreadable', reason: `the marker could not be read (exit ${r.exitCode})` };
}

// ---- The descriptor ----

export type RuntimeOrigin = 'fresh' | 'remote-archive' | 'local-archive' | 'existing' | 'unknown';

export type ValidationState = 'not-checked' | 'checking' | 'ready' | 'failed' | 'stale';

export interface RuntimeDescriptor {
    /** `user@distribution`, the key the rest of the IDE uses. */
    id: string;
    platform: 'windows-wsl2';
    distroName: string;
    linuxUser: string;
    home: string;
    /** `saved`: the user's runtime.json says so. `legacy-default`: nothing saved yet, Pebble-Dev is assumed (until adoptLegacyRuntime records it). */
    selection: 'saved' | 'legacy-default';
    origin: RuntimeOrigin;
    ownership: Ownership;
    ownershipReason: string;
    registered: boolean;
    wslVersion?: number;
    installPath?: string;
    /** The host record's installId; a copy of an archive gets a new one. */
    installId?: string;
    /** The distribution's own default user is root. Informational: every command here names its user. */
    defaultUserIsRoot?: boolean;
    architecture?: string;
    detectedToolVersions: Record<string, string>;
    validation: ValidationState;
    validatedAt?: string;
    validatorVersion?: number;
}

/** Origin from the host record: the scripts record where the root file system came from. */
export function originOf(managed: boolean, record: HostRecord | undefined): RuntimeOrigin {
    if (!managed) { return 'existing'; }
    if (!record?.baseUrl) { return 'unknown'; }
    return /^https:\/\//i.test(record.baseUrl) ? 'fresh' : path.win32.isAbsolute(record.baseUrl) ? 'local-archive' : 'unknown';
}

export interface DescriptorInput {
    target: { distribution: string; user: string; home: string; managed: boolean };
    selection: RuntimeDescriptor['selection'];
    discovery: WslDiscovery;
    record?: { record?: HostRecord; problem?: string };
    marker?: Marker;
    versions?: Record<string, string>;
    architecture?: string;
    validation?: ValidationRecord;
    /** Fingerprint of what is installed now; a different one in the stored result makes it stale. */
    fingerprint?: string;
}

export function buildDescriptor(input: DescriptorInput): RuntimeDescriptor {
    const { target, discovery } = input;
    const registration = discovery.distributions.find(d => d.name === target.distribution);
    const { ownership, reason } = judgeOwnership({ record: input.record?.record, recordProblem: input.record?.problem, basePath: registration?.basePath, marker: input.marker ?? { state: 'unchecked' } });
    const saved = input.validation;
    const validation: ValidationState = !saved ? 'not-checked'
        : input.fingerprint !== undefined && saved.fingerprint !== input.fingerprint ? 'stale' : saved.ready ? 'ready' : 'failed';
    return {
        id: runtimeId(target), platform: 'windows-wsl2', distroName: target.distribution, linuxUser: target.user, home: target.home,
        selection: input.selection, origin: originOf(target.managed || ownership === 'workbench-managed', input.record?.record),
        ownership, ownershipReason: reason, registered: !!registration, wslVersion: registration?.wslVersion, installPath: registration?.basePath,
        installId: input.record?.record?.installId, defaultUserIsRoot: registration?.defaultUid === undefined ? undefined : registration.defaultUid === 0,
        architecture: input.architecture, detectedToolVersions: input.versions ?? {},
        validation, validatedAt: saved?.validatedAt, validatorVersion: saved?.validatorVersion,
    };
}

export const runtimeId = (target: { distribution: string; user: string }) => `${target.user}@${target.distribution}`;

// ---- Stored validation result ----

export interface ValidationRecord {
    runtimeId: string;
    validatedAt: string;
    validatorVersion: number;
    /** What the result is about: registration, installation, tool and SDK versions. */
    fingerprint: string;
    ready: boolean;
    checks: { id: string; status: string; required: boolean; version?: string }[];
}

export const validationFingerprint = (parts: { guid?: string; installId?: string; versions?: Record<string, string>; validatorVersion: number }) =>
    [parts.guid ?? '-', parts.installId ?? '-', parts.versions?.['pebble-tool'] ?? '-', parts.versions?.sdk ?? '-', `v${parts.validatorVersion}`].join('|');

export const validationPath = (configFile = runtimeConfigPath()) => path.join(path.dirname(configFile), 'runtime-validation.json');

export function saveValidation(record: ValidationRecord, file = validationPath()): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file + '.tmp', JSON.stringify(record, undefined, 2) + '\n', 'utf8');
    fs.renameSync(file + '.tmp', file);
}

/** The stored result of this runtime; a result for another runtime, or a damaged file, counts as none. */
export function loadValidation(id: string, file = validationPath()): ValidationRecord | undefined {
    try {
        const v = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as ValidationRecord;
        return v.runtimeId === id && typeof v.fingerprint === 'string' && typeof v.ready === 'boolean' && Array.isArray(v.checks) ? v : undefined;
    } catch { return undefined; }
}

// ---- Migration ----

/**
 * An IDE that has no saved runtime has always used Pebble-Dev. This records that choice once, and only
 * when the evidence says Pebble-Dev is ours, so that nothing depends on an unwritten default any more.
 * It never changes an existing file, and it changes nothing in WSL. Pebble-Dev itself is not touched.
 */
export async function adoptLegacyRuntime(host: DiscoveryHost = discoveryHost(), file = runtimeConfigPath()): Promise<{ adopted: boolean; reason: string }> {
    if (fs.existsSync(file) || fs.existsSync(file + '.tmp')) { return { adopted: false, reason: 'A runtime was already saved (or the file is there and must be fixed by hand).' }; }
    const target = managedRuntime();
    const discovery = await discoverWsl(host);
    const registration = discovery.distributions.find(d => d.name === target.distribution);
    if (!registration || registration.wslVersion !== 2) { return { adopted: false, reason: `${target.distribution} is not a registered WSL 2 distribution.` }; }
    const record = readHostRecord(target.distribution, host);
    if (!record.record) { return { adopted: false, reason: record.problem ?? 'There is no host record of it.' }; }
    const marker = await readMarker(host, target.distribution, target.user);
    const { ownership, reason } = judgeOwnership({ record: record.record, basePath: registration.basePath, marker });
    if (ownership !== 'workbench-managed') { return { adopted: false, reason }; }
    saveRuntimeChoice({ mode: 'managed' }, file);
    return { adopted: true, reason: `${target.distribution} is managed by Pebble Workbench; saved as the runtime.` };
}

/** The saved choice, for a descriptor: what was saved, or the legacy default. */
export function savedSelection(file = runtimeConfigPath()): { selection: RuntimeDescriptor['selection']; choice?: RuntimeChoice; error?: string } {
    const saved = loadRuntimeChoice(file);
    return saved.choice ? { selection: 'saved', choice: saved.choice } : { selection: 'legacy-default', error: saved.error };
}
