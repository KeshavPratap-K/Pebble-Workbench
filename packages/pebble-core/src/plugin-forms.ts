import type { PluginFixtures } from './plugins.js';

/**
 * The panel's controls for the phone app's built-in plugins, as pypkjs 's FixtureStore serves them
 * (pypkjs/plugins/builtin.py, pebble-tool 5.3.0): one form edits one source's readings, in pypkjs's own
 * wire format. Everything here is made-up test data; no account, calendar or phone is read.
 * Sources and fields without a form (forecast hours, complications, saved locations, text and quick
 * launch settings) are edited in the JSON file.
 */
export interface PluginField {
    id: string;
    label: string;
    type: 'text' | 'number' | 'select' | 'check';
    /** The reading's current value, as the control shows it. */
    value: string;
    options?: { value: string; label: string }[];
    min?: number;
    max?: number;
    unit?: string;
    maxLength?: number;
}

export interface PluginForm {
    id: string;
    name: string;
    /** The "<category>/<item>" sources an app subscribes to. */
    sources: string[];
    /** The permission the phone app asks of a subscriber; the emulator grants everything. */
    permission?: string;
    /** The current reading in a few words. */
    now: string;
    fields: PluginField[];
    /** A button that sends no readings at all (an empty list), where an app can meet that. */
    emptyLabel?: string;
    note?: string;
}

type Shape = { shortText?: { text?: string }; longText?: { text?: string }; numericValue?: { value?: number; unit?: string; min?: number; max?: number }; boolean?: { value?: boolean }; timestamp?: { value?: number } };
interface Instance { instanceId?: string; properties?: Record<string, Shape | undefined> }

/** condition_code: name, disc colour and glyph, as pypkjs's WEATHER_CONDITIONS. */
const CONDITIONS: Record<string, [string, string, string | undefined]> = {
    sun: ['Sunny', '#FFAA00', 'sun'], partly_cloudy: ['Partly cloudy', '#FFAA00', 'cloud'], cloudy: ['Cloudy', '#AAAAAA', 'cloud'],
    light_rain: ['Light rain', '#0055FF', 'rain'], heavy_rain: ['Heavy rain', '#0055FF', 'rain'], light_snow: ['Light snow', '#00AAFF', 'snow'],
    heavy_snow: ['Heavy snow', '#00AAFF', 'snow'], rain_and_snow: ['Rain and snow', '#0055FF', 'snow'], unknown: ['Unknown', '#AAAAAA', undefined],
};

const list = (data: PluginFixtures, source: string): Instance[] => Array.isArray(data[source]) ? data[source] as Instance[] : [];
const prop = (i: Instance | undefined, name: string): Shape => i?.properties?.[name] ?? {};
const textOf = (i: Instance | undefined, name: string) => prop(i, name).shortText?.text ?? prop(i, name).longText?.text ?? '';
const numberOf = (i: Instance | undefined, name: string) => { const v = prop(i, name).numericValue?.value; return typeof v === 'number' ? String(Math.round(v)) : ''; };
const onOf = (i: Instance | undefined, name: string) => String(prop(i, name).boolean?.value === true);

const short = (text: string): Shape => ({ shortText: { text } });
const shortLong = (text: string): Shape => ({ shortText: { text }, longText: { text } });
const degrees = (t: number): Shape => ({ ...shortLong(`${t}°C`), numericValue: { value: t, unit: '°C' } });
const flag = (value: boolean, yes: string, no: string): Shape => ({ boolean: { value }, shortText: { text: value ? yes : no } });

const SWITCHES = 'watch/switch_setting', NUMBERS = 'watch/number_setting';

const text = (id: string, label: string, value: string, maxLength = 64): PluginField => ({ id, label, type: 'text', value, maxLength });
const num = (id: string, label: string, value: string, min: number, max: number, unit?: string): PluginField => ({ id, label, type: 'number', value, min, max, unit });
const check = (id: string, label: string, value: string): PluginField => ({ id, label, type: 'check', value });
const choice = (id: string, label: string, value: string, options: string[] | { value: string; label: string }[]): PluginField =>
    ({ id, label, type: 'select', value, options: options.map(o => typeof o === 'string' ? { value: o, label: o } : o) });

