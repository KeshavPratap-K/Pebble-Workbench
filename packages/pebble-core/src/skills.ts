import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';

/**
 * The Pebble skills for agents: what is installed where, and installing, updating and removing them. Pebble
 * Workbench's runtime skill is shipped with the IDE; Core Devices' watchface skill is downloaded when the
 * user asks for it, from a commit and file hashes pinned below (its repository has no license, so it is
 * not shipped). A skill is a directory with a SKILL.md, which the agents discover themselves (the Claude Code
 * extension in `~/.claude/skills`; Codex and Theia's agents in `~/.agents/skills`); there is no skill
 * engine here.
 *
 * Rules: nothing is written without a call that names the skill and the place; only files that a
 * record of ours lists are ever changed or removed; a directory without a record belongs to the user
 * and is left alone; a file the user changed needs an explicit confirmation; the network is used only to
 * download a pinned skill that the user asked to install, and every file is checked against its pinned hash.
 */

export type SkillId = 'pebble-workbench-runtime' | 'pebble-watchface';

/** `shared`: `~/.agents/skills` (Codex, Theia's agents for GitHub Copilot). `claude`: Claude Code's user skills. */
export type SkillTargetId = 'shared' | 'claude';

/** A skill directory in a GitHub repository at one commit: each file with its Git blob id and size. */
export interface PinnedSkill {
    repo: string;
    commit: string;
    directory: string;
    files: readonly (readonly [path: string, blob: string, size: number])[];
}

export interface SkillDefinition {
    id: SkillId;
    title: string;
    publisher: string;
    description: string;
    /** Downloaded on request; without it the skill is shipped with the IDE. */
    pinned?: PinnedSkill;
}

export const SKILLS: readonly SkillDefinition[] = [
    {
        id: 'pebble-workbench-runtime', title: 'Pebble Workbench Runtime', publisher: 'Pebble Workbench',
        description: 'Tells an agent how to use the configured WSL runtime for Pebble commands and where the Pebble SDK documentation is.'
    },
    {
        id: 'pebble-watchface', title: 'Pebble Watchface Agent Skill', publisher: 'Core Devices',
        description: 'Teaches an agent to make Pebble watchfaces and watchapps in C or Alloy, build them and test them in the emulator.',
        pinned: {
            // https://github.com/coredevices/pebble-watchface-agent-skill, main on 2026-12-10 (commit of 2026-10-07).
            repo: 'coredevices/pebble-watchface-agent-skill', commit: 'ea2e01e85ac47a5e48fdb6e58376a55ff3e64299', directory: 'skills/pebble-watchface',
            files: [
                ['SKILL.md', 'bfc965639bd272de10a891629fa626aa1102d691', 34663],
                ['references/alloy-guide.md', '4c205c6163f11b58a6b21037a37daeec138d102d', 15997],
                ['references/animation-patterns.md', '9398d0b587a331075b0e837416497cdf455a08ec', 10434],
                ['references/drawing-guide.md', '040fac70434af69529dc96c7525c96d0b550c820', 8101],
                ['references/live-docs.md', '31d77323e333739c72c9714ae718998e94fae65d', 5551],
                ['references/watchapp-guide.md', '12718bd6a0c62a5e82b1afe2b37c66a6c2c43441', 8964],
                ['scripts/create_app_icons.py', '80a12ae7cc569ac88e0b6a3eff0d54460573dc1e', 1818],
                ['scripts/create_preview_gif.py', '0a2dd99aba1483c29e0c3a16be02d1a4085f3751', 4783],
                ['scripts/create_project.py', '4a448feca0653ed5fba71ef7c359457c6db4c1ce', 7448],
                ['scripts/generate_uuid.py', '943ee3a841c630402d78951a8f4553d69ef54dd8', 319],
                ['scripts/validate_project.py', '1c8f8dc5b6940aad67c734eba518c89c16ed5b62', 9089],
                ['templates/alloy-manifest.json', '50d28cc9844323e9b24cde407acd5ad3f4c78888', 125],
                ['templates/alloy-mdbl.c', '6959597a42ade67e6b697759d5760c00fcd8e7e2', 156],
                ['templates/alloy-package.json.template', '98700c4367780e69a6ab87cc30cae3098a64535c', 451],
                ['templates/alloy-watchface.js', 'ac7d7304af203243cfc18630bb213709ff62f79d', 1587],
                ['templates/animated-watchface.c', '795b67193f141076403b0fa0b260e74398ebf699', 13636],
                ['templates/package.json.template', 'd8ac2bcb37849ee73e86aa9f99f3cc1a192eef30', 432],
                ['templates/pkjs-weather.js', 'a764dfd433333ed970c0dc716c5a5868ffbb87cf', 2657],
                ['templates/static-watchface.c', '81a39857ef513f9860e1e0151f472a5d4a9ea3bc', 11520],
                ['templates/weather-watchface.c', '7d3a2331c0bc4bd461f51eb3b496eb9309de0ebf', 7925],
                ['templates/wscript.template', 'af4b97c97d878f9c3ac61514f0d9afe4cf204cce', 1462]
            ]
        }
    }
];

