import type { EmulatorCommand, Platform } from './pebble.js';
import type { DataLoggingSession, DictationReply, MicPermissionState } from './voice.js';

export type TimeFormat = '12h' | '24h';
export type ControlKind = EmulatorCommand['kind'] | 'settings';

/**
 * What this workflow last sent successfully to the running emulator. The watch has no readback for these
 * values, and the watch's own menus can change them; nothing here is a reading.
 */
export interface BatteryState { percent: number; charging: boolean }

/** The accelerometer, in milli-g (1000 = the pull of gravity), as the watch's AccelData has it. */
export interface AccelValue { x: number; y: number; z: number }
/** The range of each axis that Workbench sends: 1 g either way, which covers every orientation of a watch at rest. */
export const ACCEL_LIMIT = 1000;
/** What pebble-tool's motion presets leave the watch with: their last sample (`emu-accel`, pebble-tool 5.3.0). */
export const ACCEL_PRESET_VALUES: Record<typeof import('./pebble.js').ACCEL_PRESETS[number], AccelValue> = {
    'tilt-left': { x: -1000, y: 0, z: 0 }, 'tilt-right': { x: 1000, y: 0, z: 0 }, 'tilt-forward': { x: 0, y: 1000, z: 0 }, 'tilt-back': { x: 0, y: -1000, z: 0 },
    'gravity+x': { x: 1000, y: 0, z: 0 }, 'gravity-x': { x: -1000, y: 0, z: 0 }, 'gravity+y': { x: 0, y: 1000, z: 0 }, 'gravity-y': { x: 0, y: -1000, z: 0 },
    'gravity+z': { x: 0, y: 0, z: 1000 }, 'gravity-z': { x: 0, y: 0, z: -1000 }, none: { x: 0, y: 0, z: 0 },
};

/** Signal qualities of `pebble emu-heart-rate`. The watch's filtered heart rate takes only acceptable or better. */
export const HEART_RATE_QUALITIES = ['off-wrist', 'worst', 'poor', 'acceptable', 'good', 'excellent'] as const;
export type HeartRateQuality = typeof HEART_RATE_QUALITIES[number];
/** Beats per minute that the SDK 4.44 emery firmware takes; it ignores anything outside, 0 included. */
export const HEART_RATE_RANGE = { min: 40, max: 200 } as const;
/** Of the SDK 4.44 emulators, only emery's takes a heart rate (as pebble-tool says; basalt, diorite, flint and gabbro ignore it). */
export const HEART_RATE_PLATFORMS: readonly Platform[] = ['emery'];
export interface HeartRateReading { bpm: number; quality: HeartRateQuality }

/**
 * The SDK 4.44 emulators whose apps get injected health values: the 4.44 firmware. pebble-tool reports success on
 * the others too, but the 4.3 firmware drops the values and aplite has no health service.
 */
export const HEALTH_PLATFORMS: readonly Platform[] = ['emery', 'flint', 'gabbro'];
export const STEPS_MAX = 100_000;
export const SLEEP_MAX_MINUTES = 24 * 60;
/** Sleep of the current day, in minutes; restful (deep) sleep is part of the total. */
export interface SleepValue { minutes: number; restfulMinutes: number }
/** Today's distance (`pebble emu-distance`), up to 1000 km. */
export const DISTANCE_MAX_METERS = 1_000_000;
/** Today's active and resting calories (`pebble emu-calories`), in kcal each. */
export const CALORIES_MAX = 100_000;
export interface CaloriesValue { active: number; resting: number }
/** The calibration states of `pebble emu-compass`. */
export const COMPASS_CALIBRATIONS = ['calibrated', 'calibrating', 'uncalibrated'] as const;
export type CompassCalibration = typeof COMPASS_CALIBRATIONS[number];
/** Text sizes of `pebble emu-set-content-size`. Emery and gabbro have no Small, but Extra large, which pebble-tool 5.5.1 takes only for emery. */
export const CONTENT_SIZES = ['small', 'medium', 'large', 'x-large'] as const;
export type ContentSize = typeof CONTENT_SIZES[number];
/** What a new watch has (PreferredContentSizeDefault in the firmware; seen on the emulators). */
export const defaultContentSize = (platform: Platform): ContentSize => platform === 'emery' || platform === 'gabbro' ? 'large' : 'medium';
export const contentSizeUnavailable = (size: ContentSize, platform: Platform): string | undefined =>
    size === 'small' && platform === 'emery' ? 'The Pebble Time 2 has no Small text size.'
        : size === 'small' && platform === 'gabbro' ? 'The Pebble Round 2 has no Small text size.'
            : size !== 'x-large' || platform === 'emery' ? undefined
                : platform === 'gabbro' ? 'The Pebble Round 2 has the Extra large text size, but the emulator’s tool does not set it there yet.'
                    : 'Only the Pebble Time 2 and the Pebble Round 2 have the Extra large text size.';