/** The forms with the values of `data` (the plugin data file, with what one emulator was sent on top). */
export function pluginForms(data: PluginFixtures, now = Date.now()): PluginForm[] {
    const weather = list(data, 'weather/location')[0], phone = list(data, 'phone/phone_state')[0];
    const events = list(data, 'calendar/event'), event = events[0], track = list(data, 'music/track')[0];
    const notes = list(data, 'notifications/notification'), note = notes[0], units = list(data, 'preferences/units')[0];
    const minutes = (name: string) => { const v = prop(event, name).timestamp?.value; return typeof v === 'number' ? v : undefined; };
    const starts = minutes('starts_at'), ends = minutes('ends_at');
    const settings = [...list(data, SWITCHES), ...list(data, NUMBERS)];
    const settingValue = (i: Instance) => prop(i, 'value').boolean ? (prop(i, 'value').boolean!.value ? 'on' : 'off') : numberOf(i, 'value');
    return [
        {
            id: 'weather', name: 'Weather', sources: ['weather/location', 'weather/hour'], permission: 'Location',
            now: weather ? `${textOf(weather, 'name')} ${textOf(weather, 'temperature')}` : 'no data',
            fields: [
                text('place', 'Place', textOf(weather, 'name')), num('temperature', 'Temperature', numberOf(weather, 'temperature'), -90, 70, '°C'),
                choice('condition', 'Condition', prop(weather, 'condition_code').longText?.text ?? 'unknown', Object.entries(CONDITIONS).map(([value, [label]]) => ({ value, label }))),
                num('high', 'High', numberOf(weather, 'high'), -90, 70, '°C'), num('low', 'Low', numberOf(weather, 'low'), -90, 70, '°C'),
            ],
            emptyLabel: 'No data', note: 'Sets the first location. Other locations and the forecast hours are in the JSON file.',
        },
        {
            id: 'phone', name: 'Phone', sources: ['phone/phone_state'],
            now: phone ? `${textOf(phone, 'battery_level')} ${textOf(phone, 'cell')}` : 'no data',
            fields: [
                num('battery', 'Battery', numberOf(phone, 'battery_level'), 0, 100, '%'), text('cell', 'Cell network', textOf(phone, 'cell'), 16),
                check('wifi', 'Wi-Fi', onOf(phone, 'wifi')), check('mobileData', 'Mobile data', onOf(phone, 'mobile_data')),
            ],
            note: 'The phone’s battery, not the watch’s (that is in the Device tab).',
        },
        {
            id: 'calendar', name: 'Calendar', sources: ['calendar/event'], permission: 'Calendar',
            now: event ? `${textOf(event, 'name')} ${textOf(event, 'starts_at')} (${events.length} event${events.length === 1 ? '' : 's'})` : 'no events',
            fields: [
                text('name', 'Event', textOf(event, 'name')), text('location', 'Location', textOf(event, 'location')),
                num('startsIn', 'Starts in', starts === undefined ? '60' : String(Math.round((starts - now / 1000) / 60)), -1440, 10080, 'min'),
                num('duration', 'Lasts', starts === undefined || ends === undefined ? '60' : String(Math.round((ends - starts) / 60)), 1, 1440, 'min'),
            ],
            emptyLabel: 'No events', note: 'Apply replaces the list with this one event.',
        },
        {
            id: 'music', name: 'Music', sources: ['music/track'], permission: 'ReadMusic',
            now: track ? `${textOf(track, 'title')}, ${textOf(track, 'playing')}` : 'no track',
            fields: [text('title', 'Title', textOf(track, 'title')), text('artist', 'Artist', textOf(track, 'artist')), text('album', 'Album', textOf(track, 'album')), check('playing', 'Playing', onOf(track, 'playing'))],
            emptyLabel: 'No track', note: 'An app’s play, pause and skip actions change this in the emulator; the panel does not read that back.',
        },
        {
            id: 'notifications', name: 'Notifications', sources: ['notifications/notification'], permission: 'Notifications',
            now: note ? `${textOf(note, 'name')}: ${textOf(note, 'body')} (${notes.length})` : 'none',
            fields: [text('sender', 'From', textOf(note, 'name')), text('body', 'Text', textOf(note, 'body'), 256), text('app', 'App', textOf(note, 'app'))],
            emptyLabel: 'None', note: 'The list apps can read, not a notification on the watch. Apply replaces it with this one.',
        },
        {
            id: 'units', name: 'Preferences', sources: ['preferences/units', 'preferences/complications', 'preferences/weather_location'],
            now: `${textOf(units, 'temperature')}, ${textOf(units, 'distance')}, ${textOf(units, 'clock')}`,
            fields: [
                choice('temperature', 'Temperature', textOf(units, 'temperature'), ['°C', '°F']),
                choice('distance', 'Distance', textOf(units, 'distance'), ['km', 'mi']),
                choice('clock', 'Clock', textOf(units, 'clock'), ['24h', '12h']),
            ],
            note: 'Only what apps read from preferences/units; weather values are not converted. Complications and weather locations are in the JSON file.',
        },
        {
            id: 'watch', name: 'Watch Settings', sources: [SWITCHES, NUMBERS, 'watch/text_setting', 'watch/app_setting'], permission: 'ReadWatchSettings',
            now: `${settings.length} switch and number settings`,
            fields: [
                choice('setting', 'Setting', settings[0]?.instanceId ?? '', settings.map(i => ({ value: i.instanceId ?? '', label: `${textOf(i, 'name')} (${settingValue(i)})` }))),
                text('value', 'Value', '', 16),
            ],
            note: 'Value: on or off for a switch, a whole number otherwise. This is what apps read; the emulated watch’s own settings do not change.',
        },
        {
            id: 'watchState', name: 'Watch State', sources: [], now: 'Actions only', fields: [],
            note: 'Nothing to set: when an app calls launch_app or launch_previous_app, the emulator really opens that app.',
        },
    ];
}

