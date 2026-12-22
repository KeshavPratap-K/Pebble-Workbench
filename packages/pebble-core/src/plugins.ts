import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pcTimeZone } from './device.js';
import { RUNTIME, startPebbleUserProcess } from './wsl.js';

/**
 * Phone-plugin data for the emulator, as a pypkjs fixtures file ({source: [instances]}).
 * pypkjs reads it when the emulator starts (PYPKJS_PLUGIN_FIXTURES) and reloads it within about a
 * second of a change (also on /mnt/c). The defaults come from the installed pypkjs.
 */
export type PluginFixtures = Record<string, unknown[]>;

/**
 * %USERPROFILE%\.pebble-workbench\emulator\plugin-fixtures.json (per Windows user, outside projects;
 * PEBBLE_WORKBENCH_DATA_DIR overrides the folder). Not %LOCALAPPDATA%: when a process descends from
 * a packaged (MSIX) app, Windows redirects its AppData writes into that package's LocalCache, which
 * WSL does not see.
 */
export function pluginFixturesPath(): string {
    const base = process.env.PEBBLE_WORKBENCH_DATA_DIR || path.win32.join(os.homedir(), '.pebble-workbench');
    return path.win32.join(base, 'emulator', 'plugin-fixtures.json');
}

/** pypkjs's own default_fixtures() from pebble-tool's Python environment; its example events are relative to now, in this PC's time zone. */
export async function defaultPluginFixtures(): Promise<PluginFixtures> {
    const r = await startPebbleUserProcess('/usr/bin/env',
        [`TZ=${pcTimeZone().tz}`, RUNTIME.pebbleToolPython, '-I', '-c', 'import json;from pypkjs.plugins.builtin import default_fixtures;print(json.dumps(default_fixtures()))'],
        RUNTIME.home, { timeoutMs: 60_000 }).result;
    if (r.exitCode !== 0) { throw new Error(`Could not read pypkjs default plugin data (exit ${r.exitCode}): ${r.stderr.trim()}`); }
    return JSON.parse(r.stdout) as PluginFixtures;
}

export function writePluginFixtures(data: PluginFixtures, file = pluginFixturesPath()): void {
    writeAtomic(file, data);
}

function writeAtomic(file: string, data: PluginFixtures): void {
    fs.mkdirSync(path.win32.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, undefined, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
}

/** Writes the pypkjs defaults to the fixtures file. */
export async function resetPluginFixtures(file = pluginFixturesPath()): Promise<void> {
    writeAtomic(file, await defaultPluginFixtures());
}

/** Creates the fixtures file from the defaults if it does not exist yet; returns its path. */
export async function ensurePluginFixtures(file = pluginFixturesPath()): Promise<string> {
    if (!fs.existsSync(file)) { await resetPluginFixtures(file); }
    return file;
}

interface CalendarEvent { properties?: Record<string, { shortText?: { text?: string }; timestamp?: { value?: number } } | undefined> }

/**
 * pypkjs's example events are relative to the moment the file was written, so a day later all of them are
 * over. Replaces them by new ones for a new emulator, unless they were edited (text, length or number).
 */
export async function renewExampleCalendar(file = pluginFixturesPath()): Promise<void> {
    const signature = (events: CalendarEvent[]) => JSON.stringify(events.map(({ properties: p = {} }) =>
        [p.name?.shortText?.text, p.location?.shortText?.text, p.calendar?.shortText?.text, (p.ends_at?.timestamp?.value ?? 0) - (p.starts_at?.timestamp?.value ?? 0)]));
    try {
        const data = readPluginFixtures(file);
        const events = data['calendar/event'] as CalendarEvent[] | undefined;
        const start = events?.[0]?.properties?.starts_at?.timestamp?.value;
        if (!events || !start || start * 1000 > Date.now()) { return; }
        const fresh = (await defaultPluginFixtures())['calendar/event'] as CalendarEvent[];
        // Read again: another window may have changed the file meanwhile.
        const now = readPluginFixtures(file);
        if (signature((now['calendar/event'] ?? []) as CalendarEvent[]) === signature(fresh)) { writeAtomic(file, { ...now, 'calendar/event': fresh }); }
    } catch {
        // An unreadable file is the user's to fix; pypkjs reports it in the logs.
    }
}

export function readPluginFixtures(file = pluginFixturesPath()): PluginFixtures {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) { throw new Error('The plugin data file must contain a JSON object.'); }
    return data as PluginFixtures;
}

interface WeatherInstance { properties?: Record<string, unknown> }

/**
 * Sets the first weather/location reading's place and temperature (°C), keeping the rest of the
 * pypkjs instance format (as pypkjs's default_fixtures() builds it).
 */
export function setWeatherReading(place: string, temperatureC: number, file = pluginFixturesPath()): void {
    if (!place.trim() || place.length > 64) { throw new Error('Place must be 1 to 64 characters.'); }
    if (!Number.isFinite(temperatureC) || temperatureC < -90 || temperatureC > 70) { throw new Error('Temperature must be between -90 and 70 °C.'); }
    const data = readPluginFixtures(file);
    const first = (data['weather/location'] ?? [])[0] as WeatherInstance | undefined;
    if (!first?.properties) { throw new Error('The plugin data has no weather/location reading; reset plugin data first.'); }
    const t = Math.round(temperatureC);
    const text = `${t}°C`;
    first.properties.name = { shortText: { text: place.trim() } };
    first.properties.temperature = { shortText: { text }, longText: { text }, numericValue: { value: t, unit: '°C' } };
    writeAtomic(file, data);
}

/** Reads the first weather/location place and temperature text, for display. */
export function weatherReading(file = pluginFixturesPath()): { place?: string; temperature?: string } {
    try {
        const p = ((readPluginFixtures(file)['weather/location'] ?? [])[0] as WeatherInstance | undefined)?.properties ?? {};
        const text = (v: unknown) => (v as { shortText?: { text?: string } } | undefined)?.shortText?.text;
        return { place: text(p.name), temperature: text(p.temperature) };
    } catch {
        return {};
    }
}
