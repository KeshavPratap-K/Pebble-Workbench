import { ARTWORK, artworkOf } from './artwork.js';
import type { PluginFixtures } from './plugins.js';

/**
 * The panel's controls for the phone app's built-in plugins, as pypkjs 's FixtureStore serves them
 * (pypkjs/plugins/builtin.py, pebble-tool 5.3.0): one form edits one source's readings, in pypkjs's own
 * wire format. Everything here is made-up test data; no account, calendar or phone is read.
 * Sources and fields without a form (complications, saved locations, text and quick launch settings) are
 * edited in the JSON file.
 */
export interface PluginField {
    id: string;
    label: string;
    type: 'text' | 'number' | 'select' | 'check';
    /** The reading's current value, as the control shows it. */
    value: string;
    /** `now` is what the thing that the option names is set to (a watch setting). */
    options?: { value: string; label: string; now?: string }[];
    min?: number;
    max?: number;
    unit?: string;
    maxLength?: number;
    /** What to know about the value, for the control's tooltip. */
    hint?: string;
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
    /** How many readings its first source has. */
    count?: number;
    fields: PluginField[];
    /** A button that sends no readings at all (an empty list), where an app can meet that. */
    emptyLabel?: string;
    note?: string;
}

type Shape = { shortText?: { text?: string }; longText?: { text?: string }; numericValue?: { value?: number; unit?: string; min?: number; max?: number }; boolean?: { value?: boolean }; timestamp?: { value?: number }; image?: { placeholder?: string; pixels?: string; palette?: string } };
interface Instance { instanceId?: string; properties?: Record<string, Shape | undefined> }

/** condition_code: name, disc colour and glyph, as pypkjs's WEATHER_CONDITIONS. */
const CONDITIONS: Record<string, [string, string, string | undefined]> = {
    sun: ['Sunny', '#FFAA00', 'sun'], partly_cloudy: ['Partly cloudy', '#FFAA00', 'cloud'], cloudy: ['Cloudy', '#AAAAAA', 'cloud'],
    light_rain: ['Light rain', '#0055FF', 'rain'], heavy_rain: ['Heavy rain', '#0055FF', 'rain'], light_snow: ['Light snow', '#00AAFF', 'snow'],
    heavy_snow: ['Heavy snow', '#00AAFF', 'snow'], rain_and_snow: ['Rain and snow', '#0055FF', 'snow'], unknown: ['Unknown', '#AAAAAA', undefined],
};

/** A weather condition as pypkjs writes it: the name, and the glyph it draws. */
function conditionShapes(code: string): Record<string, unknown> {
    const [name, color, glyph] = CONDITIONS[code];
    const art = (c: string) => ({ placeholder: 'disc', color: c, ...glyph ? { glyph } : {} });
    return { condition: { ...short(name), icon: art('#000000'), image: art(color) }, condition_code: { longText: { text: code } } };
}

const list = (data: PluginFixtures, source: string): Instance[] => Array.isArray(data[source]) ? data[source] as Instance[] : [];
const prop = (i: Instance | undefined, name: string): Shape => i?.properties?.[name] ?? {};
const textOf = (i: Instance | undefined, name: string) => prop(i, name).shortText?.text ?? prop(i, name).longText?.text ?? '';
const numberOf = (i: Instance | undefined, name: string) => { const v = prop(i, name).numericValue?.value; return typeof v === 'number' ? String(Math.round(v)) : ''; };
const onOf = (i: Instance | undefined, name: string) => String(prop(i, name).boolean?.value === true);

const short = (text: string): Shape => ({ shortText: { text } });
const shortLong = (text: string): Shape => ({ shortText: { text }, longText: { text } });
const degrees = (t: number): Shape => ({ ...shortLong(`${t}°C`), numericValue: { value: t, unit: '°C' } });
const flag = (value: boolean, yes: string, no: string): Shape => ({ boolean: { value }, shortText: { text: value ? yes : no } });

const percent = (value: number): Shape => ({ ...short(`${value}%`), numericValue: { value, unit: '%', min: 0, max: 100 } });

/** What the phone app reports as the cell network (its PhoneNetworkMonitor.kt). */
const CELL_NETWORKS = ['None', '2G', '3G', '4G', '5G'];

const SWITCHES = 'watch/switch_setting', NUMBERS = 'watch/number_setting';

