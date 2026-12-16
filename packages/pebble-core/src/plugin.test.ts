import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { pluginForms, pluginReading } from './plugin-forms.js';
import { addPlugin, forgetPlugin, inspectPluginPbw, loadedPlugins, pluginPackagePath, verifiedPlugin } from './plugin-library.js';
import type { PluginFixtures } from './plugins.js';

// Without an emulator: the built-in plugin forms and the checks on third-party bundles.

/** A small ZIP, deflated like the SDK's. */
function zip(files: Record<string, string>): Buffer {
    const local: Buffer[] = [], central: Buffer[] = [];
    let offset = 0;
    for (const [name, text] of Object.entries(files)) {
        const data = Buffer.from(text), packed = zlib.deflateRawSync(data), head = Buffer.alloc(30), entry = Buffer.alloc(46);
        head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(8, 8); head.writeUInt16LE(name.length, 26);
        entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(8, 10); entry.writeUInt32LE(zlib.crc32(data), 16);
        entry.writeUInt32LE(packed.length, 20); entry.writeUInt32LE(data.length, 24); entry.writeUInt16LE(name.length, 28); entry.writeUInt32LE(offset, 42);
        local.push(head, Buffer.from(name), packed); central.push(entry, Buffer.from(name));
        offset += 30 + name.length + packed.length;
    }
    const directory = Buffer.concat(central), end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10);
    end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
    return Buffer.concat([...local, directory, end]);
}

const UUID = '11111111-2222-4333-8444-555555555555';
const appinfo = (changes: object = {}) => JSON.stringify({
    uuid: UUID, longName: 'Test‮\nPlugin', versionLabel: '1.0', companyName: 'Nobody', manifestVersion: 2,
    usesPermissions: [{ name: 'Internet', parameters: { domains: ['example.com'] }, reason: 'why' }],
    plugin: { script: 'src/plugin/index.js', description: 'Counts.', sources: [{ category: 'demo', items: ['counter'] }], actions: [{ name: 'increment' }] },
    ...changes,
});
const bundle = (changes?: object, more: Record<string, string> = {}) => zip({ 'appinfo.json': appinfo(changes), 'src/plugin/index.js': 'x', ...more });

test('a third-party bundle is described and anything else refused', () => {
    const info = inspectPluginPbw(bundle());
    assert.equal(info.uuid, UUID);
    assert.equal(info.name, 'Test Plugin', 'one line without direction overrides');
    assert.deepEqual([info.sources, info.actions, info.permissions], [['demo/counter'], ['increment'], ['Internet (example.com): why']]);
    assert.throws(() => inspectPluginPbw(Buffer.from('not a zip')), /not an intact/);
    assert.throws(() => inspectPluginPbw(bundle({ plugin: undefined })), /no plugin block/);
    assert.throws(() => inspectPluginPbw(bundle({ manifestVersion: 1 })), /manifestVersion 2/);
    assert.throws(() => inspectPluginPbw(bundle({}, { 'emery/manifest.json': '{}' })), /also holds a watch app/);
    assert.throws(() => inspectPluginPbw(bundle({ plugin: { script: 'other.js' } })), /missing from the bundle/);
    assert.throws(() => inspectPluginPbw(bundle({ uuid: '../../x' })), /no valid uuid/);
    assert.throws(() => inspectPluginPbw(bundle({ uuid: '00000000-0000-0000-0001-000000000002' })), /built-in/);
    assert.throws(() => inspectPluginPbw(Buffer.alloc(9 * 1024 * 1024)), /larger than/);
    assert.throws(() => inspectPluginPbw(zip({ 'appinfo.json': appinfo(), 'src/plugin/index.js': 'x'.repeat(9 * 1024 * 1024) })), /not an intact/, 'an entry that unpacks too large');
});

test('loaded plugins are kept as reviewed, and a changed copy is not installed', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pebble plugin test '));
    const before = process.env.PEBBLE_WORKBENCH_DATA_DIR;
    process.env.PEBBLE_WORKBENCH_DATA_DIR = path.join(dir, 'data');
    t.after(() => { process.env.PEBBLE_WORKBENCH_DATA_DIR = before; fs.rmSync(dir, { recursive: true, force: true }); });
    const file = path.join(dir, 'x.pbw');
    fs.writeFileSync(file, bundle());
    const reviewed = inspectPluginPbw(fs.readFileSync(file)).sha256;
    assert.deepEqual(loadedPlugins(), []);
    fs.writeFileSync(file, bundle({ versionLabel: '2.0' }));
    assert.throws(() => addPlugin(file, reviewed), /changed after it was shown/);
    fs.writeFileSync(file, bundle());
    addPlugin(file, reviewed);
    addPlugin(file, reviewed);
    assert.deepEqual(loadedPlugins().map(p => [p.uuid, p.path, p.previousSha256]), [[UUID, file, undefined]]);
    fs.writeFileSync(file, bundle({ versionLabel: '2.0' }));
    addPlugin(file, inspectPluginPbw(fs.readFileSync(file)).sha256);
    assert.deepEqual(loadedPlugins().map(p => [p.version, p.previousSha256]), [['2.0', [reviewed]]], 'remembers the version it replaced');
    fs.writeFileSync(file, bundle());
    addPlugin(file, reviewed);
    assert.equal(loadedPlugins()[0].previousSha256!.includes(reviewed), false);
    fs.rmSync(file);
    assert.equal(verifiedPlugin(UUID).file, pluginPackagePath(UUID), 'the copy does not depend on the original');
    fs.appendFileSync(pluginPackagePath(UUID), 'x');
    assert.throws(() => verifiedPlugin(UUID), /was changed/);
    forgetPlugin(UUID);
    assert.deepEqual([loadedPlugins(), fs.existsSync(pluginPackagePath(UUID))], [[], false]);
    assert.throws(() => pluginPackagePath('..\\..\\x'), /Not a plugin id/);
});

