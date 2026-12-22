import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { KNOWN_PLATFORMS, TEMPLATE_PLATFORMS, alloySpaceProblem, newProjectArgs, platformSummary, rewriteTargetPlatforms } from './new-project.js';
import { PLATFORMS, readProject } from './pebble.js';

const args = (...a: Parameters<typeof newProjectArgs>) => {
    const r = newProjectArgs(...a);
    assert.ok('args' in r, JSON.stringify(r));
    return r.args;
};
const error = (...a: Parameters<typeof newProjectArgs>) => {
    const r = newProjectArgs(...a);
    assert.ok('error' in r, JSON.stringify(r));
    return r.error;
};

test('the platform list matches pebble.ts', () => {
    assert.deepEqual([...KNOWN_PLATFORMS], [...PLATFORMS]);
});

test('newProjectArgs maps each kind and option to an allowlisted argument array', () => {
    assert.deepEqual(args('c', 'app'), ['new-project', '--c', 'app']);
    assert.deepEqual(args('c', 'app', { worker: true, ai: true, simple: true, javascript: true }), ['new-project', '--c', '--simple', '--javascript', '--worker', '--ai', 'app']);
    assert.deepEqual(args('c', 'app', { simple: false, javascript: true }), ['new-project', '--c', '--javascript', 'app']);
    assert.deepEqual(args('alloy', 'a-1'), ['new-project', '--alloy', 'a-1']);
    assert.deepEqual(args('alloy', 'a', { ai: true, targetPlatforms: ['emery'] }), ['new-project', '--alloy', '--ai', 'a']);
    assert.deepEqual(args('plugin', 'p_x', { ai: true }), ['new-project', '--plugin', '--ai', 'p_x']);
    assert.deepEqual(args('package', 'lib'), ['new-package', 'lib']);
    assert.deepEqual(args('package', 'lib', { javascript: true, targetPlatforms: ['basalt', 'aplite'] }), ['new-package', '--javascript', 'lib']);
});

test('newProjectArgs refuses bad names, unknown kinds and options that do not apply', () => {
    for (const name of ['', '1app', '-x', 'a b', 'a;rm', '../x', 'a'.repeat(64), 42]) {
        assert.match(error('c', name), /Invalid project name/);
    }
    assert.match(error('rocky', 'x'), /Unknown project kind/);
    assert.match(error(undefined, 'x'), /Unknown project kind/);
    assert.match(error('c', 'x', { sdk: '4.3' }), /Unknown option "sdk"/);
    assert.match(error('c', 'x', { javascript: 'yes' }), /true or false/);
    assert.match(error('alloy', 'x', { worker: true }), /does not apply/);
    assert.match(error('plugin', 'x', { javascript: true }), /does not apply/);
    assert.match(error('package', 'x', { ai: true }), /does not apply/);
    assert.match(error('package', 'x', { simple: true }), /does not apply/);
    assert.match(error('plugin', 'x', { targetPlatforms: ['emery'] }), /no target platforms/);
    assert.match(error('c', 'x', { targetPlatforms: [] }), /at least one/);
    assert.match(error('c', 'x', { targetPlatforms: ['emery', 'pebble'] }), /Unknown platform: pebble/);
    assert.match(error('c', 'x', { targetPlatforms: ['emery', 'emery'] }), /twice/);
    assert.match(error('c', 'x', [] as unknown as object), /Invalid options/);
});

const C_TEMPLATE = `{
  "name": "capp",
  "keywords": ["pebble-app"],
  "pebble": {
    "displayName": "capp",
    "targetPlatforms": [
      "aplite",
      "basalt",
      "chalk",
      "diorite",
      "emery",
      "flint",
      "gabbro"
    ],
    "watchapp": {
      "watchface": false
    }
  }
}
`;

test('rewriteTargetPlatforms leaves an unchanged list byte for byte', () => {
    const r = rewriteTargetPlatforms(C_TEMPLATE, [...TEMPLATE_PLATFORMS.c].reverse());
    assert.ok('text' in r);
    assert.equal(r.text, C_TEMPLATE);
});

