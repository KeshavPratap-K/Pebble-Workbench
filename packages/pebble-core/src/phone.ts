import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * The Phone tab's controls: what the simulated phone sends to the watch. Everything is test data made up
 * in the panel; nothing is read from a real phone or account.
 */

/** A notification as libpebble2's Notifications.send_notification sends it (pebble-tool 5.4.0, libpebble2 0.0.38). */
export interface TestNotification { title: string; body: string; sender: string; actions: string[] }
export const NOTIFICATION_TEXT_MAX = 512;
/** Actions besides Dismiss, each shown in the notification's menu on the watch. */
export const NOTIFICATION_ACTIONS_MAX = 3;

export function checkNotification(n: TestNotification): TestNotification {
    const text = (v: unknown, name: string, max: number) => {
        if (typeof v !== 'string' || v.length > max || v.includes('\0')) { throw new Error(`${name} must be text of at most ${max} characters.`); }
        return v;
    };
    const title = text(n?.title, 'Title', 64), body = text(n?.body, 'Text', NOTIFICATION_TEXT_MAX), sender = text(n?.sender, 'Sender', 64);
    if (!title.trim() && !body.trim()) { throw new Error('A notification needs a title or a text.'); }
    if (!Array.isArray(n.actions) || n.actions.length > NOTIFICATION_ACTIONS_MAX) { throw new Error(`At most ${NOTIFICATION_ACTIONS_MAX} actions.`); }
    const actions = n.actions.map(a => text(a, 'An action', 32).trim());
    if (actions.some(a => !a)) { throw new Error('An action needs a name.'); }
    return { title, body, sender, actions };
}

/**
 * Connects to the running emulator's pypkjs (argv[1]: its port; pebble-tool's --emulator transport uses the
 * same websocket) and sends one notification (argv[2]: base64 JSON, so any text passes wsl.exe; the script
 * itself has no double quotes, which wsl.ts refuses). Exits only
 * after the watch acknowledged the BlobDB insert.
 */
export const SEND_NOTIFICATION = [
    'import sys, json, base64',
    'from libpebble2.communication import PebbleConnection',
    'from libpebble2.communication.transports.websocket import WebsocketTransport',
    'from libpebble2.services.notifications import Notifications',
    'from libpebble2.protocol.timeline import TimelineAction, TimelineAttribute',
    'n = json.loads(base64.b64decode(sys.argv[2]).decode(\'utf-8\'))',
    'pebble = PebbleConnection(WebsocketTransport(\'ws://localhost:%d/\' % int(sys.argv[1])))',
    'pebble.connect()',
    'pebble.run_async()',
    'actions = [TimelineAction(action_id=i + 1, type=TimelineAction.Type.Generic, attributes=[TimelineAttribute(attribute_id=0x01, content=a.encode(\'utf-8\'))]) for i, a in enumerate(n[\'actions\'])]',
    'Notifications(pebble).send_notification(n[\'title\'], n[\'body\'], n[\'sender\'], actions=actions or None)',
    'print(\'sent\')',
].join('\n');

/** Pin layouts that pypkjs 3.1.0 knows (its timeline/layouts.json), with the icon each gets here. */
export const PIN_LAYOUTS = { genericPin: 'NOTIFICATION_FLAG', calendarPin: 'TIMELINE_CALENDAR', sportsPin: 'TIMELINE_SPORTS', weatherPin: 'TIMELINE_SUN' } as const;
export type PinLayout = keyof typeof PIN_LAYOUTS;
/** pypkjs keeps the first three reminders (timeline/model.py), as the timeline guide says. */
export const PIN_REMINDERS_MAX = 3;
/** A pin's start relative to now, in minutes: a week either way. */
export const PIN_OFFSET_MAX = 7 * 24 * 60;

/** launch_get_args() is a uint32. */
export const LAUNCH_CODE_MAX = 0xffffffff;

/** The pin form: a pin `startsIn` minutes from now, a notification when it arrives, reminders `minutes before` it. */
export interface PinForm {
    id: string;
    title: string;
    body: string;
    layout: PinLayout;
    startsIn: number;
    duration: number;
    notify: boolean;
    reminders: number[];
    /** Adds an Open action that starts the app with this number, which launch_get_args() gives it. */
    launchCode?: number;
}