const data: PluginFixtures = {
    'weather/location': [
        { instanceId: 'a', properties: { name: { shortText: { text: 'Palo Alto' } }, temperature: { numericValue: { value: 18 } }, condition_code: { longText: { text: 'sun' } }, uv_index: { numericValue: { value: 5 } } } },
        { instanceId: 'b', properties: { name: { shortText: { text: 'London' } } } },
    ],
    'notifications/notification': [{ instanceId: 'n1', properties: {} }, { instanceId: 'n2', properties: {} }],
    'watch/switch_setting': [{ instanceId: 'clock24h', properties: { name: { shortText: { text: '24h clock' } }, value: { boolean: { value: false } } } }],
    'watch/number_setting': [{ instanceId: 'lightTimeoutMs', properties: { name: { shortText: { text: 'Backlight' } }, value: { numericValue: { value: 3000, min: 1, max: 10000, unit: 'ms' } } } }],
};
type Read = { instanceId: string; properties: Record<string, { shortText?: { text: string }; numericValue?: { value: number }; boolean?: { value: boolean }; timestamp?: { value: number }; longText?: { text: string } }> };
const read = (form: string, values: Record<string, string> | null, now?: number) => {
    const r = pluginReading(form, values, data, data, now);
    return { source: r.source, instances: r.instances as Read[] };
};

test('built-in forms give pypkjs readings and refuse bad values', () => {
    assert.deepEqual(pluginForms(data).map(f => f.id), ['weather', 'phone', 'calendar', 'music', 'notifications', 'units', 'watch', 'watchState']);
    const weather = read('weather', { place: 'Oslo', temperature: '-7', condition: 'light_snow', high: '', low: '' });
    assert.equal(weather.source, 'weather/location');
    assert.deepEqual([weather.instances.length, weather.instances[0].instanceId, weather.instances[0].properties.name.shortText!.text], [2, 'a', 'Oslo']);
    assert.deepEqual([weather.instances[0].properties.temperature.numericValue!.value, weather.instances[0].properties.condition_code.longText!.text, weather.instances[0].properties.uv_index.numericValue!.value], [-7, 'light_snow', 5]);
    const now = Date.UTC(2026, 0, 1, 12);
    const event = read('calendar', { name: 'Demo', location: '', startsIn: '30', duration: '45' }, now).instances[0].properties;
    assert.deepEqual([event.starts_at.timestamp!.value, event.ends_at.timestamp!.value, 'location' in event], [now / 1000 + 1800, now / 1000 + 4500, false]);
    assert.equal(read('notifications', { sender: 'A', body: 'B', app: 'C' }).instances.length, 1);
    assert.deepEqual(read('calendar', null).instances, []);
    const number = read('watch', { setting: 'lightTimeoutMs', value: '500' });
    assert.deepEqual([number.source, number.instances[0].properties.value.numericValue!.value], ['watch/number_setting', 500]);
    assert.equal(read('watch', { setting: 'clock24h', value: 'On' }).instances[0].properties.value.boolean!.value, true);
    assert.throws(() => read('weather', { place: '', temperature: '1' }), /Place is required/);
    assert.throws(() => read('weather', { place: 'x', temperature: '71' }), /between -90 and 70/);
    assert.throws(() => read('weather', { place: 'x', temperature: '1', condition: 'hail' }), /from the list/);
    assert.throws(() => read('phone', { battery: '101', cell: '5G' }), /between 0 and 100/);
    assert.throws(() => read('watch', { setting: 'lightTimeoutMs', value: '0' }), /from 1 to 10000/);
    assert.throws(() => read('watch', { setting: 'clock24h', value: 'maybe' }), /on or off/);
    assert.throws(() => read('phone', null), /always has a reading/);
    assert.throws(() => read('watchState', {}), /no readings/);
    assert.throws(() => read('nope', {}), /Unknown plugin/);
});