/** Where a pinned skill comes from, for people to check. */
export const pinnedUrl = (p: PinnedSkill) => `https://github.com/${p.repo}/tree/${p.commit}/${p.directory}`;

export const TARGET_LABEL: Record<SkillTargetId, string> = {
    shared: 'Codex and GitHub Copilot',
    claude: 'Claude Code'
};

export interface SkillRoots {
    targets: Record<SkillTargetId, string>;
    /** Read only: other places where a copy may exist. `covers` names the target it already serves. */
    others: { path: string; covers?: SkillTargetId }[];
    /** Our own records. */
    data: string;
    /** The skills shipped with the IDE. */
    bundled: string;
}

/**
 * The real folders. `PEBBLE_WORKBENCH_SKILL_HOME` stands in for the user's home (and then
 * `CLAUDE_CONFIG_DIR` is not followed), so that tests and trial runs leave the user's skills alone.
 */
export function skillRoots(options: { env?: Record<string, string | undefined>; configDir?: string; bundled: string }): SkillRoots {
    const env = options.env ?? process.env;
    const override = env.PEBBLE_WORKBENCH_SKILL_HOME;
    const home = override || homedir();
    const claude = !override && env.CLAUDE_CONFIG_DIR ? env.CLAUDE_CONFIG_DIR : join(home, '.claude');
    const others: SkillRoots['others'] = [];
    if (options.configDir) {
        others.push({ path: join(options.configDir, 'skills'), covers: 'shared' });
    }
    others.push({ path: join(home, '.codex', 'skills') }, { path: join(home, '.copilot', 'skills') });
    return {
        targets: { shared: join(home, '.agents', 'skills'), claude: join(claude, 'skills') },
        others,
        data: join(env.PEBBLE_WORKBENCH_DATA_DIR || join(homedir(), '.pebble-workbench'), 'skills'),
        bundled: options.bundled
    };
}

export type SkillState =
    | 'not-installed'
    /** Installed by Pebble Workbench and unchanged. */
    | 'managed'
    /** Installed by Pebble Workbench; some of its files were changed or removed since. */
    | 'modified'
    /** A copy that Pebble Workbench did not install; it is never touched. */
    | 'external';

export interface SkillLocation {
    target: SkillTargetId;
    path: string;
    state: SkillState;
    revision?: string;
    changed: string[];
}

export interface SkillStatus {
    id: SkillId;
    title: string;
    publisher: string;
    description: string;
    /** False while there is nothing to install. */
    available: boolean;
    unavailableReason?: string;
    /** The bundled or pinned revision; an installation of another one can be updated. */
    localRevision?: string;
    /** Set for a skill that is downloaded on request: where from. */
    downloadUrl?: string;
    locations: SkillLocation[];
    otherCopies: { path: string; covers?: SkillTargetId }[];
    /** Set when our record file cannot be read; then nothing counts as ours. */
    error?: string;
}

