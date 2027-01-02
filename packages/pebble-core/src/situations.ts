import { zoneOffset } from './device.js';
import type { Fields } from './live-values.js';
import type { PinForm } from './phone.js';

/**
 * The situations that the Emulator panel offers with one click, and the values of each: the only place that has them.
 * The panel's "More" shows and edits the same values one by one. Only types are imported from files that need Node.
 */
export interface Situation {
    id: string;
    label: string;
    /** The form fields it sets; null gives apps an empty list. Fields it does not name stay. */
    values: Fields | null;
    /** Whether the emulator is in it, where comparing the values is not enough (an event comes closer). */
    matches?: (now: Fields) => boolean;
}

interface FormSituations {
    situations: Situation[];
    /** For fields without a value, after an empty list. */
    defaults: Fields;
}

const starts = (f: Fields) => Number(f.startsIn), ends = (f: Fields) => starts(f) + Number(f.duration);
const units = (temperature: string, distance: string, wind: string, pressure: string, precipitation: string, clock: string): Fields => ({ temperature, distance, wind, pressure, precipitation, clock });
const weather = (condition: string, temperature: string, feels: string, high: string, low: string, rain: string, uv: string): Fields =>
    ({ condition, temperature, feels, high, low, rain, uv });

/** By the id of the plugin form (plugin-forms.ts). */
export const FORM_SITUATIONS: Record<string, FormSituations> = {
    weather: {
        defaults: { place: 'Palo Alto', condition: 'sun', temperature: '24' },
        situations: [
            { id: 'sunny', label: 'Sunny', values: weather('sun', '24', '25', '27', '16', '0', '7') },
            { id: 'rain', label: 'Rain', values: weather('light_rain', '12', '10', '14', '8', '60', '1') },
            { id: 'snow', label: 'Snow', values: weather('light_snow', '-2', '-6', '0', '-7', '70', '1') },
            { id: 'none', label: 'No data', values: null },
        ],
    },
    music: {
        defaults: { title: 'Pebble Song', artist: 'The Watchmakers', album: 'Time After Time', artwork: 'record' },
        situations: [
            { id: 'playing', label: 'Playing', values: { playing: 'true' } },
            { id: 'paused', label: 'Paused', values: { playing: 'false' } },
            { id: 'none', label: 'No track', values: null },
        ],
    },
    units: {
        defaults: {},
        situations: [
            { id: 'metric', label: 'Metric', values: units('°C', 'km', 'km/h', 'hPa', 'mm', '24h') },
            { id: 'imperial', label: 'Imperial', values: units('°F', 'mi', 'mph', 'inHg', 'in', '12h') },
            { id: 'uk', label: 'UK', values: units('°C', 'km', 'mph', 'hPa', 'mm', '24h') },
        ],
    },
    calendar: {
        defaults: { name: 'Standup', location: 'Room 4', startsIn: '10', duration: '30' },
        situations: [
            { id: 'soon', label: 'Soon', values: { startsIn: '10', duration: '30' }, matches: f => starts(f) > 0 && starts(f) <= 60 },
            { id: 'now', label: 'Now', values: { startsIn: '-5', duration: '30' }, matches: f => starts(f) <= 0 && ends(f) > 0 },
            { id: 'tomorrow', label: 'Tomorrow', values: { startsIn: '1440', duration: '30' }, matches: f => starts(f) > 1380 && starts(f) <= 1440 },
            { id: 'none', label: 'No events', values: null },
        ],
    },
    notifications: {
        defaults: { sender: 'Alex', body: 'Lunch at noon?', app: 'Messages' },
        situations: [
            { id: 'one', label: 'One message', values: {}, matches: f => f.count === '1' },
            { id: 'none', label: 'None', values: null },
        ],
    },
    phone: {
        defaults: { cell: '5G' },
        situations: [
            { id: 'wifi', label: 'Wi-Fi', values: { network: 'wifi' } },
            { id: 'mobile', label: 'Mobile', values: { network: 'mobile' } },
            { id: 'offline', label: 'Offline', values: { network: 'offline' } },
        ],
    },
};

/** Edited fields of a form as they are sent: after an empty list, those without a value get the default. */
export const withDefaults = (formId: string, values: Fields): Fields =>
    ({ ...values, ...Object.fromEntries(Object.entries(FORM_SITUATIONS[formId]?.defaults ?? {}).filter(([k]) => !values[k])) });

/** The id of the situation that a form's fields are in; `count` is how many readings its source has. */
export function situationOf(formId: string, now: Fields): string | undefined {
    const all = FORM_SITUATIONS[formId]?.situations ?? [];
    return (now.count === '0' ? all.find(s => s.values === null)
        : all.find(s => s.values && (s.matches ? s.matches(now) : Object.entries(s.values).every(([k, v]) => v === now[k]))))?.id;
}

