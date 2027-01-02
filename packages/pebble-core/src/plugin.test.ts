import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { ARTWORK } from './artwork.js';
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
    'weather/hour': [{ instanceId: '0', properties: { temperature: { numericValue: { value: 18 } }, condition_code: { longText: { text: 'cloudy' } } } }],
    'music/track': [{ instanceId: 'track', properties: { title: { shortText: { text: 'Song' } }, artwork: { image: { placeholder: 'fill', color: '#FF5500' } } } }],
    'preferences/units': [{ instanceId: 'units', properties: { locale: { shortText: { text: 'en-US' } }, wind_speed: { shortText: { text: 'km/h' } } } }],
    'notifications/notification': [{ instanceId: 'n1', properties: {} }, { instanceId: 'n2', properties: {} }],
    'watch/switch_setting': [{ instanceId: 'clock24h', properties: { name: { shortText: { text: '24h clock' } }, value: { boolean: { value: false } } } }],
    'watch/number_setting': [{ instanceId: 'lightTimeoutMs', properties: { name: { shortText: { text: 'Backlight' } }, value: { numericValue: { value: 3000, min: 1, max: 10000, unit: 'ms' } } } }],
};
type Read = { instanceId: string; properties: Record<string, { shortText?: { text: string }; numericValue?: { value: number }; boolean?: { value: boolean }; timestamp?: { value: number }; longText?: { text: string } }> };
const read = (form: string, values: Record<string, string> | null, now?: number) => {
    const all = pluginReading(form, values, data, data, now) as { source: string; instances: Read[] }[];
    return { ...all[0], all };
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
    assert.throws(() => read('phone', { battery: '101', cell: '5G', network: 'wifi' }), /between 0 and 100/);
    assert.throws(() => read('watch', { setting: 'lightTimeoutMs', value: '0' }), /from 1 to 10000/);
    assert.throws(() => read('watch', { setting: 'clock24h', value: 'maybe' }), /on or off/);
    assert.throws(() => read('phone', null), /always has a reading/);
    assert.throws(() => read('watchState', {}), /no readings/);
    assert.throws(() => read('nope', {}), /Unknown plugin/);
});

test('fuller weather, units and music forms', () => {
    const base = { place: 'Oslo', temperature: '1', condition: 'light_snow' };
    const w = read('weather', { ...base, feels: '-4', uv: '2', rain: '80' });
    const p = w.instances[0].properties;
    assert.deepEqual([p.feels_like.numericValue!.value, p.uv_index.numericValue, p.precipitation.shortText!.text], [-4, { value: 2, min: 0, max: 11 }, '80%']);
    assert.deepEqual(w.all.map(r => r.source), ['weather/location'], 'hours in the JSON file are left alone');
    assert.deepEqual(read('weather', null).all.map(r => r.source), ['weather/location']);
    assert.throws(() => read('weather', { ...base, uv: '12' }), /between 0 and 11/);

    const units = { temperature: '°C', distance: 'km', clock: '24h', wind: 'knots', pressure: 'inHg', precipitation: 'in', locale: 'de-de' };
    const u = read('units', units).instances[0].properties;
    assert.deepEqual([u.wind_speed, u.pressure, u.precipitation, u.locale].map(s => s.shortText!.text), ['knots', 'inHg', 'in', 'de-DE']);
    assert.throws(() => read('units', { ...units, locale: 'no language' }), /language tag/);
    assert.throws(() => read('units', { ...units, wind: 'bft' }), /from the list/);

    const phone = (now: [cell: string | undefined, wifi: boolean, mobile: boolean], values: Record<string, string>) => {
        const text = (t: string) => ({ shortText: { text: t } }), [cell, wifi, mobile] = now;
        const d = { 'phone/phone_state': [{ instanceId: 'phone', properties: { ...cell === undefined ? {} : { cell: text(cell) }, wifi: { boolean: { value: wifi } }, mobile_data: { boolean: { value: mobile }, ...text('On') } } }] };
        const fields = Object.fromEntries(pluginForms(d).find(f => f.id === 'phone')!.fields.map(f => [f.id, f.value]));
        const p = (pluginReading('phone', { ...fields, battery: '50', ...values }, d)[0].instances as Read[])[0].properties;
        return [fields.cell, fields.network, p.cell?.shortText!.text, p.wifi.boolean!.value, p.mobile_data.boolean!.value, p.mobile_data.shortText!.text];
    };
    assert.deepEqual(phone(['5G', true, false], { network: 'mobile', cell: '3G' }), ['5G', 'wifi', '3G', false, true, 'Mobile']);
    assert.deepEqual(phone(['5G', false, true], { network: 'offline', cell: 'None' }), ['5G', 'mobile', 'None', false, false, 'Off']);
    assert.deepEqual(phone(['LTE', true, true], {}), ['LTE', 'both', 'LTE', true, true, 'On'], 'other values in the JSON file are kept');
    assert.deepEqual(phone(['LTE', true, true], { network: 'wifi', cell: '4G' }), ['LTE', 'both', '4G', true, false, 'Off']);
    assert.deepEqual(phone([undefined, false, false], {}), ['', 'offline', undefined, false, false, 'Off']);
    assert.throws(() => phone(['5G', true, false], { network: 'both' }), /from the list/);
    assert.throws(() => phone(['5G', true, false], { cell: 'LTE' }), /from the list/);

    const art = (artwork?: string) => read('music', { title: 'T', artist: '', album: '', playing: 'true', ...artwork ? { artwork } : {} }).instances[0].properties.artwork;
    for (const a of ARTWORK) {
        assert.deepEqual(art(a.id), { image: a.image });
        const pixels = Buffer.from(a.image.pixels, 'base64'), palette = Buffer.from(a.image.palette, 'base64');
        assert.deepEqual([pixels.length, a.image.width, a.image.height], [64 * 32, 64, 64]);
        assert.ok(palette.length > 2 && palette.every(c => c >= 0xc0), 'opaque, and not a one-colour glyph');
        assert.deepEqual([...new Set([...pixels].flatMap(b => [b >> 4, b & 15]))].sort(), [...palette.keys()], `${a.id} uses every colour of its palette`);
        const shown = pluginForms({ 'music/track': [{ instanceId: 't', properties: { artwork: { image: a.image } } }] }).find(f => f.id === 'music')!.fields.find(f => f.id === 'artwork')!;
        assert.deepEqual([shown.value, shown.options!.map(o => o.label)], [a.id, ['None', 'Stripes', 'Checkerboard', 'Record', 'Sunset', 'Triangles']]);
    }
    // #FF5500 on the wire: GColor8 11 11 01 00.
    assert.equal(Buffer.from(ARTWORK[0].image.palette, 'base64')[0], 0b11110100);
    assert.equal(art('none'), undefined);
    assert.deepEqual(art(), { image: { placeholder: 'fill', color: '#FF5500' } }, 'a plain colour from before is kept');
    assert.deepEqual(pluginForms(data).find(f => f.id === 'music')!.fields.find(f => f.id === 'artwork')!.options!.at(-1), { value: 'custom', label: 'Plain colour' });
    assert.throws(() => art('#123456'), /from the list/);
    const own = { 'music/track': [{ instanceId: 't', properties: { artwork: { image: { pixels: '', palette: '', width: 1, height: 1 } } } }] };
    assert.equal(pluginForms(own).find(f => f.id === 'music')!.fields.find(f => f.id === 'artwork')!.value, 'custom', 'a picture from the JSON file is kept');
});
