import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { TestContext } from 'node:test';
import { SKILLS, SkillRoots, installSkills, pinnedUrl, safeRelativePath, skillFetcher, skillRoots, skillStatus, uninstallSkill } from './skills.js';

// Everything runs in temporary folders; the user's skill folders are never read or written.

/** The bundle that ships with the IDE. */
const SHIPPED = resolve(__dirname, '..', '..', '..', 'apps', 'desktop', 'resources', 'skills');

const ID = 'pebble-workbench-runtime';
const skillText = (name: string, body: string) => `---\nname: ${name}\ndescription: A test skill.\n---\n\n${body}\n`;
const BUNDLE: Record<string, string> = {
    'SKILL.md': skillText(ID, 'Version one.'),
    'references/runtime.md': 'runtime',
    'templates/example.txt': 'example'
};

async function setup(t: TestContext, options: { bundle?: Record<string, string> } = {}) {
    const dir = await fs.mkdtemp(join(tmpdir(), 'pebble-skills-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const home = join(dir, 'home');
    await fs.mkdir(home);
    const bundled = options.bundle ? join(dir, 'bundle') : SHIPPED;
    if (options.bundle) {
        await write(join(bundled, ID), options.bundle);
    }
    const roots = skillRoots({ env: { PEBBLE_WORKBENCH_SKILL_HOME: home, PEBBLE_WORKBENCH_DATA_DIR: join(dir, 'data'), CLAUDE_CONFIG_DIR: 'C:\\must-not-be-used' }, configDir: join(dir, 'config'), bundled });
    return { dir, home, roots };
}

async function write(root: string, files: Record<string, string>) {
    for (const [path, text] of Object.entries(files)) {
        await fs.mkdir(resolve(root, path, '..'), { recursive: true });
        await fs.writeFile(join(root, path), text);
    }
}

const read = (path: string) => fs.readFile(path, 'utf8');
const exists = (path: string) => fs.access(path).then(() => true, () => false);
const status = async (roots: SkillRoots) => (await skillStatus(roots)).find(s => s.id === ID)!;
const states = async (roots: SkillRoots) => Object.fromEntries((await status(roots)).locations.map(l => [l.target, l.state]));

test('a stand-in home keeps every skill folder inside it', async t => {
    const { dir, roots } = await setup(t);
    for (const path of [...Object.values(roots.targets), ...roots.others.map(o => o.path), roots.data]) {
        assert.ok(path.startsWith(dir), path);
    }
});

test('no request writes nothing', async t => {
    const { dir, roots } = await setup(t);
    assert.deepEqual(await installSkills(roots, []), []);
    assert.deepEqual(await installSkills(roots, [{ id: ID, targets: [] }]), []);
    assert.deepEqual(await states(roots), { shared: 'not-installed', claude: 'not-installed' });
    assert.deepEqual(await fs.readdir(join(dir, 'home')), []);
    assert.equal(await exists(join(dir, 'data')), false);
});

test('the shipped runtime skill is available and installs in both places', async t => {
    const { roots } = await setup(t);
    const runtime = await status(roots);
    assert.equal(runtime.available, true, runtime.unavailableReason);
    const results = await installSkills(roots, [{ id: ID, targets: ['shared', 'claude'] }]);
    assert.deepEqual(results.map(r => r.outcome), ['installed', 'installed']);
    assert.deepEqual(await states(roots), { shared: 'managed', claude: 'managed' });
});

test('a missing bundle is reported and installs nothing', async t => {
    const { roots } = await setup(t, { bundle: { 'README.md': 'no skill here' } });
    const runtime = await status(roots);
    assert.equal(runtime.available, false);
    assert.match(runtime.unavailableReason!, /no SKILL\.md/);
    const [result] = await installSkills(roots, [{ id: ID, targets: ['claude'] }]);
    assert.equal(result.outcome, 'failed');
    assert.equal(await exists(join(roots.targets.claude, ID)), false);
});

test('two skill changes at once keep both records', async t => {
    const { roots } = await setup(t);
    const results = await Promise.all([
        installSkills(roots, [{ id: ID, targets: ['shared'] }]),
        installSkills(roots, [{ id: ID, targets: ['claude'] }]),
    ]);
    assert.deepEqual(results.flat().map(r => r.outcome), ['installed', 'installed']);
    assert.deepEqual(await states(roots), { shared: 'managed', claude: 'managed' });
    // And an uninstall beside an install.
    await Promise.all([uninstallSkill(roots, ID, 'shared'), installSkills(roots, [{ id: ID, targets: ['claude'] }])]);
    assert.deepEqual(await states(roots), { shared: 'not-installed', claude: 'managed' });
});

test('an installation updates when the bundle changes', async t => {
    const { roots } = await setup(t, { bundle: { 'SKILL.md': skillText(ID, 'one') } });
    const [first] = await installSkills(roots, [{ id: ID, targets: ['claude'] }]);
    assert.equal(first.outcome, 'installed', first.message);
    const installed = (await status(roots)).locations.find(l => l.target === 'claude')!.revision;
    assert.equal(installed, (await status(roots)).localRevision);
    assert.equal((await installSkills(roots, [{ id: ID, targets: ['claude'] }]))[0].outcome, 'unchanged');
    await write(join(roots.bundled, ID), { 'SKILL.md': skillText(ID, 'two') });
    assert.notEqual((await status(roots)).localRevision, installed);
    const [second] = await installSkills(roots, [{ id: ID, targets: ['claude'] }]);
    assert.equal(second.outcome, 'updated');
    assert.match(await read(join(roots.targets.claude, ID, 'SKILL.md')), /two/);
});

test('safe paths', () => {
    for (const ok of ['SKILL.md', 'scripts/a.py', 'a b/c-d_e.txt']) {
        assert.ok(safeRelativePath(ok), ok);
    }
    for (const bad of ['', '/etc/x', '../x', 'a/../x', 'a//b', 'C:/x', 'a\\b', 'x.', 'x ', 'CON', 'aux.txt', 'a:stream', '.git/config', 'a\nb']) {
        assert.ok(!safeRelativePath(bad), JSON.stringify(bad));
    }
});

test('a copy of the user\'s is detected, kept and not duplicated, and is never removed', async t => {
    const { dir, roots } = await setup(t, { bundle: BUNDLE });
    const own = join(roots.targets.claude, ID);
    await write(own, { 'SKILL.md': skillText(ID, 'mine') });
    // Under another directory name, and in a place that only Theia's agents read.
    await write(join(dir, 'config', 'skills', 'my-copy'), { 'SKILL.md': skillText(ID, 'mine too') });
    await write(join(roots.targets.claude, 'my-own-skill'), { 'SKILL.md': skillText('my-own-skill', 'x') });
    assert.deepEqual(await states(roots), { shared: 'not-installed', claude: 'external' });
    assert.equal((await status(roots)).otherCopies.length, 1);
    const results = await installSkills(roots, [{ id: ID, targets: ['claude', 'shared'], overwriteModified: true }]);
    assert.deepEqual(results.map(r => r.outcome), ['kept-existing', 'kept-existing']);
    assert.equal(await exists(join(roots.targets.shared, ID)), false);
    assert.equal((await uninstallSkill(roots, ID, 'claude', true)).outcome, 'kept-existing');
    assert.match(await read(join(own, 'SKILL.md')), /mine/);
});

test('an update never overwrites changes without confirmation', async t => {
    const { roots } = await setup(t, { bundle: BUNDLE });
    await installSkills(roots, [{ id: ID, targets: ['shared'] }]);
    const path = join(roots.targets.shared, ID);
    await write(path, { 'references/runtime.md': 'my notes', 'notes.txt': 'mine', 'references/new.md': 'my new file' });
    assert.deepEqual(await states(roots), { shared: 'modified', claude: 'not-installed' });

    const bundle = join(roots.bundled, ID);
    await write(bundle, { 'SKILL.md': skillText(ID, 'Version two.'), 'references/new.md': 'new' });
    await fs.rm(join(bundle, 'templates'), { recursive: true });

    const [asked] = await installSkills(roots, [{ id: ID, targets: ['shared'] }]);
    assert.equal(asked.outcome, 'needs-confirmation');
    assert.deepEqual(asked.changed, ['references/new.md', 'references/runtime.md']);
    assert.match(await read(join(path, 'SKILL.md')), /Version one/);
    assert.equal(await read(join(path, 'references/runtime.md')), 'my notes');

    const [done] = await installSkills(roots, [{ id: ID, targets: ['shared'], overwriteModified: true }]);
    assert.equal(done.outcome, 'updated', done.message);
    assert.match(await read(join(path, 'SKILL.md')), /Version two/);
    assert.equal(await read(join(path, 'references/runtime.md')), 'runtime');
    assert.equal(await exists(join(path, 'templates')), false, 'a file removed from the bundle goes');
    assert.equal(await read(join(path, 'notes.txt')), 'mine');
});

test('uninstall removes only the files Pebble Workbench wrote', async t => {
    const { roots } = await setup(t, { bundle: BUNDLE });
    await installSkills(roots, [{ id: ID, targets: ['shared', 'claude'] }]);
    await write(join(roots.targets.shared, 'unrelated'), { 'SKILL.md': skillText('unrelated', 'x') });
    const path = join(roots.targets.shared, ID);
    await write(path, { 'notes.txt': 'mine', 'SKILL.md': skillText(ID, 'edited by me') });

    assert.equal((await uninstallSkill(roots, ID, 'shared')).outcome, 'needs-confirmation');
    assert.equal(await exists(join(path, 'templates/example.txt')), true);
    const removed = await uninstallSkill(roots, ID, 'shared', true);
    assert.equal(removed.outcome, 'removed', removed.message);
    assert.deepEqual(await fs.readdir(path), ['notes.txt']);
    assert.equal(await exists(join(roots.targets.shared, 'unrelated', 'SKILL.md')), true);

    assert.equal((await uninstallSkill(roots, ID, 'claude')).outcome, 'removed');
    assert.deepEqual(await fs.readdir(roots.targets.claude), []);
});

test('a broken or forged record removes nothing', async t => {
    const { dir, roots } = await setup(t, { bundle: BUNDLE });
    await installSkills(roots, [{ id: ID, targets: ['shared'] }]);
    const record = join(roots.data, 'installed.json');
    const victim = join(dir, 'victim');
    await write(victim, { 'keep.txt': 'x' });
    const json = JSON.parse(await read(record));
    json.installs[0].path = victim;
    await fs.writeFile(record, JSON.stringify(json));
    assert.equal((await uninstallSkill(roots, ID, 'shared', true)).outcome, 'kept-existing');
    assert.equal(await exists(join(victim, 'keep.txt')), true);

    await fs.writeFile(record, '{ broken');
    assert.match((await status(roots)).error!, /cannot be read/);
    assert.equal((await uninstallSkill(roots, ID, 'shared', true)).outcome, 'failed');
    const [install] = await installSkills(roots, [{ id: ID, targets: ['claude'] }]);
    assert.equal(install.outcome, 'failed');
    assert.equal(await read(record), '{ broken');
});

test('the shipped runtime skill points to the Pebble SDK documentation', async () => {
    const text = await read(join(SHIPPED, ID, 'SKILL.md'));
    assert.match(text, /https:\/\/developer\.repebble\.com\/llms\.txt/);
    assert.match(text.split('\n---')[0], /Pebble API/);
});

const WATCHFACE = 'pebble-watchface';
const pinned = SKILLS.find(s => s.id === WATCHFACE)!.pinned!;

test('the watchface skill is pinned to one commit and listed without any download', async t => {
    const { roots } = await setup(t);
    assert.match(pinned.commit, /^[0-9a-f]{40}$/);
    assert.ok(pinned.files.some(([rel]) => rel === 'SKILL.md'));
    assert.ok(pinned.files.every(([rel, blob, size]) => safeRelativePath(rel) && /^[0-9a-f]{40}$/.test(blob) && size > 0));
    const watchface = (await skillStatus(roots)).find(s => s.id === WATCHFACE)!;
    assert.equal(watchface.available, true);
    assert.equal(watchface.localRevision, pinned.commit.slice(0, 12));
    assert.equal(watchface.downloadUrl, pinnedUrl(pinned));
    assert.ok(watchface.downloadUrl!.startsWith(`https://github.com/coredevices/pebble-watchface-agent-skill/tree/${pinned.commit}/`));
});

test('a watchface download that is not the pinned file installs nothing', async t => {
    const { dir, roots } = await setup(t);
    const urls: string[] = [];
    const fetcher = async (url: string) => { urls.push(url); return new TextEncoder().encode('not the pinned file'); };
    const [result] = await installSkills(roots, [{ id: WATCHFACE, targets: ['claude'] }], fetcher);
    assert.equal(result.outcome, 'failed');
    assert.match(result.message, /is not the pinned file/);
    assert.deepEqual(urls, [`https://raw.githubusercontent.com/${pinned.repo}/${pinned.commit}/${pinned.directory}/SKILL.md`]);
    assert.deepEqual(await fs.readdir(join(dir, 'home')), []);
    assert.equal(await exists(join(dir, 'data')), false);
});

test('a failed watchface download installs nothing, and a copy of the user\'s needs no download', async t => {
    const { dir, home, roots } = await setup(t);
    let calls = 0;
    const offline = async () => { calls++; throw new Error('offline'); };
    const [failed] = await installSkills(roots, [{ id: WATCHFACE, targets: ['shared'] }], offline);
    assert.equal(failed.outcome, 'failed');
    assert.match(failed.message, /offline/);
    assert.deepEqual(await fs.readdir(home), []);
    await write(join(home, '.claude', 'skills', WATCHFACE), { 'SKILL.md': skillText(WATCHFACE, 'Mine.') });
    calls = 0;
    const [kept] = await installSkills(roots, [{ id: WATCHFACE, targets: ['claude'] }], offline);
    assert.equal(kept.outcome, 'kept-existing');
    assert.equal(calls, 0);
    assert.equal(await read(join(home, '.claude', 'skills', WATCHFACE, 'SKILL.md')), skillText(WATCHFACE, 'Mine.'));
    assert.equal(await exists(join(dir, 'data')), false);
});

test('the skill download stops reading once the answer is longer than the pinned file', async () => {
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({ pull: c => { sent++; c.enqueue(new Uint8Array(1024)); } });
    const get = (async () => new Response(endless)) as unknown as typeof fetch;
    await assert.rejects(skillFetcher(get)('https://raw.githubusercontent.com/x', 4000), /larger than the pinned file/);
    assert.ok(sent < 10);
    const small = (async () => new Response('hello')) as unknown as typeof fetch;
    assert.equal(Buffer.from(await skillFetcher(small)('https://raw.githubusercontent.com/x', 5)).toString(), 'hello');
    const missing = (async () => new Response('no', { status: 404 })) as unknown as typeof fetch;
    await assert.rejects(skillFetcher(missing)('https://raw.githubusercontent.com/x', 5), /answered 404/);
});