export interface SkillRequest {
    id: SkillId;
    targets: SkillTargetId[];
    /** The user confirmed that their changes to a managed installation may be overwritten. */
    overwriteModified?: boolean;
}

export type SkillOutcome =
    | 'installed' | 'updated' | 'unchanged' | 'removed'
    /** A copy of the user's is there already. */
    | 'kept-existing'
    | 'needs-confirmation'
    | 'failed';

export interface SkillResult {
    id: SkillId;
    target: SkillTargetId;
    outcome: SkillOutcome;
    message: string;
    changed?: string[];
}

const MAX_FILES = 200;

// ---------------------------------------------------------------- files

type Files = Map<string, Uint8Array>;

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;

/** A relative path with `/` that stays inside the skill's directory on Windows. */
export function safeRelativePath(path: string): boolean {
    if (!path || path.length > 200) {
        return false;
    }
    // eslint-disable-next-line no-control-regex
    return path.split('/').every(part => part !== '' && part !== '.' && part !== '..' && !/[\\:*?"<>|\x00-\x1f]/.test(part)
        && !/[. ]$/.test(part) && !RESERVED.test(part) && part.toLowerCase() !== '.git');
}

function inside(root: string, rel: string): string {
    const full = resolve(root, ...rel.split('/'));
    if (!safeRelativePath(rel) || !full.startsWith(resolve(root) + sep)) {
        throw new Error(`unsafe path in the skill: ${JSON.stringify(rel)}`);
    }
    return full;
}

async function lstat(path: string) {
    try {
        return await fs.lstat(path);
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
            return undefined;
        }
        throw e;
    }
}

/** True when a directory between the root and the file is a link, so writing there would leave the root. */
async function throughLink(root: string, rel: string): Promise<boolean> {
    let path = root;
    for (const part of rel.split('/')) {
        path = join(path, part);
        const stat = await lstat(path);
        if (!stat) {
            return false;
        }
        if (stat.isSymbolicLink()) {
            return true;
        }
    }
    return false;
}

async function readIfFile(path: string): Promise<Uint8Array | undefined> {
    const stat = await lstat(path);
    return stat?.isFile() ? fs.readFile(path) : undefined;
}

