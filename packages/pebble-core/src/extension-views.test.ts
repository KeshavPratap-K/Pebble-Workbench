import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EXTENSION_CATEGORIES, LOCAL_VIEWS, REGISTRY_VIEWS, categoryView, extensionUpdatesText, extensionViewName, extensionViewQuery } from './extension-views.js';
import { ExtensionSourcesConfig, moveSource } from './extension-source-rules.js';

test('every view of the filter menu has a name for the active filter', () => {
    const views = [...REGISTRY_VIEWS.map(v => v[0]), ...LOCAL_VIEWS.map(v => v[0]), ...EXTENSION_CATEGORIES.map(c => categoryView(c[0]))];
    assert.equal(new Set(views).size, 19);
    for (const view of views) { assert.ok(extensionViewName(view), view); }
    assert.equal(extensionViewName('@category:themes'), 'Themes');
    assert.equal(extensionViewName(''), undefined);
    assert.equal(extensionViewName('@category:unknown'), undefined);
});

test('the searched text stays in a registry view and goes in a view of this computer', () => {
    assert.equal(extensionViewQuery('@popular', ' clock '), '@popular clock');
    assert.equal(extensionViewQuery('@category:themes', 'dark'), '@category:themes dark');
    assert.equal(extensionViewQuery('@installed', 'clock'), '@installed');
    assert.equal(extensionViewQuery('', 'clock'), 'clock');
    assert.equal(extensionViewQuery('', ''), '');
});

test('the line about updates', () => {
    assert.equal(extensionUpdatesText(1, false), '1 update');
    assert.equal(extensionUpdatesText(3, false), '3 updates');
    assert.equal(extensionUpdatesText(3, true), 'Updating, 3 left…');
});

test('a source moves by one place and stays inside the list', () => {
    const config: ExtensionSourcesConfig = { version: 1, defaultSourceId: 'a', sources: ['a', 'b', 'c'].map(id => ({ id, name: id, protocol: 'open-vsx', url: `https://${id}.example.com`, enabled: true })) };
    const ids = (c: ExtensionSourcesConfig) => c.sources.map(s => s.id).join('');
    assert.equal(ids(moveSource(config, 'b', -1)), 'bac');
    assert.equal(ids(moveSource(config, 'b', 1)), 'acb');
    assert.equal(ids(moveSource(config, 'a', -1)), 'abc');
    assert.equal(ids(moveSource(config, 'c', 1)), 'abc');
    assert.equal(ids(moveSource(config, 'x', 1)), 'abc');
    assert.equal(ids(config), 'abc');
});