/** An id as the timeline pin guide allows it (at most 64 characters); pebble-tool derives the pin's UUID from it. */
export function checkPinId(id: unknown): string {
    if (typeof id !== 'string' || !id.trim() || id.length > 64 || /[\0"]/.test(id)) { throw new Error('A pin id is 1 to 64 characters, without double quotes.'); }
    return id;
}

/** The pin JSON of the timeline pin guide; the times in UTC. */
export function pinFromForm(f: PinForm, now = Date.now()): Record<string, unknown> {
    const id = checkPinId(f?.id);
    if (typeof f.title !== 'string' || !f.title.trim() || f.title.length > 64) { throw new Error('A pin needs a title of at most 64 characters.'); }
    if (typeof f.body !== 'string' || f.body.length > 512) { throw new Error('A pin text is at most 512 characters.'); }
    if (!Object.hasOwn(PIN_LAYOUTS, f.layout)) { throw new Error(`Unknown pin layout ${f.layout}.`); }
    if (!Number.isInteger(f.startsIn) || Math.abs(f.startsIn) > PIN_OFFSET_MAX) { throw new Error(`Starts in must be a whole number of minutes, at most ${PIN_OFFSET_MAX} either way.`); }
    if (!Number.isInteger(f.duration) || f.duration < 0 || f.duration > 24 * 60) { throw new Error('Duration must be 0 to 1440 minutes.'); }
    if (typeof f.notify !== 'boolean') { throw new Error('Notify must be on or off.'); }
    if (!Array.isArray(f.reminders) || f.reminders.length > PIN_REMINDERS_MAX
        || !f.reminders.every(m => Number.isInteger(m) && m >= 0 && m <= PIN_OFFSET_MAX)) {
        throw new Error(`Up to ${PIN_REMINDERS_MAX} reminders, each 0 to ${PIN_OFFSET_MAX} minutes before the pin.`);
    }
    if (f.launchCode !== undefined && !(Number.isInteger(f.launchCode) && f.launchCode >= 0 && f.launchCode <= LAUNCH_CODE_MAX)) { throw new Error(`The launch argument must be a whole number from 0 to ${LAUNCH_CODE_MAX}.`); }
    const start = Math.round(now / 60_000) * 60_000 + f.startsIn * 60_000;
    const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const icon = `system://images/${PIN_LAYOUTS[f.layout]}`;
    const title = f.title.trim(), body = f.body.trim();
    const layout: Record<string, unknown> = { type: f.layout, title, tinyIcon: icon, ...body ? { body } : {} };
    // The weather layout requires a place (the timeline pin guide).
    if (f.layout === 'weatherPin') { layout.locationName = 'Test'; }
    return {
        id, time: iso(start), ...f.duration ? { duration: f.duration } : {}, layout,
        ...f.launchCode !== undefined ? { actions: [{ type: 'openWatchApp', title: 'Open app', launchCode: f.launchCode }] } : {},
        ...f.notify ? { createNotification: { layout: { type: 'genericNotification', title: 'New pin', tinyIcon: 'system://images/NOTIFICATION_FLAG', body: title } } } : {},
        ...f.reminders.length ? {
            reminders: f.reminders.map(m => ({
                time: iso(start - m * 60_000),
                layout: { type: 'genericReminder', title: m ? `${title} in ${m} min` : title, tinyIcon: 'system://images/NOTIFICATION_REMINDER' },
            })),
        } : {},
    };
}

/** A pin from a JSON file: an object with an id, a time and a layout (what pebble insert-pin and pypkjs need). */
export function pinFromJson(json: string): Record<string, unknown> {
    let pin: unknown;
    try { pin = JSON.parse(json); } catch (e) { throw new Error(`The pin is not valid JSON: ${(e as Error).message}`); }
    if (!pin || typeof pin !== 'object' || Array.isArray(pin)) { throw new Error('A pin is a JSON object.'); }
    const p = pin as Record<string, unknown>;
    checkPinId(p.id);
    if (typeof p.time !== 'string' || Number.isNaN(Date.parse(p.time))) { throw new Error('The pin needs a "time" (ISO 8601, for example 2027-01-01T09:00:00Z).'); }
    const layout = p.layout as Record<string, unknown> | undefined;
    if (!layout || typeof layout !== 'object' || typeof layout.type !== 'string' || typeof layout.title !== 'string') { throw new Error('The pin needs a "layout" with a "type" and a "title".'); }
    if (Array.isArray(p.reminders) && p.reminders.length > PIN_REMINDERS_MAX) { throw new Error(`A pin has at most ${PIN_REMINDERS_MAX} reminders.`); }
    return p;
}

/** AppMessage value types of `pebble send-app-message`. */
export const APP_MESSAGE_TYPES = ['int', 'uint', 'string', 'bytes'] as const;
export type AppMessageType = typeof APP_MESSAGE_TYPES[number];
export interface AppMessageEntry { key: string; type: AppMessageType; value: string }
export const APP_MESSAGE_ENTRIES_MAX = 8;

/**
 * The arguments of `pebble send-app-message` for `entries`. A key is a name from the app's message keys
 * or a number. Strings cannot hold double quotes: wsl.exe's quoting of them is not verified (wsl.ts).
 */
export function appMessageArgs(entries: AppMessageEntry[], keys: Record<string, number> = {}, appUuid: string): string[] {
    if (!Array.isArray(entries) || entries.length === 0 || entries.length > APP_MESSAGE_ENTRIES_MAX) { throw new Error(`Send 1 to ${APP_MESSAGE_ENTRIES_MAX} values.`); }
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(appUuid)) { throw new Error('The running app has no valid UUID.'); }
    const groups: Record<AppMessageType, string[]> = { int: [], uint: [], string: [], bytes: [] };
    const used = new Set<number>();
    for (const { key, type, value } of entries) {
        const name = typeof key === 'string' ? key.trim() : '';
        const number = /^\d{1,10}$/.test(name) ? Number(name) : Object.hasOwn(keys, name) ? keys[name] : undefined;
        if (number === undefined || !Number.isInteger(number) || number > 0xFFFFFFFF) {
            throw new Error(name ? `${name} is not one of the app's message keys${Object.keys(keys).length ? '' : ' (build the app to read them)'} or a key number.` : 'Every value needs a key.');
        }
        if (used.has(number)) { throw new Error(`Key ${name} is used twice.`); }
        used.add(number);
        if (typeof value !== 'string') { throw new Error(`The value of ${name} must be text.`); }
        const whole = value.trim();
        switch (type) {
            case 'int':
                if (!/^-?\d{1,10}$/.test(whole) || Number(whole) < -0x80000000 || Number(whole) > 0x7FFFFFFF) { throw new Error(`${name}: int is a whole number from -2147483648 to 2147483647.`); }
                groups.int.push(`${number}=${Number(whole)}`);
                break;
            case 'uint':
                if (!/^\d{1,10}$/.test(whole) || Number(whole) > 0xFFFFFFFF) { throw new Error(`${name}: uint is a whole number from 0 to 4294967295.`); }
                groups.uint.push(`${number}=${Number(whole)}`);
                break;
            case 'string':
                if (/[\0"]/.test(value) || value.length > 256) { throw new Error(`${name}: a string here is at most 256 characters, without double quotes.`); }
                groups.string.push(`${number}=${value}`);
                break;
            case 'bytes': {
                const hex = whole.replace(/\s+/g, '');
                if (!/^([0-9a-fA-F]{2}){1,256}$/.test(hex)) { throw new Error(`${name}: bytes are 1 to 256 bytes in hex, for example DEADBEEF.`); }
                groups.bytes.push(`${number}=${hex}`);
                break;
            }
            default:
                throw new Error(`Unknown value type ${String(type)}.`);
        }
    }
    return ['send-app-message', ...APP_MESSAGE_TYPES.flatMap(t => groups[t].length ? [`--${t}`, ...groups[t]] : []), '--app-uuid', appUuid];
}

/** The message keys of a built app (`build/js/message_keys.json` beside its .pbw, as the SDK's waf writes it); empty if there is none. */
export function readMessageKeys(pbw: string | undefined): Record<string, number> {
    if (!pbw) { return {}; }
    try {
        const data = JSON.parse(fs.readFileSync(path.join(path.dirname(pbw), 'js', 'message_keys.json'), 'utf8')) as Record<string, unknown>;
        return Object.fromEntries(Object.entries(data).filter((e): e is [string, number] => Number.isInteger(e[1])));
    } catch {
        return {};
    }
}
