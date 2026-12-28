import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { newSourceId, normalizeSourceUrl } from './extension-source-rules.js';
import { homeProblem, runtimeRoot } from './runtime-config.js';
import { parseDistributionTable, parseLxssRegistry, samePath } from './runtime-discovery.js';
import { trimEndOf } from './trim-end.js';

test('long texts of one repeated character do not take long', () => {
    const n = 200_000, tabs = '\t'.repeat(n), slashes = '/'.repeat(n), started = Date.now();
    assert.equal(trimEndOf(`${slashes}a${slashes}`, '/'), `${slashes}a`);
    assert.equal(trimEndOf(slashes, '/'), '');
    assert.equal(normalizeSourceUrl(`https://x.com${slashes}a`), `https://x.com${slashes}a`);
    assert.equal(newSourceId(`${'-'.repeat(n)}a${'-'.repeat(n)}`, []), 'a');
    assert.ok(homeProblem(`${slashes}a`));
    assert.equal(runtimeRoot({ PEBBLE_WORKBENCH_RUNTIME_ROOT: `C:/a${slashes}b${slashes}` }), 'C:\\a\\b');
    assert.ok(samePath(`C:/a${slashes}`, 'c:\\A'));
    assert.deepEqual(parseDistributionTable(`* a${tabs}b${tabs}Running${tabs}2${tabs}`), [{ name: `a${tabs}b`, stateText: 'Running', version: 2, isDefault: true }]);
    assert.deepEqual(parseDistributionTable(`a${tabs}b`), []);
    const { entries } = parseLxssRegistry(`HKCU\\Lxss\\{1}\n\tDistributionName\tREG_SZ${tabs}a${tabs}b${tabs}\n\tx\tREG_SZ${tabs}a\rb`);
    assert.deepEqual(entries, [{ guid: '{1}', values: { DistributionName: `a${tabs}b` } }]);
    assert.ok(Date.now() - started < 2000);
});

test('a row or value that only looks like one is ignored', () => {
    assert.deepEqual(parseDistributionTable('   Running 2\n*  Running 2\na\rb Running 2\n'), [{ name: '*', stateText: 'Running', version: 2, isDefault: false }]);
});