async function readTree(root: string, prefix = '', out: Files = new Map()): Promise<Files> {
    for (const entry of await fs.readdir(join(root, prefix), { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
            await readTree(root, rel, out);
        } else if (entry.isFile()) {
            out.set(rel, await fs.readFile(join(root, rel)));
        }
        if (out.size > MAX_FILES) {
            throw new Error('too many files for a skill');
        }
    }
    return out;
}

async function writeFiles(root: string, files: Files): Promise<void> {
    for (const [rel, bytes] of files) {
        const path = inside(root, rel);
        await fs.mkdir(resolve(path, '..'), { recursive: true });
        await fs.writeFile(path, bytes);
    }
}

export function skillFrontmatter(text: string): { name?: string; description?: string } | undefined {
    const block = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
    if (block === undefined) {
        return undefined;
    }
    const value = (key: string) => new RegExp(`^${key}:[ \\t]*(.+?)[ \\t]*$`, 'm').exec(block)?.[1].replace(/^(["'])(.*)\1$/, '$2');
    return { name: value('name'), description: value('description') };
}

function assertSkill(id: SkillId, files: Files): void {
    const main = files.get('SKILL.md');
    if (!main) {
        throw new Error('the skill has no SKILL.md');
    }
    const meta = skillFrontmatter(Buffer.from(main).toString('utf8'));
    // Theia's skill loader requires the name to equal the directory name.
    if (meta?.name !== id || !meta.description) {
        throw new Error(`SKILL.md does not describe a skill named ${id}`);
    }
}

// ---------------------------------------------------------------- records and the bundle

interface InstallRecord {
    id: SkillId;
    target: SkillTargetId;
    path: string;
    revision: string;
    /** Relative path to SHA-256 of what was written. */
    files: Record<string, string>;
    installedAt: string;
}

const recordFile = (roots: SkillRoots) => join(roots.data, 'installed.json');

async function readRecords(roots: SkillRoots): Promise<{ records: InstallRecord[]; error?: string }> {
    const bytes = await readIfFile(recordFile(roots));
    if (!bytes) {
        return { records: [] };
    }
    try {
        const json = JSON.parse(Buffer.from(bytes).toString('utf8')) as { installs?: unknown };
        if (!Array.isArray(json.installs)) {
            throw new Error('no list of installations');
        }
        const records = (json.installs as InstallRecord[]).filter(r => r && typeof r.path === 'string' && typeof r.revision === 'string'
            && typeof r.files === 'object' && Object.keys(r.files).every(safeRelativePath));
        return { records };
    } catch (e) {
        return { records: [], error: `${recordFile(roots)} cannot be read (${(e as Error).message}). No skill counts as installed by Pebble Workbench until it is repaired or removed.` };
    }
}

async function writeRecords(roots: SkillRoots, records: InstallRecord[]): Promise<void> {
    await fs.mkdir(roots.data, { recursive: true });
    const temp = `${recordFile(roots)}.${randomBytes(4).toString('hex')}.tmp`;
    await fs.writeFile(temp, JSON.stringify({ installs: records }, undefined, 2));
    await fs.rename(temp, recordFile(roots));
}

const skillPath = (roots: SkillRoots, id: SkillId, target: SkillTargetId) => join(roots.targets[target], id);

/** A record counts only for the folder it was made for, so a record cannot point anywhere else. */
function findRecord(records: InstallRecord[], roots: SkillRoots, id: SkillId, target: SkillTargetId): InstallRecord | undefined {
    return records.find(r => r.id === id && r.target === target && r.path === skillPath(roots, id, target));
}

interface Source { revision: string; files: Files }

/** Downloads a file's bytes, at most `maxBytes` of them; tests pass their own. */
export type SkillFetcher = (url: string, maxBytes: number) => Promise<Uint8Array>;

/** The real fetcher: stops reading as soon as the answer is longer than the pinned file. */
export const skillFetcher = (get: typeof fetch = fetch): SkillFetcher => async (url, maxBytes) => {
    const response = await get(url, { signal: AbortSignal.timeout(30_000), headers: { 'User-Agent': 'PebbleWorkbench' } });
    if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error(`${url} answered ${response.status}`);
    }
    const parts: Uint8Array[] = [];
    let total = 0;
    const reader = response.body.getReader();
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
        if ((total += part.value.length) > maxBytes) {
            await reader.cancel();
            throw new Error(`${url} is larger than the pinned file`);
        }
        parts.push(part.value);
    }
    return Buffer.concat(parts);
};

const fetchBytes = skillFetcher();

const gitBlobId = (bytes: Uint8Array) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

/** The pinned files from raw.githubusercontent.com, each checked against its size and Git blob id. */
async function pinnedSource(id: SkillId, pinned: PinnedSkill, fetcher: SkillFetcher): Promise<Source | { unavailable: string }> {
    const files: Files = new Map();
    try {
        for (const [rel, blob, size] of pinned.files) {
            if (!safeRelativePath(rel)) {
                throw new Error(`unsafe path ${rel}`);
            }
            const bytes = await fetcher(`https://raw.githubusercontent.com/${pinned.repo}/${pinned.commit}/${pinned.directory}/${rel}`, size);
            if (bytes.length !== size || gitBlobId(bytes) !== blob) {
                throw new Error(`${rel} is not the pinned file`);
            }
            files.set(rel, bytes);
        }
        assertSkill(id, files);
    } catch (e) {
        return { unavailable: `The download from GitHub failed: ${(e as Error).message}` };
    }
    return { revision: pinned.commit.slice(0, 12), files };
}

async function bundledSource(roots: SkillRoots, id: SkillId): Promise<Source | { unavailable: string }> {
    let files: Files;
    try {
        files = await readTree(join(roots.bundled, id));
        assertSkill(id, files);
    } catch (e) {
        return { unavailable: `The bundled skill is missing or broken: ${(e as Error).message}` };
    }
    const hash = createHash('sha256');
    for (const rel of [...files.keys()].sort()) {
        hash.update(`${rel}\0${sha256(files.get(rel)!)}\n`);
    }
    return { revision: hash.digest('hex').slice(0, 12), files };
}

// ---------------------------------------------------------------- status

/**
 * Directories under `root` that hold this skill, by directory name or by the name in SKILL.md. With
 * `anyOfName`, a directory of that name counts even without a SKILL.md, because it is in the way.
 */
async function copies(root: string, id: SkillId, anyOfName = false): Promise<string[]> {
    let names: string[];
    try {
        names = await fs.readdir(root);
    } catch {
        return [];
    }
    const found: string[] = [];
    for (const name of names) {
        const path = join(root, name);
        if (name === id && anyOfName) {
            found.push(path);
            continue;
        }
        try {
            if (skillFrontmatter(await fs.readFile(join(path, 'SKILL.md'), 'utf8'))?.name === id) {
                found.push(path);
            }
        } catch { /* not a skill */ }
    }
    return found;
}

async function changedFiles(record: InstallRecord): Promise<string[]> {
    const changed: string[] = [];
    for (const [rel, hash] of Object.entries(record.files)) {
        const bytes = await throughLink(record.path, rel) ? undefined : await readIfFile(inside(record.path, rel));
        if (!bytes || sha256(bytes) !== hash) {
            changed.push(rel);
        }
    }
    return changed.sort();
}

async function location(roots: SkillRoots, records: InstallRecord[], id: SkillId, target: SkillTargetId): Promise<SkillLocation> {
    const path = skillPath(roots, id, target);
    const record = findRecord(records, roots, id, target);
    const found = await copies(roots.targets[target], id, true);
    const stat = await lstat(path);
    if (record && stat?.isDirectory()) {
        const changed = await changedFiles(record);
        return { target, path, state: changed.length ? 'modified' : 'managed', revision: record.revision, changed };
    }
    return found.length
        ? { target, path: found.includes(path) ? path : found[0], state: 'external', changed: [] }
        : { target, path, state: 'not-installed', changed: [] };
}

export async function skillStatus(roots: SkillRoots): Promise<SkillStatus[]> {
    const { records, error } = await readRecords(roots);
    return Promise.all(SKILLS.map(async definition => {
        const local = definition.pinned ? { revision: definition.pinned.commit.slice(0, 12) } : await bundledSource(roots, definition.id);
        const unavailable = 'unavailable' in local ? local.unavailable : undefined;
        const otherCopies: SkillStatus['otherCopies'] = [];
        for (const other of roots.others) {
            for (const path of await copies(other.path, definition.id)) {
                otherCopies.push({ path, covers: other.covers });
            }
        }
        return {
            id: definition.id, title: definition.title, publisher: definition.publisher, description: definition.description,
            available: !unavailable, unavailableReason: unavailable,
            localRevision: 'revision' in local ? local.revision : undefined,
            downloadUrl: definition.pinned && pinnedUrl(definition.pinned),
            locations: await Promise.all((['shared', 'claude'] as const).map(t => location(roots, records, definition.id, t))),
            otherCopies, error
        };
    }));
}

// ---------------------------------------------------------------- changes

async function installOne(roots: SkillRoots, request: SkillRequest, target: SkillTargetId, from: Source): Promise<SkillResult> {
    const { id } = request;
    const done = (outcome: SkillOutcome, message: string, changed?: string[]): SkillResult => ({ id, target, outcome, message, changed });
    const { records, error } = await readRecords(roots);
    if (error) {
        return done('failed', error);
    }
    const here = await location(roots, records, id, target);
    if (here.state === 'external') {
        return done('kept-existing', `${here.path} is already there and was not installed by Pebble Workbench. It was left as it is.`);
    }
    const covering = (await Promise.all(roots.others.filter(o => o.covers === target).map(o => copies(o.path, id)))).flat();
    if (here.state === 'not-installed' && covering.length) {
        return done('kept-existing', `${covering[0]} already provides this skill to the same agents. Nothing was added.`);
    }

    const path = skillPath(roots, id, target);
    const record = findRecord(records, roots, id, target);
    const existing = record && here.state !== 'not-installed' ? record : undefined;
    const hashes = Object.fromEntries([...from.files].map(([rel, bytes]) => [rel, sha256(bytes)]));

    if (!existing) {
        const stat = await lstat(path);
        if (stat) {
            return done('kept-existing', `${path} exists already. It was left as it is.`);
        }
        const temp = join(roots.targets[target], `.${id}.${randomBytes(4).toString('hex')}.tmp`);
        try {
            await writeFiles(temp, from.files);
            await fs.rename(temp, path);
        } finally {
            await fs.rm(temp, { recursive: true, force: true });
        }
    } else {
        // Files the user changed or removed, and files of theirs where a new bundled file would go.
        const conflicts = new Set(here.changed);
        for (const rel of from.files.keys()) {
            if (await throughLink(path, rel)) {
                return done('failed', `${join(path, rel)} goes through a link; nothing was changed.`);
            }
            const bytes = await readIfFile(inside(path, rel));
            if (!(rel in existing.files) && bytes && sha256(bytes) !== hashes[rel]) {
                conflicts.add(rel);
            }
        }
        if (conflicts.size && !request.overwriteModified) {
            return done('needs-confirmation', `${conflicts.size} file(s) in ${path} were changed since the installation.`, [...conflicts].sort());
        }
        if (!conflicts.size && existing.revision === from.revision) {
            return done('unchanged', 'Already installed and up to date.');
        }
        await writeFiles(path, from.files);
        for (const [rel, hash] of Object.entries(existing.files)) {
            if (!(rel in hashes) && !await throughLink(path, rel)) {
                const bytes = await readIfFile(inside(path, rel));
                if (bytes && sha256(bytes) === hash) {
                    await fs.rm(inside(path, rel));
                    await removeEmptyParents(path, rel);
                }
            }
        }
    }

    const record2: InstallRecord = { id, target, path, revision: from.revision, files: hashes, installedAt: new Date().toISOString() };
    await writeRecords(roots, [...records.filter(r => !(r.id === id && r.target === target && r.path === path)), record2]);
    return done(existing ? 'updated' : 'installed', `${existing ? 'Updated' : 'Installed'} in ${path}.`);
}

/** Installs, updates or reinstalls exactly what is asked for. Without requests nothing happens: no file and no folder. */
export function installSkills(roots: SkillRoots, requests: readonly SkillRequest[], fetcher: SkillFetcher = fetchBytes): Promise<SkillResult[]> {
    return withRecords(roots, () => install(roots, requests, fetcher));
}

/**
 * installed.json is read and written whole, so two changes at once could lose a record (that copy would then
 * count as the user's). Changes to one record file run one after another, whoever calls.
 */
const recordQueues = new Map<string, Promise<unknown>>();
function withRecords<T>(roots: SkillRoots, body: () => Promise<T>): Promise<T> {
    const key = recordFile(roots);
    const next = (recordQueues.get(key) ?? Promise.resolve()).then(body, body);
    const settled = next.catch(() => undefined);
    recordQueues.set(key, settled);
    void settled.then(() => { if (recordQueues.get(key) === settled) { recordQueues.delete(key); } });
    return next;
}

async function install(roots: SkillRoots, requests: readonly SkillRequest[], fetcher: SkillFetcher): Promise<SkillResult[]> {
    const results: SkillResult[] = [];
    for (const request of requests) {
        const targets = [...new Set(request.targets)].filter(t => t === 'shared' || t === 'claude');
        const definition = SKILLS.find(s => s.id === request.id);
        if (!definition || !targets.length) {
            continue;
        }
        let from: Source | undefined;
        let failure: string | undefined;
        // A copy of the user's needs no source.
        const states = (await skillStatus(roots)).find(s => s.id === request.id)!;
        const needed = targets.filter(t => states.locations.find(l => l.target === t)!.state !== 'external'
            && !(states.locations.find(l => l.target === t)!.state === 'not-installed' && states.otherCopies.some(c => c.covers === t)));
        if (needed.length) {
            const bundled = definition.pinned ? await pinnedSource(request.id, definition.pinned, fetcher) : await bundledSource(roots, request.id);
            if ('unavailable' in bundled) {
                failure = bundled.unavailable;
            } else {
                from = bundled;
            }
        }
        for (const target of targets) {
            try {
                results.push(failure && needed.includes(target)
                    ? { id: request.id, target, outcome: 'failed', message: failure }
                    : await installOne(roots, request, target, from ?? { revision: '', files: new Map() }));
            } catch (e) {
                results.push({ id: request.id, target, outcome: 'failed', message: (e as Error).message });
            }
        }
    }
    return results;
}

async function removeEmptyParents(root: string, rel: string): Promise<void> {
    const parts = rel.split('/').slice(0, -1);
    while (parts.length) {
        try {
            await fs.rmdir(join(root, ...parts));
        } catch {
            return;
        }
        parts.pop();
    }
}

/**
 * Removes the files that Pebble Workbench wrote. Files the user changed stay unless confirmed; files
 * Pebble Workbench did not write always stay, and so does the directory that holds them.
 */
export function uninstallSkill(roots: SkillRoots, id: SkillId, target: SkillTargetId, removeModified = false): Promise<SkillResult> {
    return withRecords(roots, () => uninstall(roots, id, target, removeModified));
}

async function uninstall(roots: SkillRoots, id: SkillId, target: SkillTargetId, removeModified: boolean): Promise<SkillResult> {
    const done = (outcome: SkillOutcome, message: string, changed?: string[]): SkillResult => ({ id, target, outcome, message, changed });
    const { records, error } = await readRecords(roots);
    if (error) {
        return done('failed', error);
    }
    const record = findRecord(records, roots, id, target);
    if (!record) {
        return done('kept-existing', 'Pebble Workbench did not install this copy, so it does not remove it.');
    }
    const stat = await lstat(record.path);
    if (stat?.isSymbolicLink()) {
        return done('failed', `${record.path} is now a link; remove it yourself.`);
    }
    const changed = stat ? await changedFiles(record) : [];
    const stillThere = [];
    for (const rel of changed) {
        if (!await throughLink(record.path, rel) && await readIfFile(inside(record.path, rel))) {
            stillThere.push(rel);
        }
    }
    if (stillThere.length && !removeModified) {
        return done('needs-confirmation', `${stillThere.length} file(s) in ${record.path} were changed since the installation.`, stillThere);
    }
    if (stat) {
        for (const rel of Object.keys(record.files)) {
            if (!await throughLink(record.path, rel) && await readIfFile(inside(record.path, rel))) {
                await fs.rm(inside(record.path, rel));
            }
            await removeEmptyParents(record.path, rel);
        }
        await fs.rmdir(record.path).catch(() => undefined);
    }
    await writeRecords(roots, records.filter(r => r !== record));
    return done('removed', await lstat(record.path)
        ? `Removed the files Pebble Workbench installed. ${basename(record.path)} still holds other files, which stay.`
        : `Removed ${record.path}.`);
}