test('rewriteTargetPlatforms rewrites only the list, in the known order and the file\'s indentation', () => {
    const r = rewriteTargetPlatforms(C_TEMPLATE, ['emery', 'basalt']);
    assert.ok('text' in r, JSON.stringify(r));
    assert.equal(r.text, C_TEMPLATE.replace(/"targetPlatforms": \[[^\]]*\]/, '"targetPlatforms": [\n      "basalt",\n      "emery"\n    ]'));
    const crlf = rewriteTargetPlatforms(C_TEMPLATE.replace(/\n/g, '\r\n'), ['basalt']);
    assert.ok('text' in crlf);
    assert.deepEqual(JSON.parse(crlf.text).pebble.targetPlatforms, ['basalt']);
    assert.ok(!/[^\r]\n/.test(crlf.text), 'CRLF stays CRLF');
});

test('rewriteTargetPlatforms adds the field when the template has none', () => {
    const text = '{\n  "name": "x",\n  "pebble": {\n    "sdkVersion": "3"\n  }\n}\n';
    const r = rewriteTargetPlatforms(text, ['gabbro']);
    assert.ok('text' in r, JSON.stringify(r));
    assert.equal(r.text, '{\n  "name": "x",\n  "pebble": {\n    "targetPlatforms": [\n      "gabbro"\n    ],\n    "sdkVersion": "3"\n  }\n}\n');
    const empty = rewriteTargetPlatforms('{"pebble":{}}', ['emery']);
    assert.ok('text' in empty, JSON.stringify(empty));
    assert.deepEqual(JSON.parse(empty.text), { pebble: { targetPlatforms: ['emery'] } });
});

test('rewriteTargetPlatforms refuses empty or unknown platforms and files it cannot edit safely', () => {
    assert.match((rewriteTargetPlatforms(C_TEMPLATE, []) as { error: string }).error, /at least one/);
    assert.match((rewriteTargetPlatforms(C_TEMPLATE, ['emery', 'pebble']) as { error: string }).error, /Unknown platform/);
    assert.match((rewriteTargetPlatforms('{', ['emery']) as { error: string }).error, /not valid JSON/);
    assert.match((rewriteTargetPlatforms('{"name":"x"}', ['emery']) as { error: string }).error, /no "pebble" section/);
    // A second "targetPlatforms" elsewhere (here in a dependency's config) is not guessed at.
    const two = '{"x":{"targetPlatforms":["aplite"]},"pebble":{"targetPlatforms":["aplite"]}}';
    assert.match((rewriteTargetPlatforms(two, ['emery']) as { error: string }).error, /more than one/);
    // Only the pebble one exists, but outside "pebble": the edit would change more than the field.
    const outside = '{"x":{"targetPlatforms":["aplite"]},"pebble":{"sdkVersion":"3"}}';
    assert.match((rewriteTargetPlatforms(outside, ['emery']) as { error: string }).error, /more than targetPlatforms/);
});

test('platformSummary names few platforms and counts many', () => {
    assert.equal(platformSummary(TEMPLATE_PLATFORMS.c), 'all 7 platforms');
    assert.equal(platformSummary(TEMPLATE_PLATFORMS.package), '6 of 7 platforms');
    assert.equal(platformSummary(['gabbro', 'emery']), 'emery, gabbro');
    assert.equal(platformSummary(['flint']), 'flint');
    assert.equal(platformSummary([]), 'no platforms');
});

test('alloySpaceProblem names only an Alloy project in a path with a space', () => {
    assert.match(alloySpaceProblem({ dir: 'C:\\Users\\me\\my app', projectType: 'moddable' }) ?? '', /space/);
    assert.equal(alloySpaceProblem({ dir: 'C:\\Users\\me\\myapp', projectType: 'moddable' }), undefined);
    assert.equal(alloySpaceProblem({ dir: 'C:\\Users\\me\\my app' }), undefined, 'a C app builds there');
    assert.equal(alloySpaceProblem({ dir: 'C:\\Users\\me\\my app', projectType: 'package' }), undefined);
});

test('readProject reads pebble.projectType', { skip: process.platform !== 'win32' }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pebble-project-type-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const write = (pebble: object) => fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'lib', pebble }));
    write({ projectType: 'package', targetPlatforms: ['basalt'] });
    assert.equal(readProject(dir).project?.projectType, 'package');
    write({ projectType: 7 });
    assert.equal(readProject(dir).project?.projectType, undefined);
});