export interface DeviceState {
    phoneConnected: boolean;
    timeFormat: TimeFormat;
    /** The battery state the emulator last took from here; absent until then (the watch does not report it). */
    battery?: BatteryState;
    /** The accelerometer values the emulator last took from here; absent until then (a new emulator lies flat, 0, 0, -1000). */
    accel?: AccelValue;
    /** The heart rate reading the emulator last took from here; absent until then. */
    heartRate?: HeartRateReading;
    /** The step count and sleep the emulator last took from here; absent until then. */
    steps?: number;
    sleep?: SleepValue;
    /** Today's distance in meters, calories, and active minutes the emulator last took from here; absent until then. */
    distance?: number;
    calories?: CaloriesValue;
    activeMinutes?: number;
    /** Whether the timeline Quick View was last shown or hidden from here, and the text size last set; absent until then. */
    quickView?: boolean;
    contentSize?: ContentSize;
    /** The message keys of the app last installed (name to number, from its build), and the ids of the pins inserted from here. */
    messageKeys?: Record<string, number>;
    pins?: string[];
    /** The reply every dictation session gets while `pebble transcribe` runs; what plays into the microphone (a summary) while `pebble emu-mic` runs. */
    dictationReply?: DictationReply;
    micPlaying?: string;
    /** The running app's microphone permission as last set from here; the data logging sessions last listed. */
    micPermission?: MicPermissionState;
    dataLogs?: DataLoggingSession[];
    /** Why a control does nothing on this emulator right now (see controlUnavailable). */
    unavailable: Partial<Record<ControlKind, string>>;
}

/** Platforms whose SDK 4.44 emulator runs the old 4.3 firmware ("PBL_SDK_FROZEN"). */
export const FROZEN_PLATFORMS: readonly Platform[] = ['aplite', 'basalt', 'chalk', 'diorite'];
/** Where a simulated heading reaches the app (observed with SDK 4.44); the 4.44 firmware delivers none. */
export const COMPASS_PLATFORMS: readonly Platform[] = ['aplite', 'basalt', 'chalk'];

/** What the simulated phone sends to the watch; like the other controls, the frozen emulators take it only while the phone is connected. */
const PHONE_KINDS: readonly ControlKind[] = ['notification', 'insertPin', 'deletePin', 'appMessage', 'dataLogging', 'dataLogDownload'];
const CONTROLS: readonly ControlKind[] = ['button', 'battery', 'datetime', 'timeFormat', 'bluetooth', 'compass', 'tap', 'accel', 'heartRate', 'steps', 'sleep', 'distance', 'calories', 'activeTime', 'quickView', 'contentSize', 'location', 'screenshot', 'settings', 'dictation', 'mic', 'micPermission', ...PHONE_KINDS];
/** The emulators whose firmware has the Microphone API (SDK 4.44); the older firmware's SDK makes it say "unavailable", and the Pebble has no microphone. */
export const MIC_PLATFORMS: readonly Platform[] = ['emery', 'flint', 'gabbro'];

export function controlUnavailable(kind: ControlKind, platform: Platform, phoneConnected: boolean, charging = false): string | undefined {
    if (kind === 'heartRate' && !HEART_RATE_PLATFORMS.includes(platform)) {
        return `The SDK 4.44 emulator for ${platform} takes no heart rate. Only ${HEART_RATE_PLATFORMS.join(', ')} does.`;
    }
    if (HEALTH_KINDS.includes(kind) && !HEALTH_PLATFORMS.includes(platform)) {
        return `The SDK 4.44 emulator for ${platform} takes no health data. Only ${HEALTH_PLATFORMS.join(', ')} do.`;
    }
    // pebble-tool reports success, but the firmware drops the reading.
    if (kind === 'heartRate' && charging) { return 'The watch ignores heart rate readings while it is charging. Turn Charging off in the Device tab first.'; }
    // The round watch has no timeline Quick View (the unobstructed area guide; nothing shows on the chalk emulator).
    if (kind === 'quickView' && platform === 'chalk') { return 'The Pebble Time Round has no timeline Quick View.'; }
    if ((kind === 'dictation' || kind === 'mic' || kind === 'micPermission') && platform === 'aplite') { return 'The Pebble has no microphone.'; }
    if ((kind === 'mic' || kind === 'micPermission') && !MIC_PLATFORMS.includes(platform)) {
        return `The SDK 4.44 emulator for ${platform} runs the older firmware, which has no microphone for apps. ${MIC_PLATFORMS.join(', ')} have one.`;
    }
    // Observed on flint: no data for a session, also after a minute and after the app finished it; basalt sends it.
    if (kind === 'dataLogDownload' && !FROZEN_PLATFORMS.includes(platform)) {
        return `The SDK 4.44 emulator for ${platform} sends no data for a session. The older firmware emulators (${FROZEN_PLATFORMS.join(', ')}) do.`;
    }
    if (kind === 'compass' && platform === 'diorite') { return 'The Pebble 2 has no compass.'; }
    if (kind === 'compass' && !COMPASS_PLATFORMS.includes(platform)) {
        return `The SDK 4.44 emulator for ${platform} delivers no compass readings to apps. They work on ${COMPASS_PLATFORMS.join(', ')}.`;
    }
    if (phoneConnected || kind === 'button' || kind === 'bluetooth') { return undefined; }
    if (kind === 'settings') { return 'The simulated phone is disconnected.'; }
    return FROZEN_PLATFORMS.includes(platform)
        ? `The ${platform} emulator takes this only while the phone is connected. Connect it in the Device tab first.` : undefined;
}

