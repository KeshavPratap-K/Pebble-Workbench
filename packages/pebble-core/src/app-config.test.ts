import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { configPageResponse, configPageUrl, readInstalledApp } from './app-config.js';

test('app settings: page URL, return value and app facts', () => {
    const returnTo = 'return_to=pebblejs%3A%2F%2Fclose%23';
    assert.equal(configPageUrl('https://a.test/c.html'), `https://a.test/c.html?${returnTo}`);
    // The query comes before the fragment, which holds the whole page for Clay.
    assert.equal(configPageUrl('http://a.test/?x=1#%3Chtml%3E?'), `http://a.test/?x=1&${returnTo}#%3Chtml%3E?`);
    for (const url of ['file:///C:/x', 'javascript:alert(1)', 'pebblejs://close#', '']) { assert.throws(() => configPageUrl(url), /only http and https/); }

    // Returned as the page wrote it, still percent-encoded; '' is a cancel.
    assert.equal(configPageResponse('pebblejs://close#%7B%22a%22%3A1%7D'), '%7B%22a%22%3A1%7D');
    assert.equal(configPageResponse('pebblejs://close?x#y'), 'x#y');
    assert.equal(configPageResponse('pebblejs://close#'), '');
    assert.equal(configPageResponse('pebblejs://close'), '');
    for (const url of ['pebblejs://closed#x', 'pebblejs://other', 'https://a.test/pebblejs://close#x']) { assert.equal(configPageResponse(url), undefined); }

    const uuid = '9F511E61-8f9d-47bb-8af8-11a26fa767e9';
    assert.deepEqual(readInstalledApp({ uuid, displayName: 'Face', watchapp: { watchface: true }, capabilities: ['configurable'] }, 'face'),
        { uuid: uuid.toLowerCase(), name: 'Face', watchface: true, configurable: true });
    assert.deepEqual(readInstalledApp({ uuid, capabilities: ['location'] }, 'fallback'), { uuid: uuid.toLowerCase(), name: 'fallback', watchface: false, configurable: false });
    assert.equal(readInstalledApp({ uuid: '../evil' }, 'x'), undefined);
});