/**
 * The readings that a form's values (or, with `null`, its empty button) give: the source to replace and its
 * new instances. `data` is what the target has now and `fallback` the plugin data file, for the properties
 * the form does not edit.
 */
export function pluginReading(formId: string, values: Record<string, string> | null, data: PluginFixtures, fallback: PluginFixtures = data, now = Date.now()): { source: string; instances: unknown[] } {
    const form = pluginForms(data, now).find(f => f.id === formId);
    if (!form) { throw new Error('Unknown plugin.'); }
    if (!form.fields.length) { throw new Error(`${form.name} has no readings to set.`); }
    const source = formId === 'watch' ? SWITCHES : form.sources[0];
    if (values === null) {
        if (!form.emptyLabel) { throw new Error(`${form.name} always has a reading.`); }
        return { source, instances: [] };
    }
    const str = (id: string, required = false) => {
        const field = form.fields.find(f => f.id === id)!, v = String(values[id] ?? '').trim();
        if (required && !v) { throw new Error(`${field.label} is required.`); }
        if (v.length > (field.maxLength ?? 64)) { throw new Error(`${field.label} must be at most ${field.maxLength ?? 64} characters.`); }
        return v;
    };
    const int = (id: string) => {
        const field = form.fields.find(f => f.id === id)!, raw = String(values[id] ?? '').trim(), v = Number(raw);
        if (!raw || !Number.isFinite(v) || v < field.min! || v > field.max!) { throw new Error(`${field.label} must be between ${field.min} and ${field.max}${field.unit ? ` ${field.unit}` : ''}.`); }
        return Math.round(v);
    };
    const pick = (id: string) => {
        const field = form.fields.find(f => f.id === id)!, v = String(values[id] ?? '');
        if (!field.options!.some(o => o.value === v)) { throw new Error(`Choose a ${field.label.toLowerCase()} from the list.`); }
        return v;
    };
    const yes = (id: string) => values[id] === 'true';
    /** The first instance with some properties replaced; the other instances stay. */
    const first = (changes: Record<string, Shape>, keepRest = true) => {
        const current = list(data, source), base = current[0] ?? list(fallback, source)[0] ?? { instanceId: formId, properties: {} };
        return { source, instances: [{ ...base, properties: { ...base.properties, ...changes } }, ...keepRest ? current.slice(1) : []] };
    };
    switch (formId) {
        case 'weather': {
            const changes: Record<string, Shape> = { name: short(str('place', true)), temperature: degrees(int('temperature')) };
            // Left out by the quick form of a place and a temperature: those stay.
            if (values.high) { changes.high = degrees(int('high')); }
            if (values.low) { changes.low = degrees(int('low')); }
            const result = first(changes);
            const properties = result.instances[0].properties as Record<string, unknown>;
            if (values.condition && values.condition !== prop(result.instances[0], 'condition_code').longText?.text) {
                const code = pick('condition'), [name, color, glyph] = CONDITIONS[code];
                const art = (c: string) => ({ placeholder: 'disc', color: c, ...glyph ? { glyph } : {} });
                properties.condition = { ...short(name), icon: art('#000000'), image: art(color) };
                properties.condition_code = { longText: { text: code } };
            }
            return result;
        }
        case 'phone': {
            const level = int('battery');
            return first({
                battery_level: { numericValue: { value: level, unit: '%', min: 0, max: 100 }, ...short(`${level}%`) },
                cell: short(str('cell')), wifi: flag(yes('wifi'), 'Wi-Fi', 'Off'), mobile_data: flag(yes('mobileData'), 'On', 'Off'),
            });
        }
        case 'calendar': {
            const name = str('name', true), location = str('location');
            const start = Math.round(now / 60000) * 60 + int('startsIn') * 60, end = start + int('duration') * 60;
            // pypkjs shows the time of day in the emulator's time zone, which is this PC's.
            const clock = (s: number) => { const d = new Date(s * 1000); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
            return {
                source, instances: [{
                    instanceId: '0', properties: {
                        name: shortLong(name), ...location ? { location: shortLong(location) } : {},
                        starts_at: { ...shortLong(clock(start)), timestamp: { value: start } }, ends_at: { ...short(clock(end)), timestamp: { value: end } },
                        all_day: { boolean: { value: false } }, calendar: short('Test'),
                    },
                }],
            };
        }
        case 'music':
            return first({ title: shortLong(str('title', true)), artist: shortLong(str('artist')), album: shortLong(str('album')), playing: flag(yes('playing'), 'Playing', 'Paused') });
        case 'notifications':
            return first({ name: shortLong(str('sender', true)), body: shortLong(str('body')), app: short(str('app')) }, false);
        case 'units':
            return first({ temperature: short(pick('temperature')), distance: short(pick('distance')), clock: short(pick('clock')) });
        default: {
            const id = pick('setting'), value = str('value', true);
            const at = list(data, SWITCHES).some(i => i.instanceId === id) ? SWITCHES : NUMBERS;
            let shape: Shape;
            if (at === SWITCHES) {
                const on = { on: true, off: false }[value.toLowerCase() as 'on' | 'off'];
                if (on === undefined) { throw new Error('Value must be on or off for this setting.'); }
                shape = { boolean: { value: on } };
            } else {
                const old = prop(list(data, at).find(i => i.instanceId === id), 'value').numericValue ?? {};
                const v = Number(value);
                if (!Number.isInteger(v) || v < (old.min ?? -Infinity) || v > (old.max ?? Infinity)) { throw new Error(`Value must be a whole number from ${old.min} to ${old.max}.`); }
                shape = { numericValue: { ...old, value: v } };
            }
            return { source: at, instances: list(data, at).map(i => i.instanceId === id ? { ...i, properties: { ...i.properties, value: shape } } : i) };
        }
    }
}