const HEALTH_KINDS: readonly ControlKind[] = ['steps', 'sleep', 'distance', 'calories', 'activeTime'];
/** What the emulator last took from here (DeviceState without the derived fields). */
export type SentValues = Omit<DeviceState, 'phoneConnected' | 'timeFormat' | 'unavailable'>;

export function deviceState(platform: Platform, phoneConnected: boolean, timeFormat: TimeFormat, sent: SentValues = {}): DeviceState {
    const unavailable: DeviceState['unavailable'] = {};
    for (const kind of CONTROLS) {
        const reason = controlUnavailable(kind, platform, phoneConnected, sent.battery?.charging);
        if (reason) { unavailable[kind] = reason; }
    }
    const { battery, accel, heartRate, steps, sleep, distance, calories, activeMinutes, quickView, contentSize, messageKeys, pins, dictationReply, micPlaying, micPermission, dataLogs } = sent;
    return { phoneConnected, timeFormat, battery, accel, heartRate, steps, sleep, distance, calories, activeMinutes, quickView, contentSize, messageKeys, pins, dictationReply, micPlaying, micPermission, dataLogs, unavailable };
}

/**
 * This PC's current UTC offset, also as a POSIX TZ value. Pebble-Dev runs in UTC, and pebble-tool gives a new
 * emulator the time zone of its own process; an IANA name would need time zone data that is not installed
 * for every Windows zone. The watch itself only takes an offset, so nothing is lost.
 */
export function pcTimeZone(now = new Date()): { offsetMinutes: number; tz: string } { return fixedZone(-now.getTimezoneOffset()); }

function fixedZone(offsetMinutes: number): { offsetMinutes: number; tz: string } {
    const a = Math.abs(offsetMinutes);
    const pad = (n: number) => String(n).padStart(2, '0');
    // POSIX counts west of Greenwich as positive.
    return { offsetMinutes, tz: `PCT${offsetMinutes >= 0 ? '-' : '+'}${pad(Math.floor(a / 60))}:${pad(a % 60)}` };
}

/** The UTC offset in minutes of an IANA time zone at an instant. */
export function zoneOffset(zone: string, at: number): number {
    let parts: Intl.DateTimeFormatPart[];
    try {
        parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(at);
    } catch {
        throw new Error(`Unknown time zone ${zone}.`);
    }
    const n = (type: string) => Number(parts.find(p => p.type === type)!.value);
    return Math.round((Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'), n('second')) - at) / 60_000);
}

/**
 * What `pebble emu-set-time` needs so that the watch shows `local` (or the time now) in `zone`: the instant and the
 * zone's offset then, summer time included. Without a zone: this PC's.
 */
export function watchTime(local?: string, zone?: string, now = Date.now()): { seconds: number; tz: string } {
    if (zone === undefined) {
        const pc = pcTimeZone(new Date(now));
        return { seconds: local === undefined ? Math.floor(now / 1000) : localToUnixSeconds(local, pc.offsetMinutes), tz: pc.tz };
    }
    if (local === undefined) { return { seconds: Math.floor(now / 1000), tz: fixedZone(zoneOffset(zone, now)).tz }; }
    // The offset depends on the instant, which depends on the offset: the second look settles a change of the clocks.
    const first = zoneOffset(zone, localToUnixSeconds(local, 0) * 1000);
    const offset = zoneOffset(zone, localToUnixSeconds(local, first) * 1000);
    return { seconds: localToUnixSeconds(local, offset), tz: fixedZone(offset).tz };
}

/** 12 or 24 hours, as this PC's regional format has it. */
export const pcTimeFormat = (): TimeFormat => new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions().hour12 ? '12h' : '24h';

/** Unix seconds at which a watch in the zone `offsetMinutes` shows `local` (YYYY-MM-DDTHH:MM[:SS]). */
export function localToUnixSeconds(local: string, offsetMinutes: number): number {
    const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d))?$/.exec(local);
    const parts = m?.slice(1).map(v => Number(v ?? 0));
    const ms = parts ? Date.UTC(parts[0], parts[1] - 1, parts[2], parts[3], parts[4], parts[5]) : NaN;
    // Date.UTC rolls 31 February over instead of refusing it.
    if (!m || new Date(ms).toISOString().slice(0, 16) !== local.slice(0, 16) || Number(m[6] ?? 0) > 59) { throw new Error('Enter a valid date and time (YYYY-MM-DDTHH:MM:SS).'); }
    const seconds = ms / 1000 - offsetMinutes * 60;
    if (parts![0] < 2001 || parts![0] > 2037) { throw new Error('The date must be between 2001 and 2037.'); }
    return seconds;
}