/** Today's health totals; a total and its part are one command. */
export const HEALTH_SITUATIONS = [
    { id: 'new', label: 'New day', steps: 0, sleep: 0, restful: 0, distance: 0, active: 0, resting: 0, activeTime: 0 },
    { id: 'quiet', label: 'Quiet day', steps: 2400, sleep: 390, restful: 90, distance: 1700, active: 90, resting: 1550, activeTime: 18 },
    { id: 'active', label: 'Active day', steps: 11200, sleep: 450, restful: 150, distance: 8100, active: 520, resting: 1600, activeTime: 75 },
] as const;

export const HEART_RATE_SITUATIONS = [
    { id: 'resting', label: 'Resting', bpm: 60, quality: 'excellent' },
    { id: 'walking', label: 'Walking', bpm: 95, quality: 'excellent' },
    { id: 'running', label: 'Running', bpm: 150, quality: 'excellent' },
    { id: 'poor', label: 'Poor signal', bpm: 80, quality: 'poor' },
] as const;

export const LOCATION_SITUATIONS = [
    { id: 'london', label: 'London', latitude: '51.5074', longitude: '-0.1278' },
    { id: 'new-york', label: 'New York', latitude: '40.7128', longitude: '-74.006' },
    { id: 'tokyo', label: 'Tokyo', latitude: '35.6762', longitude: '139.6503' },
] as const;

/** Time zones beside this PC's. */
export const ZONE_SITUATIONS = [
    { id: 'london', label: 'London', zone: 'Europe/London' },
    { id: 'tokyo', label: 'Tokyo', zone: 'Asia/Tokyo' },
] as const;

/** Times of the day; 23:59 leaves half a minute until the date changes. */
export const MOMENTS: Record<string, string> = { '10:10': '10:10:00', '23:59': '23:59:30' };

/** The date and time in a zone ('' is this PC's) at `at`, as a datetime-local field has it. */
export const localIn = (zone: string, at = Date.now()): string =>
    new Date(at + (zone ? zoneOffset(zone, at) : -new Date(at).getTimezoneOffset()) * 60_000).toISOString().slice(0, 19);
/** One of MOMENTS, today in the zone; any other moment is the time there now. */
export const momentIn = (moment: string, zone: string, at = Date.now()): string => {
    const now = localIn(zone, at);
    return MOMENTS[moment] ? `${now.slice(0, 11)}${MOMENTS[moment]}` : now;
};

export const NOTIFICATION_SITUATIONS = [
    { id: 'short', label: 'Short', title: 'Alex', body: 'Lunch at noon?', sender: 'Messages', actions: [] as string[] },
    { id: 'long', label: 'Long text', title: 'Team update', body: 'The release went out this morning and everything looks good so far. Please check the open points in your list before the meeting at three, add what is missing, and tell Sam if you cannot join. Thank you all for the work of the last weeks.', sender: 'Mail', actions: [] as string[] },
    { id: 'actions', label: 'With actions', title: 'Alex', body: 'Are you coming tonight?', sender: 'Messages', actions: ['Yes', 'No', 'Maybe'] },
];

/** `pinOf` completes the id. */
export const PIN_SITUATIONS: { id: string; label: string; pin: PinForm }[] = [
    { id: 'generic', label: 'Generic', pin: { id: 'workbench-generic', title: 'Parcel arrives', body: 'Between 2 and 4', layout: 'genericPin', startsIn: 10, duration: 0, notify: true, reminders: [5] } },
    { id: 'meeting', label: 'Meeting', pin: { id: 'workbench-meeting', title: 'Standup', body: 'Room 4', layout: 'calendarPin', startsIn: 15, duration: 30, notify: false, reminders: [10] } },
    { id: 'match', label: 'Match', pin: { id: 'workbench-match', title: 'City v United', body: 'Kick-off', layout: 'sportsPin', startsIn: 60, duration: 105, notify: false, reminders: [15] } },
    { id: 'weather', label: 'Weather', pin: { id: 'workbench-weather', title: 'Rain', body: '12° and wet', layout: 'weatherPin', startsIn: 30, duration: 0, notify: false, reminders: [] } },
];

/** The pin of a situation: the same button replaces its pin while that is inserted, else the id is new, because pypkjs ignores an id that was ever deleted on the emulator. */
export function pinOf({ pin }: { pin: PinForm }, inserted: readonly string[] = [], now = Date.now()): PinForm {
    return { ...pin, id: inserted.find(id => id.startsWith(`${pin.id}-`)) ?? `${pin.id}-${now.toString(36)}` };
}
