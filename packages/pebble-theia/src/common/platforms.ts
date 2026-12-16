import type { Platform, WatchButton } from '@pebble-workbench/core';

/** A rectangle in pixels of the original bezel image, by its centre; `rotate` in degrees. */
export interface BezelRect { cx: number; cy: number; width: number; height: number; rotate?: number; }

/**
 * Bezel artwork (src/browser/style/bezels/<asset>.webp, a scaled copy of a larger original). All coordinates
 * are in pixels of the original image and are normalised
 * at render time, so casing, display and hitboxes scale as one component.
 */
export interface Bezel {
    /** File name without extension; also the CSS class suffix `pebble-bezel-<asset>`. */
    asset: 'aplite' | 'basalt' | 'chalk' | 'emery' | 'flint' | 'gabbro';
    width: number;
    height: number;
    /** Bounds of the visible casing [left, top, right, bottom]; the rest of the image is transparent. */
    casing: [number, number, number, number];
    /**
     * Where the framebuffer is drawn: centred on the artwork's opening, with exactly the native
     * aspect ratio, and just large enough to cover the opening. The glass around it is flat black,
     * so nothing is stretched or cropped and no gap is left.
     */
    display: BezelRect;
    buttons: Record<WatchButton, BezelRect>;
}

/**
 * Watch hardware per SDK platform, from the Pebble SDK 4.44 platform table
 * (sdk-core/pebble/common/tools/pebble_sdk_platform.py: PBL_DISPLAY_*, PBL_ROUND/RECT, PBL_COLOR/BW,
 * PBL_COMPASS, PBL_TOUCH, PBL_HEALTH), with the bezel it is shown in.
 */
export interface PlatformSpec {
    id: Platform;
    model: string;
    width: number;
    height: number;
    round: boolean;
    color: boolean;
    compass: boolean;
    touch: boolean;
    health: boolean;
    /** Black border, in pixels, that QEMU adds around the native framebuffer on this platform. */
    vncInset?: number;
    bezel: Bezel;
}

const rect = (cx: number, cy: number, width: number, height: number, rotate?: number): BezelRect => ({ cx, cy, width, height, rotate });

/** Native-aspect display rectangle: opening centre and width (4 px wider than the opening's fit, to cover its soft edge). */
const display = (cx: number, cy: number, width: number, native: [number, number]): BezelRect =>
    rect(cx, cy, width, width * native[1] / native[0]);

const APLITE: Bezel = {
    asset: 'aplite', width: 1108, height: 1420, casing: [67, 21, 1042, 1391], display: display(552, 658, 584, [144, 168]),
    buttons: { back: rect(85, 377, 38, 230), up: rect(1020, 377, 42, 231), select: rect(1021, 659, 42, 197), down: rect(1021, 954, 42, 250) },
};
const BASALT: Bezel = {
    asset: 'basalt', width: 1293, height: 1217, casing: [190, 40, 1105, 1181], display: display(641.5, 605.5, 471, [144, 168]),
    buttons: { back: rect(207, 390, 36, 157), up: rect(1088, 392, 36, 162), select: rect(1089, 596, 36, 174), down: rect(1088, 802, 36, 166) },
};
const CHALK: Bezel = {
    asset: 'chalk', width: 1254, height: 1254, casing: [91, 28, 1160, 1225], display: display(620, 625, 670, [180, 180]),
    buttons: { back: rect(109, 628, 36, 128), up: rect(1082, 396, 36, 140, -29), select: rect(1138, 627, 42, 150), down: rect(1084, 850, 36, 140, 29) },
};
const FLINT: Bezel = {
    asset: 'flint', width: 1254, height: 1254, casing: [205, 33, 1047, 1204], display: display(623.5, 613.5, 533, [144, 168]),
    buttons: { back: rect(222, 445, 34, 160), up: rect(1027, 407, 40, 166), select: rect(1027, 612, 40, 168), down: rect(1027, 818, 40, 166) },
};
const EMERY: Bezel = {
    asset: 'emery', width: 1090, height: 1443, casing: [81, 134, 1008, 1286], display: display(536, 706.5, 606, [200, 228]),
    buttons: { back: rect(97, 476, 36, 190), up: rect(984, 499, 34, 157), select: rect(989, 709, 36, 190), down: rect(985, 922, 34, 169) },
};
const GABBRO: Bezel = {
    asset: 'gabbro', width: 1254, height: 1254, casing: [81, 46, 1172, 1205], display: display(620.5, 619.5, 845, [260, 260]),
    buttons: { back: rect(98, 621, 36, 136), up: rect(1097, 399, 38, 134, -29), select: rect(1150, 623, 42, 140), down: rect(1097, 844, 38, 133, 28) },
};

export const PLATFORM_SPECS: Record<Platform, PlatformSpec> = {
    aplite: { id: 'aplite', model: 'Pebble', width: 144, height: 168, round: false, color: false, compass: true, touch: false, health: false, bezel: APLITE },
    basalt: { id: 'basalt', model: 'Pebble Time', width: 144, height: 168, round: false, color: true, compass: true, touch: false, health: true, vncInset: 2, bezel: BASALT },
    chalk: { id: 'chalk', model: 'Pebble Time Round', width: 180, height: 180, round: true, color: true, compass: true, touch: false, health: true, bezel: CHALK },
    // No Pebble 2 artwork was supplied. The 2 Duo has the same 144x168 rectangular display and the
    // same button layout, so its bezel aligns without changes.
    diorite: { id: 'diorite', model: 'Pebble 2', width: 144, height: 168, round: false, color: false, compass: false, touch: false, health: true, bezel: FLINT },
    emery: { id: 'emery', model: 'Pebble Time 2', width: 200, height: 228, round: false, color: true, compass: true, touch: true, health: true, bezel: EMERY },
    flint: { id: 'flint', model: 'Pebble 2 Duo', width: 144, height: 168, round: false, color: false, compass: true, touch: false, health: true, bezel: FLINT },
    gabbro: { id: 'gabbro', model: 'Pebble Round 2', width: 260, height: 260, round: true, color: true, compass: true, touch: true, health: true, bezel: GABBRO },
};