const text = (id: string, label: string, value: string, maxLength = 64): PluginField => ({ id, label, type: 'text', value, maxLength });
const num = (id: string, label: string, value: string, min: number, max: number, unit?: string): PluginField => ({ id, label, type: 'number', value, min, max, unit });
const check = (id: string, label: string, value: string): PluginField => ({ id, label, type: 'check', value });
const choice = (id: string, label: string, value: string, options: string[] | NonNullable<PluginField['options']>): PluginField =>
    ({ id, label, type: 'select', value, options: options.map(o => typeof o === 'string' ? { value: o, label: o } : o) });

/** The forms with the values of `data` (the plugin data file, with what one emulator was sent on top). */
export function pluginForms(data: PluginFixtures, now = Date.now()): PluginForm[] {
    const art = prop(list(data, 'music/track')[0], 'artwork').image;
    const weather = list(data, 'weather/location')[0], phone = list(data, 'phone/phone_state')[0];
    const events = list(data, 'calendar/event'), event = events[0], track = list(data, 'music/track')[0];
    const notes = list(data, 'notifications/notification'), note = notes[0], units = list(data, 'preferences/units')[0];
    const minutes = (name: string) => { const v = prop(event, name).timestamp?.value; return typeof v === 'number' ? v : undefined; };
    const cell = textOf(phone, 'cell'), wifi = onOf(phone, 'wifi') === 'true', mobile = onOf(phone, 'mobile_data') === 'true';
    const starts = minutes('starts_at'), ends = minutes('ends_at');
    const settings = [...list(data, SWITCHES), ...list(data, NUMBERS)];
    const settingValue = (i: Instance) => prop(i, 'value').boolean ? (prop(i, 'value').boolean!.value ? 'on' : 'off') : numberOf(i, 'value');
    return [
        {
            id: 'weather', name: 'Weather', sources: ['weather/location'], permission: 'Location',
            now: weather ? `${textOf(weather, 'name')} ${[textOf(weather, 'temperature'), textOf(weather, 'condition').toLowerCase()].filter(Boolean).join(', ')}` : 'no data', count: list(data, 'weather/location').length,
            fields: [
                text('place', 'Place', textOf(weather, 'name')), num('temperature', 'Temperature', numberOf(weather, 'temperature'), -90, 70, '°C'),
                choice('condition', 'Condition', prop(weather, 'condition_code').longText?.text ?? 'unknown', Object.entries(CONDITIONS).map(([value, [label]]) => ({ value, label }))),
                num('high', 'High', numberOf(weather, 'high'), -90, 70, '°C'), num('low', 'Low', numberOf(weather, 'low'), -90, 70, '°C'),
                num('feels', 'Feels like', numberOf(weather, 'feels_like'), -90, 70, '°C'), num('uv', 'UV index', numberOf(weather, 'uv_index'), 0, 11), num('rain', 'Rain', numberOf(weather, 'precipitation'), 0, 100, '%'),
            ],
            emptyLabel: 'No data', note: 'Sets the first location. Other locations are in the JSON file.',
        },
        {
            id: 'phone', name: 'Phone', sources: ['phone/phone_state'],
            now: phone ? [textOf(phone, 'battery_level'), wifi && 'Wi-Fi', mobile && 'mobile data', !wifi && !mobile && 'offline'].filter(Boolean).join(', ') : 'no data',
            fields: [
                num('battery', 'Battery', numberOf(phone, 'battery_level'), 0, 100, '%'),
                // Something else in the JSON file is shown, and kept until another one is chosen.
                choice('cell', 'Cell network', cell, [...CELL_NETWORKS, ...CELL_NETWORKS.includes(cell) ? [] : [cell]].map(c => ({ value: c, label: c || 'Not set' }))),
                choice('network', 'Network', wifi && mobile ? 'both' : wifi ? 'wifi' : mobile ? 'mobile' : 'offline',
                    [{ value: 'wifi', label: 'Wi-Fi' }, { value: 'mobile', label: 'Mobile' }, { value: 'offline', label: 'Offline' }, ...wifi && mobile ? [{ value: 'both', label: 'Wi-Fi and mobile' }] : []]),
            ],
            note: 'The phone’s battery, not the watch’s (that is in the Device tab).',
        },
        {
            id: 'calendar', name: 'Calendar', sources: ['calendar/event'], permission: 'Calendar',
            now: event ? `${textOf(event, 'name')} ${textOf(event, 'starts_at')} (${events.length} event${events.length === 1 ? '' : 's'})` : 'no events', count: events.length,
            fields: [
                text('name', 'Event', textOf(event, 'name')), text('location', 'Location', textOf(event, 'location')),
                { ...num('startsIn', 'Starts in', starts === undefined ? '60' : String(Math.round((starts - now / 1000) / 60)), -1440, 10080, 'min'),
                    hint: 'A real phone leaves out events that are over. It checks about once a minute, so an app can still have an event that has just ended.' },
                num('duration', 'Lasts', starts === undefined || ends === undefined ? '60' : String(Math.round((ends - starts) / 60)), 1, 1440, 'min'),
            ],
            emptyLabel: 'No events', note: 'Set replaces the list with this one event.',
        },
        {
            id: 'music', name: 'Music', sources: ['music/track'], permission: 'ReadMusic',
            now: track ? `${textOf(track, 'title')}, ${textOf(track, 'playing').toLowerCase()}` : 'no track', count: list(data, 'music/track').length,
            fields: [text('title', 'Title', textOf(track, 'title')), text('artist', 'Artist', textOf(track, 'artist')), text('album', 'Album', textOf(track, 'album')), check('playing', 'Playing', onOf(track, 'playing')),
                choice('artwork', 'Artwork', !art ? 'none' : artworkOf(art) ?? 'custom', [{ value: 'none', label: 'None' }, ...ARTWORK.map(a => ({ value: a.id, label: a.label })),
                    // A plain colour is what pypkjs's own track has, and what versions before the patterns set.
                    ...art && !artworkOf(art) ? [{ value: 'custom', label: art.placeholder ? 'Plain colour' : 'From the JSON file' }] : []])],
            emptyLabel: 'No track', note: 'An app’s play, pause and skip actions change this in the emulator; the panel does not read that back.',
        },
        {
            id: 'notifications', name: 'Notifications', sources: ['notifications/notification'], permission: 'Notifications',
            now: note ? `${textOf(note, 'name')}: ${textOf(note, 'body')} (${notes.length})` : 'none', count: notes.length,
            fields: [text('sender', 'From', textOf(note, 'name')), text('body', 'Text', textOf(note, 'body'), 256), text('app', 'App', textOf(note, 'app'))],
            emptyLabel: 'None', note: 'The list apps can read, not a notification on the watch. Set replaces it with this one.',
        },
        {
            id: 'units', name: 'Preferences', sources: ['preferences/units', 'preferences/complications', 'preferences/weather_location'],
            now: `${textOf(units, 'temperature')}, ${textOf(units, 'distance')}, ${textOf(units, 'clock')}`,
            fields: [
                choice('temperature', 'Temperature', textOf(units, 'temperature'), ['°C', '°F']),
                choice('distance', 'Distance', textOf(units, 'distance'), ['km', 'mi']),
                choice('wind', 'Wind speed', textOf(units, 'wind_speed'), ['km/h', 'mph', 'm/s', 'knots']),
                choice('pressure', 'Pressure', textOf(units, 'pressure'), ['hPa', 'inHg']),
                choice('precipitation', 'Rain', textOf(units, 'precipitation'), ['mm', 'in']),
                choice('clock', 'Clock', textOf(units, 'clock'), ['24h', '12h']),
                text('locale', 'Language', textOf(units, 'locale'), 35),
            ],
            note: 'Only what apps read from preferences/units; weather values are not converted. Complications and weather locations are in the JSON file.',
        },
        {
            id: 'watch', name: 'Watch Settings', sources: [SWITCHES, NUMBERS, 'watch/text_setting', 'watch/app_setting'], permission: 'ReadWatchSettings',
            now: `${settings.length} switch and number settings`,
            fields: [
                choice('setting', 'Setting', settings[0]?.instanceId ?? '', settings.map(i => ({ value: i.instanceId ?? '', label: textOf(i, 'name'), now: settingValue(i) }))),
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
 * The readings that a form's values (or, with `null`, its empty button) give: the sources to replace and their
 * new instances. `data` is what the target has now and `fallback` the plugin data file, for the properties
 * the form does not edit.
 */
export function pluginReading(formId: string, values: Record<string, string> | null, data: PluginFixtures, fallback: PluginFixtures = data, now = Date.now()): { source: string; instances: unknown[] }[] {
    const form = pluginForms(data, now).find(f => f.id === formId);
    if (!form) { throw new Error('Unknown plugin.'); }
    if (!form.fields.length) { throw new Error(`${form.name} has no readings to set.`); }
    const source = formId === 'watch' ? SWITCHES : form.sources[0];
    if (values === null) {
        if (!form.emptyLabel) { throw new Error(`${form.name} always has a reading.`); }
        return [{ source, instances: [] }];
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
        return [{ source, instances: [{ ...base, properties: { ...base.properties, ...changes } }, ...keepRest ? current.slice(1) : []] }];
    };
    switch (formId) {
        case 'weather': {
            const changes: Record<string, Shape> = { name: short(str('place', true)), temperature: degrees(int('temperature')) };
            // Left out by the quick form of a place and a temperature: those stay.
            if (values.high) { changes.high = degrees(int('high')); }
            if (values.low) { changes.low = degrees(int('low')); }
            if (values.feels) { changes.feels_like = degrees(int('feels')); }
            if (values.uv) { const uv = int('uv'); changes.uv_index = { ...short(String(uv)), numericValue: { value: uv, min: 0, max: 11 } }; }
            if (values.rain) { changes.precipitation = percent(int('rain')); }
            const result = first(changes), here = result[0].instances[0].properties as Record<string, unknown>;
            if (values.condition && values.condition !== (here.condition_code as Shape | undefined)?.longText?.text) { Object.assign(here, conditionShapes(pick('condition'))); }
            return result;
        }
        case 'phone': {
            // The phone app reports one connection at a time, in these words.
            const cell = pick('cell'), network = pick('network');
            return first({
                battery_level: percent(int('battery')),
                ...CELL_NETWORKS.includes(cell) ? { cell: short(cell) } : {},
                ...network === 'both' ? {} : { wifi: flag(network === 'wifi', 'Wi-Fi', 'Off'), mobile_data: flag(network === 'mobile', 'Mobile', 'Off') },
            });
        }
        case 'calendar': {
            const name = str('name', true), location = str('location');
            const start = Math.round(now / 60000) * 60 + int('startsIn') * 60, end = start + int('duration') * 60;
            // pypkjs shows the time of day in the emulator's time zone, which is this PC's.
            const clock = (s: number) => { const d = new Date(s * 1000); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
            return [{
                source, instances: [{
                    instanceId: '0', properties: {
                        name: shortLong(name), ...location ? { location: shortLong(location) } : {},
                        starts_at: { ...shortLong(clock(start)), timestamp: { value: start } }, ends_at: { ...short(clock(end)), timestamp: { value: end } },
                        all_day: { boolean: { value: false } }, calendar: short('Test'),
                    },
                }],
            }];
        }
        case 'music': {
            const result = first({ title: shortLong(str('title', true)), artist: shortLong(str('artist')), album: shortLong(str('album')), playing: flag(yes('playing'), 'Playing', 'Paused') });
            const properties = result[0].instances[0].properties as Record<string, unknown>;
            if (values.artwork && values.artwork !== form.fields.find(f => f.id === 'artwork')!.value) {
                const image = ARTWORK.find(a => a.id === pick('artwork'))?.image;
                if (image) { properties.artwork = { image }; } else { delete properties.artwork; }
            }
            return result;
        }
        case 'notifications':
            return first({ name: shortLong(str('sender', true)), body: shortLong(str('body')), app: short(str('app')) }, false);
        case 'units': {
            const changes: Record<string, Shape> = { temperature: short(pick('temperature')), distance: short(pick('distance')), clock: short(pick('clock')) };
            if (values.wind) { changes.wind_speed = short(pick('wind')); }
            if (values.pressure) { changes.pressure = short(pick('pressure')); }
            if (values.precipitation) { changes.precipitation = short(pick('precipitation')); }
            if (values.locale) {
                try { changes.locale = short(Intl.getCanonicalLocales(str('locale'))[0]); } catch { throw new Error('Language must be a language tag such as en-US or de-DE.'); }
            }
            return first(changes);
        }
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
            return [{ source: at, instances: list(data, at).map(i => i.instanceId === id ? { ...i, properties: { ...i.properties, value: shape } } : i) }];
        }
    }
}
