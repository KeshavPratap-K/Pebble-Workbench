import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { ContextMenuRenderer, Message, ReactWidget, StatefulWidget, Widget } from '@theia/core/lib/browser';
import { CommandService } from '@theia/core/lib/common/command';
import { MessageService } from '@theia/core/lib/common/message-service';
import URI from '@theia/core/lib/common/uri';
import * as React from '@theia/core/shared/react';
import { PACKAGE_RUN_MESSAGE } from '@pebble-workbench/core/lib/new-project';
import { undoDimming } from '@pebble-workbench/core/lib/backlight';
import { maskRound } from '@pebble-workbench/core/lib/screen-recording';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { FileDialogService } from '@theia/filesystem/lib/browser/file-dialog/file-dialog-service';
import type RFB from '@novnc/novnc/lib/rfb.js';
import {
    ACCEL_LIMIT, ACCEL_REST, APP_MESSAGE_TYPES, DICTATION_ERRORS, DICTATION_TEXT_MAX, MIC_DURATION_MAX, MIC_PLATFORMS, MIC_TONE_RANGE, NOTIFICATION_ACTIONS_MAX, PIN_LAYOUTS, PIN_REMINDERS_MAX, CALORIES_MAX, CONTENT_SIZES, DISTANCE_MAX_METERS, EmulatorControl, FROZEN_PLATFORMS, HEALTH_PLATFORMS, contentSizeOffered, SLEEP_MAX_MINUTES, STEPS_MAX, HEART_RATE_PLATFORMS, HEART_RATE_RANGE, OperationResult, PebbleWorkbenchService, WatchButton
} from '../common/pebble-runtime-protocol.js';
import { Bezel, PLATFORM_SPECS, PlatformSpec } from '../common/platforms.js';
import { PebbleModel } from './pebble-model.js';
import { PebbleRecorder } from './pebble-recorder.js';
import { PEBBLE_ADD_EMULATOR_MENU, PEBBLE_PLATFORM_MENU, openToolbarMenu } from './pebble-toolbar.js';
import { PluginsView } from './pebble-plugins-view.js';
import { EMULATOR_WIDE_WIDTH } from './pebble-shell.js';

const LONG_PRESS_MS = 500;
const WATCH_BUTTON_LABELS: Record<WatchButton, string> = { back: 'Back', up: 'Up', select: 'Select', down: 'Down' };
const WATCH_KEYS_HINT = 'Keyboard: ↑ Up, ↓ Down, → or Enter Select, ← Backspace or Esc Back (hold for a long press)';
/** Shortest touch sent to the watch (twice the shortest hold that was never missed). */
const TOUCH_HOLD_MS = 50;
/** At most one accelerometer position per this time while dragging: 20 a second, which no watch app rate falls behind on. */
const ACCEL_INTERVAL_MS = 50;
/** Arrow keys on the X/Y pad, milli-g; with Shift the larger one. */
const ACCEL_KEY_STEP = 50, ACCEL_KEY_BIG_STEP = 250;
const HEART_RATE_QUALITY_NAMES = [['excellent', 'Excellent'], ['good', 'Good'], ['acceptable', 'Acceptable'], ['poor', 'Poor'], ['worst', 'Worst'], ['off-wrist', 'Off wrist']] as const;
type HeartRateQuality = typeof HEART_RATE_QUALITY_NAMES[number][0];
type Accel = typeof ACCEL_REST;
type Axis = keyof Accel;
const clampAccel = (v: number) => Math.max(-ACCEL_LIMIT, Math.min(ACCEL_LIMIT, v));
type Tab = 'device' | 'phone' | 'plugins' | 'sensors';
/** 'fit', or CSS pixels per watch pixel as chosen with the zoom buttons or the Display Scale menu. */
export type Scale = 'fit' | number;
/** The largest manual size, CSS px per watch pixel; the smallest is MIN_SCALE. */
const MAX_SCALE = 3;
const percent = (scale: number) => `${Math.round(scale * 100)}%`;

/** Padding left and right of the casing in the stage, CSS px. */
const STAGE_PADDING_X = 8;
/** Padding above and below the casing, CSS px each. */
const STAGE_PADDING_Y = 16;
/** First height of the controls region below the watch: shows the whole Device tab, its tab strip, rows and result line (pebble.css), CSS px. */
const CONTROLS_HEIGHT = 256;
/** The controls region when collapsed: its tab strip only (pebble.css, `.pebble-dock-bar`). */
const DOCK_BAR_HEIGHT = 41;
/** The smallest controls region that can be dragged to, and the smallest preview it leaves. */
const MIN_CONTROLS_HEIGHT = 120;
const MIN_PREVIEW_HEIGHT = 140;
/** The toolbar: platform, status and actions (pebble.css). */
const ROW_HEIGHT = 41;
/** The line that says another platform is selected than the one running (pebble.css). */
const PENDING_HEIGHT = 26;
/** The row of running emulators (pebble.css). */
const DEVICES_HEIGHT = 30;
/** The smallest watch that Fit makes room for: one physical pixel per watch pixel at 150% display scaling. */
const MIN_SCALE = 2 / 3;
/** Room kept left and right of a watch shown without its bezel for the watch buttons, which stay where they are on the bezel (pebble.css). */
const BARE_SIDE = 36;
/** The strip below the preview: the keyboard tip and the App / Watchface Settings button. Always there, so the watch does not move. */
const FOOTER_HEIGHT = 36;
/** The controls column beside the watch: half the panel, within these bounds (the controls are centred at 528 px, pebble.css). */
const SIDE_MIN_WIDTH = 380;
const SIDE_MAX_WIDTH = 600;
/** The key that presses each watch button, for the hint on it. */
const WATCH_BUTTON_KEYS: Record<WatchButton, [string, string]> = { back: ['←', 'Left, Backspace or Esc'], up: ['↑', 'Up'], select: ['→', 'Right or Enter'], down: ['↓', 'Down'] };
/** Image pixels kept around the casing bounds for its soft edge. */
const EDGE = 4;

/**
 * Emulator panel: the real QEMU framebuffer (noVNC, view-only, loopback websockify from
 * pebble-tool) inside the supplied bezel artwork of the selected watch, whose physical buttons are
 * the hitboxes. Every control is one command to the backend; the selected clock format and phone
 * connection are the backend's state, not the last click. The Plugins tab is pebble-plugins-view. Several emulators
 * can run; the row above the watch selects the one shown (and controlled) without restarting any.
 */
/** This PC's date and time to the second, as a datetime-local field takes it: the Time group's first value. */
const localNow = (): string => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 19);

@injectable()
export class PebbleEmulatorWidget extends ReactWidget implements StatefulWidget {
    static readonly ID = 'pebble-emulator';
    static readonly LABEL = 'Emulator';

    @inject(PebbleModel) protected readonly model!: PebbleModel;
    @inject(ContextMenuRenderer) protected readonly menus!: ContextMenuRenderer;
    @inject(PebbleWorkbenchService) protected readonly service!: PebbleWorkbenchService;
    @inject(CommandService) protected readonly commands!: CommandService;
    @inject(MessageService) protected readonly messages!: MessageService;
    @inject(FileService) protected readonly files!: FileService;
    @inject(FileDialogService) protected readonly fileDialog!: FileDialogService;
    @inject(PebbleRecorder) protected readonly recorder!: PebbleRecorder;
    protected plugins!: PluginsView;
    /** The operation at the last update: a finished Run may have installed an app with a plugin. */
    protected lastOperation = 'none';

    protected display: HTMLDivElement | null = null;
    protected rfb: RFB | undefined;
    protected rfbClass: typeof RFB | undefined;
    /** The emulator (WorkflowState.activeEmulator) the display connection belongs to. */
    protected vncId: string | undefined;
    protected vncLive = false;
    protected retryTimer: ReturnType<typeof setTimeout> | undefined;
    protected busy = new Set<string>();
    protected lastResult = '';
    protected tab: Tab = 'device';
    scale: Scale = 'fit';
    /** Whether the watch is drawn inside its bezel (the default). Off: just the screen, with the watch buttons beside it. */
    bezels = true;
    /** The controls region (Device, Plugins, Sensors) below the watch: its height while expanded, and whether it is collapsed to its tab strip. */
    protected controlsHeight = CONTROLS_HEIGHT;
    protected collapsed = false;
    protected drag: { y: number; height: number } | undefined;
    /** The watch buttons held down now: since when, and on which emulator. */
    protected pressStart = new Map<WatchButton, { at: number; emulator: string }>();
    /** Whether the preview (or a watch button in it) has the focus, so that the keys press the watch buttons. */
    protected keyboardActive = false;
    protected touching = false;
    /** When the current touch went down, and its release while it waits for the shortest hold (see `touch`). */
    protected touchDownAt = 0;
    protected touchRelease: { timer: ReturnType<typeof setTimeout>; send: () => void } | undefined;
    /** Battery level typed or dragged but not sent yet. */
    protected batteryDraft: { percent: string; charging: boolean } | undefined;
    /** The open groups of controls, in every tab (kept with the layout). At first, the first group of each tab. */
    protected openGroups = new Set<string>(['power', 'notification', 'plugin-data', 'motion']);
    /** The compass reading and location last sent to the emulator shown, for their groups' summaries. */
    protected sensorSent: { compass?: string; location?: string; battery?: { percent: number; charging: boolean }; time?: string } = {};
    /** The notification last sent to the emulator shown, for its group's summary. */
    protected noteSent: string | undefined;
    /** Per emulator: the newest battery state being sent; the backend's device.battery is the last one it took. */
    protected readonly batteryRequested = new Map<string, { percent: number; charging: boolean }>();
    /** Per emulator: the newest accelerometer position still to be sent or being sent; the backend's device.accel is the last one it took. */
    protected readonly accelPending = new Map<string, Accel>();
    protected readonly accelSending = new Set<string>();
    /** A drag on the X/Y pad, with the position it started from (restored when the drag is cancelled). */
    protected padDrag: { start: Accel } | undefined;
    /** Axis values typed but not sent yet. */
    protected accelText: Partial<Record<Axis, string>> = {};
    /** The active emulator at the last update; the last result belongs to it. */
    protected shownEmulator: string | undefined;
    protected form = {
        datetime: localNow(), steps: '5000', sleep: '420', restful: '90', distance: '3500', active: '250', resting: '1500', activeTime: '45',
        heading: '0', calibrated: true, tap: 'x+', accel: 'tilt-left', latitude: '37.4419', longitude: '-122.1430', bpm: '70', quality: 'excellent',
        noteTitle: 'Test notification', noteBody: 'Sent from Pebble Workbench', noteSender: 'Workbench', noteActions: 'Yes, No',
        pinId: 'test-pin-1', pinTitle: 'Test pin', pinBody: 'Inserted by Pebble Workbench', pinLayout: 'genericPin', pinStarts: '10', pinNotify: true, pinReminders: '5', pinDelete: 'test-pin-1',
        msgKey: '', msgType: 'int', msgValue: '1',
        dictMode: 'text', dictText: 'Hello from Workbench', micSource: 'tone', micHz: '440', micVolume: '25', micDuration: '5', micLoop: false, micFile: '', micPermission: 'deny', dataLog: '',
    };

    @postConstruct()
    protected init(): void {
        this.id = PebbleEmulatorWidget.ID;
        this.title.label = PebbleEmulatorWidget.LABEL;
        this.title.caption = 'Pebble Emulator';
        this.title.closable = true;
        this.title.iconClass = 'codicon codicon-watch';
        this.addClass('pebble-emulator-widget');
        this.node.tabIndex = -1;
        this.plugins = new PluginsView({
            model: this.model, service: this.service, commands: this.commands, messages: this.messages, fileDialog: this.fileDialog,
            update: () => this.update(),
            control: (key, control, label, emulator) => this.control(this.busyKey(key, emulator), control, label, emulator),
            busy: () => this.busy.has(this.busyKey('plugins')),
            runtimeName: () => this.model.runtime?.distribution ?? 'the Pebble runtime',
            group: (id, title, summary, body, footer) => this.group(id, title, summary, body, footer),
        });
        this.toDispose.push(this.model.onDidChange(() => {
            const shown = this.model.state.activeEmulator;
            const operation = this.model.state.operation;
            const finished = operation === 'none' && this.lastOperation !== 'none';
            this.lastOperation = operation;
            // The last result belongs to the emulator it was sent to.
            if (shown !== this.shownEmulator) {
                // Buttons still held belong to the emulator that was shown, which keeps running.
                this.releaseAll();
                this.shownEmulator = shown; this.lastResult = ''; this.touching = false; this.batteryDraft = undefined; this.sensorSent = {}; this.noteSent = undefined;
                // Positions not sent yet belong to the emulator that is no longer shown: they are dropped.
                this.endPadDrag(); this.accelText = {}; this.accelPending.clear();
                this.plugins.reset();
            } else if (finished) {
                void this.plugins.refresh();
            }
            this.update();
            this.syncVnc();
        }));
        // "Now" follows edits of the plugin data in an editor, too.
        this.toDispose.push(this.files.onDidFilesChange(e => {
            if (this.model.pluginData && e.contains(new URI(this.model.pluginData.uri))) { void this.plugins.refresh(); }
        }));
        this.toDispose.push(this.recorder.onDidChange(() => this.update()));
        this.toDispose.push({ dispose: () => this.disconnectVnc() });
        this.toDispose.push({ dispose: () => this.endPadDrag() });
        this.toDispose.push({ dispose: () => this.releaseAll() });
        void this.plugins.refresh();
        this.update();
    }

    /** Stable ref callback: React calls it when the display element is mounted, after rendering. */
    protected readonly setDisplay = (el: HTMLDivElement | null): void => {
        this.display = el;
        if (el) { this.syncVnc(); }
    };

    protected override onAfterAttach(msg: Message): void { super.onAfterAttach(msg); this.syncVnc(); }
    /** Activating the panel turns keyboard navigation on, so the watch buttons work at once. */
    protected override onActivateRequest(msg: Message): void {
        super.onActivateRequest(msg);
        (this.node.querySelector<HTMLElement>('.pebble-emulator-preview[tabindex="0"]') ?? this.node).focus();
    }
    protected override onBeforeHide(msg: Message): void { this.releaseAll(); super.onBeforeHide(msg); }
    protected override onBeforeDetach(msg: Message): void { this.releaseAll(); this.disconnectVnc(); super.onBeforeDetach(msg); }
    protected override onResize(msg: Widget.ResizeMessage): void { super.onResize(msg); this.update(); }

    setScale(scale: Scale): void { this.scale = scale; this.update(); }
    setBezels(on: boolean): void { this.bezels = on; this.update(); }

    /** Whether a Display Scale menu entry is the size chosen now (on a scaled display 2× can be reached by zooming, too). */
    isScale(scale: Scale): boolean {
        if (scale === 'fit' || this.scale === 'fit') { return scale === this.scale; }
        const dpr = window.devicePixelRatio || 1;
        return Math.round(scale * dpr) === Math.round(this.scale * dpr);
    }

    /**
     * The next size above or below the one shown now (Fit included), or undefined at the end. The steps are
     * whole numbers of physical pixels per watch pixel, so each one changes the watch's size at any Windows
     * scaling: 1×, 2×, 3× at 100 %; 80, 160, 240, 320 % at 125 %; 67, 133, 200, 267, 333 % at 150 %.
     */
    protected zoomStep(direction: 1 | -1): number | undefined {
        const dpr = window.devicePixelRatio || 1;
        const now = this.displayScale * dpr;
        const min = Math.max(1, Math.ceil(MIN_SCALE * dpr - 0.001)), max = Math.round(MAX_SCALE * dpr);
        const next = direction > 0 ? Math.max(min, Math.floor(now + 0.001) + 1) : Math.min(max, Math.ceil(now - 0.001) - 1);
        return next >= min && next <= max ? next / dpr : undefined;
    }

    /** Display scale and the controls region are kept with the layout (Theia's layout restorer). */
    storeState(): object {
        return { scale: this.scale, bezels: this.bezels, controlsHeight: this.controlsHeight, collapsed: this.collapsed, tab: this.tab, openGroups: [...this.openGroups] };
    }
    restoreState(state: object): void {
        const s = state as Partial<{ scale: Scale; bezels: boolean; controlsHeight: number; collapsed: boolean; tab: Tab; openGroups: unknown }>;
        if (s.scale === 'fit' || (typeof s.scale === 'number' && s.scale >= MIN_SCALE - 0.001 && s.scale <= MAX_SCALE + 0.5)) { this.scale = s.scale; }
        if (typeof s.controlsHeight === 'number' && s.controlsHeight >= MIN_CONTROLS_HEIGHT) { this.controlsHeight = Math.round(s.controlsHeight); }
        this.collapsed = s.collapsed === true;
        this.bezels = s.bezels !== false;
        if (s.tab === 'device' || s.tab === 'phone' || s.tab === 'plugins' || s.tab === 'sensors') { this.tab = s.tab; }
        if (Array.isArray(s.openGroups)) { this.openGroups = new Set(s.openGroups.filter((g): g is string => typeof g === 'string')); }
        this.update();
    }

    /** The toolbar's height as rendered (it does not wrap), else its nominal height. */
    protected get headerHeight(): number {
        return this.node.querySelector<HTMLElement>('.pebble-emulator-header')?.offsetHeight || ROW_HEIGHT;
    }

    /** Height of the controls region: its tab strip when collapsed, else the chosen height, but never so tall that the preview gets smaller than MIN_PREVIEW_HEIGHT. */
    protected get dockHeight(): number {
        if (this.wide) { return 0; }
        if (this.collapsed) { return DOCK_BAR_HEIGHT; }
        const room = this.node.clientHeight - this.headerHeight - MIN_PREVIEW_HEIGHT - FOOTER_HEIGHT;
        return Math.max(MIN_CONTROLS_HEIGHT, Math.min(this.controlsHeight, room));
    }

    /** Watch on the left, controls on the right, each scrolling on its own; else stacked. Follows the panel's width (onResize). */
    protected get wide(): boolean { return this.node.clientWidth >= EMULATOR_WIDE_WIDTH; }
    /** Width of the controls column in the wide layout, its border included. */
    protected get sideWidth(): number { return Math.round(Math.min(SIDE_MAX_WIDTH, Math.max(SIDE_MIN_WIDTH, this.node.clientWidth / 2))); }

    protected setCollapsed(collapsed: boolean): void {
        this.collapsed = collapsed;
        this.update();
    }

    /** Drag of the line between watch and controls; only sizes, so the emulator and its display connection are untouched. */
    protected readonly sashDown = (e: React.PointerEvent<HTMLElement>): void => {
        if (e.button !== 0) { return; }
        e.currentTarget.setPointerCapture(e.pointerId);
        this.drag = { y: e.clientY, height: this.dockHeight };
    };
    protected readonly sashMove = (e: React.PointerEvent<HTMLElement>): void => {
        if (!this.drag) { return; }
        this.resizeControls(this.drag.height + this.drag.y - e.clientY);
    };
    protected readonly sashUp = (): void => { this.drag = undefined; };
    protected readonly sashKey = (e: React.KeyboardEvent<HTMLElement>): void => {
        const step = e.key === 'ArrowUp' ? 16 : e.key === 'ArrowDown' ? -16 : 0;
        if (step) { e.preventDefault(); this.resizeControls(this.dockHeight + step); }
    };
    protected resizeControls(height: number): void {
        const max = this.node.clientHeight - this.headerHeight - MIN_PREVIEW_HEIGHT - FOOTER_HEIGHT;
        const next = Math.round(Math.max(MIN_CONTROLS_HEIGHT, Math.min(height, max)));
        if (next !== this.controlsHeight) { this.controlsHeight = next; this.update(); }
    }

    /** The platform the casing shows: of the running or starting emulator, otherwise the selection for Run. */
    protected get spec(): PlatformSpec {
        const { emulatorRunning, operation, platform } = this.model.state;
        const p = (emulatorRunning || operation === 'installing' ? platform : undefined) ?? this.model.selectedPlatform ?? 'emery';
        return PLATFORM_SPECS[p];
    }

    /**
     * CSS pixels per watch pixel. Scales are whole numbers of physical pixels where possible, so
     * watch pixels stay sharp at any Windows scaling. Fit picks the largest such size for the preview
     * area, which is what the toolbar and the controls region leave. Where one physical pixel does not
     * fit, it shrinks the watch smoothly, but not below MIN_SCALE; then the preview scrolls.
     */
    protected get displayScale(): number {
        const dpr = window.devicePixelRatio || 1;
        if (this.scale !== 'fit') { return Math.max(1, Math.round(this.scale * dpr)) / dpr; }
        const { bezel, width, height } = this.spec;
        const [left, top, right, bottom] = bezel.casing;
        const perImagePx = bezel.display.width / width;
        const availW = Math.max(80, this.node.clientWidth - (this.wide ? this.sideWidth : 0) - 2 * STAGE_PADDING_X - 12 - (this.bezels ? 0 : 2 * BARE_SIDE));
        const availH = this.node.clientHeight - this.headerHeight - this.dockHeight - 2 * STAGE_PADDING_Y - FOOTER_HEIGHT - (this.pendingPlatform ? PENDING_HEIGHT : 0) - (this.showDevices ? DEVICES_HEIGHT : 0);
        const max = this.bezels
            ? Math.min(3, availW * perImagePx / (right - left), Math.max(MIN_SCALE, availH * perImagePx / (bottom - top)))
            : Math.min(3, availW / width, Math.max(MIN_SCALE, availH / height));
        const physical = Math.floor(max * dpr + 0.001);
        // Whole physical pixels unless that would make the watch much smaller than its CSS size.
        if (physical / dpr >= MIN_SCALE - 0.001) { return physical / dpr; }
        return Math.min(1, max);
    }

    /** The platform chosen for the next Run when it is not the one shown. */
    protected get pendingPlatform(): string | undefined {
        const { selectedPlatform, state } = this.model;
        return state.emulatorRunning && selectedPlatform !== state.platform ? selectedPlatform : undefined;
    }

    /** Connects while an emulator is shown and the widget is attached, also during a build or install; reconnects when another emulator is selected or one restarted. */
    protected syncVnc(): void {
        const { emulatorRunning, activeEmulator } = this.model.state;
        const wanted = emulatorRunning && this.isAttached && !!this.display;
        if (!wanted) {
            if (this.rfb && !emulatorRunning) { this.disconnectVnc(); this.update(); }
            return;
        }
        if (this.rfb && this.vncId !== activeEmulator) { this.disconnectVnc(); }
        if (!this.rfb && !this.retryTimer) { void this.connectVnc(); }
    }

    protected async connectVnc(attempt = 1): Promise<void> {
        this.retryTimer = undefined;
        if (!this.display || this.rfb) { return; }
        const { default: RFBClient } = await import('@novnc/novnc/lib/rfb.js');
        const { emulatorRunning, display, activeEmulator } = this.model.state;
        if (!this.display || this.rfb || !emulatorRunning || !display) { return; }
        this.display.replaceChildren();
        const rfb = new RFBClient(this.display, display, { shared: true });
        this.rfbClass = RFBClient;
        rfb.viewOnly = true;       // buttons go through the backend, see the casing buttons; touch see below
        rfb.scaleViewport = false; // integer scaling below keeps pixels sharp
        rfb.focusOnClick = false;
        rfb.background = '#000';
        this.rfb = rfb;
        this.vncId = activeEmulator;
        this.vncLive = false;
        rfb.addEventListener('connect', () => { this.vncLive = true; this.update(); setTimeout(() => this.applyScale(), 100); });
        rfb.addEventListener('disconnect', () => {
            if (this.rfb !== rfb) { return; }
            this.rfb = undefined;
            this.vncLive = false;
            this.update();
            // websockify may still be starting; retry a few times while the emulator is attached.
            if (this.model.state.activeEmulator === activeEmulator && attempt < 10 && this.isAttached) {
                this.retryTimer = setTimeout(() => this.connectVnc(attempt + 1), 1000);
            }
        });
        this.update();
    }

    protected disconnectVnc(): void {
        if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = undefined; }
        const rfb = this.rfb;
        this.rfb = undefined;
        this.vncId = undefined;
        this.vncLive = false;
        rfb?.disconnect();
        this.display?.replaceChildren();
    }

    /**
     * Touch watches: the emulated touch screen is QEMU's VNC pointer. noVNC's own mouse handling stays off
     * (viewOnly), because it knows neither the panel's zoom nor that QEMU scales the pointer over its own
     * copy of the display, whose width is a multiple of 16 (200 -> 208, 260 -> 272), and rounds down twice.
     * The watch misses a touch released in the same instant (measured on emery: 4 of 40 logged without a hold,
     * 40 of 40 with 25 ms or more), so a release comes at least TOUCH_HOLD_MS after its press, as buttons are held.
     */
    protected touch(e: React.PointerEvent<HTMLElement>, down: boolean): void {
        if (!this.rfb || !this.rfbClass || !this.live) { this.touching = false; return; }
        if (down && !this.touching) {
            // A release still waiting belongs to the previous touch: send it first, so the presses stay in order.
            if (this.touchRelease) { clearTimeout(this.touchRelease.timer); this.touchRelease.send(); }
            this.touchDownAt = Date.now();
        }
        this.touching = down;
        const r = e.currentTarget.getBoundingClientRect(), { width, height } = this.spec;
        /** The smallest QEMU coordinate that the watch reads as the pixel under the pointer. */
        const qemu = (offset: number, shown: number, pixels: number, size: number) =>
            Math.min(size - 1, Math.floor(Math.max(0, Math.min(pixels - 1, Math.floor(offset / shown * pixels))) * size / pixels) + 1);
        const sock = this.rfb._sock, messages = this.rfbClass.messages;
        const x = qemu(e.clientX - r.left, r.width, width, Math.ceil(width / 16) * 16), y = qemu(e.clientY - r.top, r.height, height, height);
        if (down) { messages.pointerEvent(sock, x, y, 1); return; }
        const send = () => { this.touchRelease = undefined; if (this.rfb?._sock === sock) { messages.pointerEvent(sock, x, y, 0); } };
        const wait = this.touchDownAt + TOUCH_HOLD_MS - Date.now();
        if (wait <= 0) { send(); } else { this.touchRelease = { timer: setTimeout(send, wait), send }; }
    }

    /**
     * Sizes the noVNC target to the framebuffer and zooms it to the watch scale, shifts out QEMU's
     * border where the platform has one, and aligns the display to whole physical pixels.
     */
    protected applyScale(): void {
        const canvas = this.display?.querySelector('canvas');
        const watch = this.node.querySelector<HTMLElement>('.pebble-watch');
        const screen = this.node.querySelector<HTMLElement>('.pebble-screen');
        if (watch && screen) {
            watch.style.translate = '';
            const dpr = window.devicePixelRatio || 1, r = screen.getBoundingClientRect();
            const snap = (v: number) => (Math.round(v * dpr) - v * dpr) / dpr;
            watch.style.translate = `${snap(r.left)}px ${snap(r.top)}px`;
        }
        if (!this.display || !canvas || !canvas.width) { return; }
        const scale = this.displayScale, inset = this.spec.vncInset ?? 0;
        this.display.style.width = `${canvas.width}px`;
        this.display.style.height = `${canvas.height}px`;
        this.display.style.zoom = String(scale);
        this.display.style.left = this.display.style.top = `${-inset}px`;
        const physical = scale * (window.devicePixelRatio || 1);
        canvas.style.imageRendering = Math.abs(physical - Math.round(physical)) < 0.01 ? 'pixelated' : 'auto';
        (this.display.firstElementChild as HTMLElement | null)?.style.setProperty('overflow', 'hidden');
    }

    /** Whether the Record button and command do something: stop a recording, or start one of the live screen. */
    get canRecord(): boolean { return this.recorder.recording || (this.live && !!this.model.projectUri); }

    /**
     * Records the emulator shown now, or ends the recording. The pixels are those of the display's canvas without
     * QEMU's border and as bright as with the backlight on, so zoom and bezel play no part. The recording ends with this display connection: when the
     * emulator stops, another one is shown or the panel closes.
     */
    toggleRecording(): void {
        if (this.recorder.recording) { void this.recorder.stop(); return; }
        const { model: { projectUri }, rfb, spec: { id, width, height, round, vncInset: inset = 0 } } = this;
        const context = this.display?.querySelector('canvas')?.getContext('2d');
        if (!projectUri || !context) { return; }
        this.recorder.start(projectUri, id, {
            width, height, grab: () => {
                if (!this.live || this.rfb !== rfb || context.canvas.width < inset + width || context.canvas.height < inset + height) { return undefined; }
                const pixels = new Uint32Array(context.getImageData(inset, inset, width, height).data.buffer);
                undoDimming(pixels, id);
                if (round) { maskRound(pixels, width); }
                return pixels;
            },
        });
    }

    protected override onUpdateRequest(msg: Message): void {
        super.onUpdateRequest(msg);
        requestAnimationFrame(() => this.applyScale());
    }

    /** Runs one control; its result line is shown only while the emulator it was for (if any) is still shown. */
    protected async control(key: string, control: () => Promise<OperationResult>, label: string, emulator?: string): Promise<boolean> {
        const report = (text: string) => { if (!emulator || emulator === this.model.state.activeEmulator) { this.lastResult = text; } };
        this.busy.add(key);
        this.update();
        try {
            const r = await control();
            // Sent, not confirmed: the watch does not report these values back.
            report(r.ok ? `${label}: ${key.endsWith(':plugins') ? 'done' : 'sent'}${r.durationMs ? ` (${(r.durationMs / 1000).toFixed(1)} s)` : ''}` : `${label}: failed`);
            r.diagnostics.forEach(d => d.severity === 'error' ? this.messages.error(`${d.message}${d.action ? ' ' + d.action : ''}`) : this.messages.warn(d.message));
            return r.ok;
        } catch (e) {
            report(`${label}: failed`);
            void this.messages.error(`${label} failed: ${e}`);
            return false;
        } finally {
            this.busy.delete(key);
            this.update();
        }
    }

    /** The busy key of a control of one emulator: another emulator's controls stay usable meanwhile. */
    protected busyKey(key: string, emulator = this.model.state.activeEmulator): string { return `${emulator}:${key}`; }

    protected emu(key: string, c: EmulatorControl, label: string): Promise<boolean> {
        // Bound to the emulator shown now: one selected or restarted meanwhile does not get it.
        const emulator = this.model.state.activeEmulator;
        return this.control(this.busyKey(key, emulator), () => this.service.emulatorControl(c, emulator), label, emulator);
    }

    /** What the battery controls show: what is being edited, else what is being sent, else what the emulator last took. */
    protected get battery(): { percent: string; charging: boolean } {
        const { activeEmulator, device } = this.model.state;
        const known = (activeEmulator && this.batteryRequested.get(activeEmulator)) || device?.battery || { percent: 100, charging: false };
        return this.batteryDraft ?? { percent: String(known.percent), charging: known.charging };
    }

    protected editBattery(level: string, charging = this.battery.charging): void {
        this.batteryDraft = { percent: level, charging };
        this.update();
    }

    protected discardBattery(): void { this.batteryDraft = undefined; this.update(); }

    /**
     * Sends level and charging together (one command), with Set or Enter. While one is on its way, a later
     * Set only replaces the value that is sent next.
     */
    protected async commitBattery(charging = this.battery.charging): Promise<void> {
        const { activeEmulator: emulator, device } = this.model.state;
        const text = this.battery.percent.trim(), level = Number(text);
        this.batteryDraft = undefined;
        if (!emulator) { this.update(); return; }
        if (!/^\d+$/.test(text) || level > 100) {
            this.lastResult = 'Battery not sent: enter a whole number from 0 to 100.';
            this.update();
            return;
        }
        const known = this.batteryRequested.get(emulator) ?? device?.battery;
        if (known?.percent === level && known.charging === charging) { this.update(); return; }
        this.batteryRequested.set(emulator, { percent: level, charging });
        this.update();
        const key = this.busyKey('battery', emulator);
        if (this.busy.has(key)) { return; }
        let next = this.batteryRequested.get(emulator);
        while (next) {
            const sending = next;
            const ok = await this.control(key, () => this.service.emulatorControl({ kind: 'battery', ...sending }, emulator),
                `Battery ${sending.percent}%${sending.charging ? ', charging' : ''}`, emulator);
            next = this.batteryRequested.get(emulator);
            if (ok && emulator === this.model.state.activeEmulator) { this.sensorSent.battery = sending; }
            if (!ok || next === sending) { this.batteryRequested.delete(emulator); next = undefined; }
        }
        this.update();
    }

    /** What the accelerometer controls show: what is being sent, else what the emulator last took, else a watch at rest. */
    protected get accel(): Accel {
        const { activeEmulator, device } = this.model.state;
        return (activeEmulator && this.accelPending.get(activeEmulator)) || device?.accel || ACCEL_REST;
    }

    /**
     * Sends a position to the emulator shown. While one is on its way, later ones only replace the position
     * that is sent next, so a drag never builds up a queue and its last position always arrives. Unless
     * `always`, the position the emulator already has is not sent again.
     */
    protected moveAccel(change: Partial<Accel>, always = false): void {
        const { activeEmulator: emulator, device } = this.model.state;
        if (!emulator) { return; }
        const now = this.accelPending.get(emulator) ?? device?.accel;
        const base = now ?? ACCEL_REST;
        const next = { x: clampAccel(change.x ?? base.x), y: clampAccel(change.y ?? base.y), z: clampAccel(change.z ?? base.z) };
        if (!always && now && now.x === next.x && now.y === next.y && now.z === next.z) { return; }
        this.accelPending.set(emulator, next);
        this.update();
        if (!this.accelSending.has(emulator)) { void this.sendAccel(emulator); }
    }

    protected async sendAccel(emulator: string): Promise<void> {
        this.accelSending.add(emulator);
        let sent: Accel | undefined;
        try {
            for (let next = this.accelPending.get(emulator); next && next !== sent; next = this.accelPending.get(emulator)) {
                sent = next;
                const started = Date.now();
                const r = await this.service.emulatorControl({ kind: 'accel', ...sent }, emulator);
                if (emulator === this.model.state.activeEmulator) { this.lastResult = `Accelerometer ${sent.x}, ${sent.y}, ${sent.z}: ${r.ok ? 'sent' : 'failed'}`; }
                if (!r.ok) {
                    r.diagnostics.forEach(d => this.messages.error(`${d.message}${d.action ? ' ' + d.action : ''}`));
                    this.endPadDrag();
                    break;
                }
                this.update();
                await new Promise(resolve => setTimeout(resolve, ACCEL_INTERVAL_MS - (Date.now() - started)));
            }
        } catch (e) {
            if (emulator === this.model.state.activeEmulator) { this.lastResult = 'Accelerometer: failed'; }
            this.endPadDrag();
            void this.messages.error(`Accelerometer failed: ${e}`);
        } finally {
            this.accelPending.delete(emulator);
            this.accelSending.delete(emulator);
            this.update();
        }
    }

    protected commitAccelText(axis: Axis): void {
        const text = this.accelText[axis]?.trim();
        if (text === undefined) { return; }
        delete this.accelText[axis];
        if (!/^-?\d+$/.test(text) || Math.abs(Number(text)) > ACCEL_LIMIT) {
            this.lastResult = `${axis.toUpperCase()} not sent: enter a whole number from -${ACCEL_LIMIT} to ${ACCEL_LIMIT}.`;
            this.update();
            return;
        }
        this.moveAccel({ [axis]: Number(text) });
        this.update();
    }

    /** The pad's position under the pointer: +X to the right, +Y up, in steps of 10 milli-g. */
    protected padPoint(e: React.PointerEvent<HTMLElement>): Partial<Accel> {
        const r = e.currentTarget.getBoundingClientRect();
        const at = (fraction: number) => clampAccel(Math.round((fraction * 2 - 1) * ACCEL_LIMIT / 10) * 10 || 0);
        return { x: at((e.clientX - r.left) / r.width), y: at((r.bottom - e.clientY) / r.height) };
    }

    protected startPadDrag(): void {
        this.padDrag = { start: this.accel };
        // Before Theia's own keybindings, which take Escape while a notification is shown.
        window.addEventListener('keydown', this.padEscape, true);
    }

    /** Ends a drag where it is. */
    protected endPadDrag(): void {
        this.padDrag = undefined;
        window.removeEventListener('keydown', this.padEscape, true);
    }

    protected cancelPadDrag(): void {
        const drag = this.padDrag;
        this.endPadDrag();
        if (drag) { this.moveAccel(drag.start); }
    }

    protected readonly padEscape = (e: KeyboardEvent): void => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.cancelPadDrag(); }
    };

    protected padKey(e: React.KeyboardEvent): void {
        const step = e.shiftKey ? ACCEL_KEY_BIG_STEP : ACCEL_KEY_STEP;
        const { x, y } = this.accel;
        const change = e.key === 'ArrowLeft' ? { x: x - step } : e.key === 'ArrowRight' ? { x: x + step }
            : e.key === 'ArrowUp' ? { y: y + step } : e.key === 'ArrowDown' ? { y: y - step } : e.key === 'Home' ? { x: 0, y: 0 } : undefined;
        if (change) { e.preventDefault(); this.moveAccel(change); }
    }

    /**
     * Keys for the watch buttons while the preview has the focus (click in it, or Tab to it): Up and Down arrows,
     * Right arrow or Enter for Select, Left arrow, Backspace or Escape for Back. A key held down holds the button.
     * A watch button that has the focus keeps Space and Enter for itself.
     */
    protected watchKeyButton(e: React.KeyboardEvent): WatchButton | undefined {
        const onButton = (e.target as HTMLElement).classList.contains('pebble-hw-button');
        if ((e.target !== e.currentTarget && !onButton) || e.altKey || e.ctrlKey || e.metaKey) { return undefined; }
        if (onButton && (e.key === 'Enter' || e.key === ' ')) { return undefined; }
        switch (e.key) {
            case 'ArrowUp': return 'up';
            case 'ArrowDown': return 'down';
            case 'ArrowRight': case 'Enter': case ' ': return 'select';
            case 'ArrowLeft': case 'Backspace': case 'Escape': return 'back';
            default: return undefined;
        }
    }
    protected watchKeyDown(e: React.KeyboardEvent): void {
        const button = this.watchKeyButton(e);
        if (!button || !this.model.state.emulatorRunning) { return; }
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) { this.pressDown(button); }
    }
    protected watchKeyUp(e: React.KeyboardEvent): void {
        const button = this.watchKeyButton(e);
        if (!button || !this.pressStart.has(button)) { return; }
        e.preventDefault();
        e.stopPropagation();
        this.pressUp(button);
    }

    /** A click in the preview, a watch button included, turns keyboard navigation on. */
    protected previewPointerDown(e: React.PointerEvent<HTMLElement>): void {
        if (e.button !== 0 || !this.model.state.emulatorRunning) { return; }
        // Not the browser's own focusing, which would go to the button or the display's canvas.
        e.preventDefault();
        e.currentTarget.focus({ preventScroll: true });
    }
    protected previewFocus(): void {
        if (!this.keyboardActive) { this.keyboardActive = true; this.update(); }
    }
    /** Leaving the preview ends keyboard navigation and lets go of every button. */
    protected previewBlur(e: React.FocusEvent): void {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) { return; }
        this.releaseAll();
        if (this.keyboardActive) { this.keyboardActive = false; this.update(); }
    }

    /** Holds the watch button down until `pressUp`, so menus and repeating clicks go on as on a real watch. */
    protected pressDown(button: WatchButton): void {
        const emulator = this.model.state.activeEmulator;
        if (!emulator || !this.model.state.emulatorRunning || this.pressStart.has(button)) { return; }
        this.pressStart.set(button, { at: Date.now(), emulator });
        this.update();
        void this.service.emulatorControl({ kind: 'button', button, action: 'down' }, emulator)
            .then(r => r.diagnostics.forEach(d => void this.messages.error(d.message)), e => void this.messages.error(String(e)));
    }
    protected pressUp(button: WatchButton): void {
        const press = this.pressStart.get(button);
        if (!press) { return; }
        this.pressStart.delete(button);
        const held = Date.now() - press.at, label = WATCH_BUTTON_LABELS[button];
        void this.control(this.busyKey(`button-${button}`, press.emulator), () => this.service.emulatorControl({ kind: 'button', button, action: 'up' }, press.emulator),
            held >= LONG_PRESS_MS ? `Held ${label} (${(held / 1000).toFixed(1)} s)` : `Press ${label}`, press.emulator);
    }
    protected releaseAll(): void {
        for (const button of [...this.pressStart.keys()]) { this.pressUp(button); }
    }

    /** A hitbox over the physical button in the artwork; `k` is CSS px per image px, origin the casing's corner. */
    protected hwButton(button: WatchButton, label: string, k: number, bezel: Bezel): React.ReactNode {
        const running = this.model.state.emulatorRunning;
        const r = bezel.buttons[button];
        const width = r.width * k, height = r.height * k;
        // Comfortable target: at least 24 px wide, without enlarging the visible highlight.
        const padX = Math.max(3, (24 - width) / 2), padY = 2;
        const cls = `pebble-hw-button${this.pressStart.has(button) ? ' pressing' : ''}${this.busy.has(this.busyKey(`button-${button}`)) ? ' sending' : ''}`;
        return <button key={button} className={cls} data-button={button} disabled={!running}
            title={running ? `${label}, key ${WATCH_BUTTON_KEYS[button][1]} (hold to keep it pressed)` : `${label}: start the emulator first`} aria-label={`${label} button`}
            style={{
                left: (r.cx - bezel.casing[0]) * k - width / 2 - padX, top: (r.cy - bezel.casing[1]) * k - height / 2 - padY,
                width: width + 2 * padX, height: height + 2 * padY, padding: `${padY}px ${padX}px`, rotate: r.rotate ? `${r.rotate}deg` : undefined,
            }}
            {...this.buttonEvents(button)}><span /></button>;
    }

    protected buttonEvents(button: WatchButton): React.HTMLAttributes<HTMLButtonElement> {
        return {
            onPointerDown: e => { if (e.button === 0) { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); this.pressDown(button); } },
            onPointerUp: () => this.pressUp(button),
            onPointerCancel: () => this.pressUp(button),
            onLostPointerCapture: () => this.pressUp(button),
            // A click moves the focus to the preview, which is not a release.
            onBlur: e => { if (!(e.relatedTarget as HTMLElement | null)?.classList.contains('pebble-emulator-preview')) { this.pressUp(button); } },
            onKeyDown: e => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); if (!e.repeat) { this.pressDown(button); } } },
            onKeyUp: e => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); this.pressUp(button); } },
        };
    }

    /**
     * A watch button for a watch shown without its bezel: on the same side and at the same height as on the bezel,
     * just outside the screen, with the key that presses it written on it. `k` is CSS px per image px.
     */
    protected bareButton(button: WatchButton, label: string, k: number, bezel: Bezel): React.ReactNode {
        const running = this.model.state.emulatorRunning;
        const r = bezel.buttons[button], d = bezel.display;
        const screenW = this.spec.width * this.displayScale;
        const width = 26, height = Math.max(28, r.height * k);
        const left = r.cx < d.cx ? -width - 6 : screenW + 6;
        const top = (r.cy - (d.cy - d.height / 2)) * k - height / 2;
        const [glyph, keys] = WATCH_BUTTON_KEYS[button];
        const cls = `pebble-hw-button pebble-key${this.pressStart.has(button) ? ' pressing' : ''}${this.busy.has(this.busyKey(`button-${button}`)) ? ' sending' : ''}`;
        return <button key={button} className={cls} data-button={button} disabled={!running} aria-keyshortcuts={keys}
            title={running ? `${label}, key ${keys} (hold to keep it pressed)` : `${label}: start the emulator first`} aria-label={`${label} button`}
            style={{ left, top, width, height, rotate: r.rotate ? `${r.rotate}deg` : undefined }}
            {...this.buttonEvents(button)}><span>{glyph}</span></button>;
    }

    /** Live only when the VNC connection belongs to the emulator shown now. */
    protected get live(): boolean {
        const { state } = this.model;
        return state.emulatorRunning && this.vncLive && this.vncId === state.activeEmulator;
    }

    /** The display connection gave up its retries while the emulator is still attached. */
    protected get displayLost(): boolean {
        const { state } = this.model;
        return state.emulatorRunning && !this.rfb && !this.retryTimer && !!this.display;
    }

    /** The runtime check found the runtime not ready (Pebble panel and Welcome show what to do). */
    protected get runtimeUnavailable(): boolean {
        return this.model.runtime?.ready === false && !this.model.state.emulatorRunning;
    }

    /** The status from the backend's state and the display connection; nothing is simulated. */
    protected get status(): { text: string; dot: '' | 'ok' | 'busy' | 'warn' | 'error'; detail?: string } {
        const { state } = this.model;
        const op = state.operation;
        // Run installs into its own running emulator of that platform, otherwise it starts one first (PebbleWorkflow.run).
        if (op === 'installing' && !state.emulatorRunning) { return { text: 'Starting…', dot: 'busy', detail: `Starting the ${state.platform ?? ''} emulator and installing` }; }
        if (op !== 'none') { return { text: `${op[0].toUpperCase()}${op.slice(1)}…`, dot: 'busy' }; }
        if (this.model.appSettingsOpening) { return { text: 'Opening settings…', dot: 'busy' }; }
        if (state.emulatorRunning) {
            if (this.live) { return { text: state.platform === this.model.selectedPlatform ? 'Running' : `Running · ${state.platform}`, dot: 'ok', detail: `Running: live display of the ${state.platform} emulator` }; }
            if (this.displayLost) { return { text: 'Display disconnected', dot: 'warn', detail: 'The emulator runs, but its display did not connect. Hide and show the panel to try again, or Stop and Run.' }; }
            return { text: 'Connecting…', dot: 'busy', detail: 'Connecting to the emulator display' };
        }
        if (this.runtimeUnavailable) {
            return { text: 'Runtime unavailable', dot: 'error', detail: this.model.runtime?.diagnostics.find(d => d.severity === 'error')?.message ?? 'The Pebble runtime is not ready. See the Pebble panel.' };
        }
        return { text: 'Not running', dot: '' };
    }

    /** Compatibility for the screen overlay: the status text only. */
    protected get statusText(): string { return this.status.text; }

    protected iconButton(icon: string, title: string, run: () => void, extra: React.ButtonHTMLAttributes<HTMLButtonElement> & { [data: `data-${string}`]: string } = {}, cls = ''): React.ReactNode {
        return <button className={`pebble-icon-button codicon codicon-${icon}${cls}`} title={title} aria-label={title.split(/[:(]/)[0].trim()} onClick={run} {...extra} />;
    }

    /**
     * The toolbar: which watch and its state, then the display scale, then the device actions. Run and
     * Stop stay in the main toolbar; Stop, Reset, plugin data and Display Scale are in the panel's
     * three-dot menu, which also holds what a narrow panel hides here (pebble.css).
     */
    protected renderHeader(): React.ReactNode {
        const { state, project, selectedPlatform } = this.model;
        const running = state.emulatorRunning;
        const idle = state.operation === 'none';
        const status = this.status;
        const shown = this.displayScale;
        const scaleName = this.scale === 'fit' ? `Fit (${percent(shown)})` : percent(shown);
        const zoomIn = this.zoomStep(1), zoomOut = this.zoomStep(-1);
        return <div className='pebble-emulator-header'>
            <div className='pebble-toolbar-group pebble-emulator-identity'>
                <button className='pebble-dropdown pebble-platform' title='Target watch platform for Run' aria-label={`Target watch platform: ${selectedPlatform ?? 'none'}`} aria-haspopup='menu'
                    disabled={!project || !idle} onClick={e => openToolbarMenu(this.menus, PEBBLE_PLATFORM_MENU, e.currentTarget)}>
                    <span className='pebble-ellipsis'>{selectedPlatform ?? 'Platform'}</span><span className='codicon codicon-chevron-down' />
                </button>
                <span className='pebble-status pebble-grow pebble-vnc-status' title={status.detail ?? status.text} role='status' data-state={status.dot || 'idle'}>
                    <span className={`pebble-dot ${status.dot}`} /><span className='pebble-ellipsis pebble-status-text'>{status.text}</span></span>
            </div>
            <div className='pebble-toolbar-group' data-group='display' role='group' aria-label={`Display scale: ${scaleName}`}>
                {this.iconButton('screen-full', `Fit to panel${this.scale === 'fit' ? ` (now ${percent(shown)})` : ''}`, () => this.setScale('fit'),
                    { 'aria-pressed': this.scale === 'fit', 'data-action': 'scale-fit' }, this.scale === 'fit' ? ' active' : '')}
                {this.iconButton('zoom-out', zoomOut ? `Zoom out to ${percent(zoomOut)}` : `Zoom out: smallest size (${percent(shown)})`, () => zoomOut && this.setScale(zoomOut), { disabled: !zoomOut, 'data-action': 'zoom-out' })}
                {this.iconButton('zoom-in', zoomIn ? `Zoom in to ${percent(zoomIn)}` : `Zoom in: largest size (${percent(shown)})`, () => zoomIn && this.setScale(zoomIn), { disabled: !zoomIn, 'data-action': 'zoom-in' })}
                {this.iconButton('watch', this.bezels ? 'Hide the watch bezel' : 'Show the watch bezel', () => this.setBezels(!this.bezels),
                    { 'aria-pressed': this.bezels, 'data-action': 'bezels' }, this.bezels ? ' active' : '')}
            </div>
            <div className='pebble-toolbar-group' data-group='device' role='group' aria-label='Device actions'>
                {this.iconButton('device-camera', running ? state.device?.unavailable.screenshot ?? 'Take screenshot (saved in screenshots/)' : 'Take screenshot: start the emulator first',
                    () => this.commands.executeCommand('pebble.screenshot'), { disabled: !running || !!state.device?.unavailable.screenshot, 'data-command': 'pebble.screenshot' })}
                {this.renderRecord()}
                {this.iconButton('terminal', 'Show Pebble Logs', () => this.commands.executeCommand('pebble.showLogs'), { 'data-command': 'pebble.showLogs' })}
            </div>
        </div>;
    }

    /** Record, and while recording Stop with the time so far and the longest time. */
    protected renderRecord(): React.ReactNode {
        const { recording, elapsed, limit } = this.recorder;
        const command = { 'data-command': 'pebble.recordScreen' };
        const run = () => this.commands.executeCommand('pebble.recordScreen');
        if (!recording) {
            return this.iconButton('record', this.live ? `Record the screen as a GIF (up to ${limit}, saved in screenshots/)` : 'Record the screen: start the emulator first', run, { disabled: !this.canRecord, ...command });
        }
        return <button className='pebble-icon-button pebble-recording' title={`Stop recording and save the GIF (${elapsed} of at most ${limit})`} aria-label='Stop recording' onClick={run} {...command}>
            <span className='codicon codicon-debug-stop' /><span className='pebble-recording-time'>{elapsed}<span className='pebble-recording-limit'> / {limit}</span></span></button>;
    }

    protected renderWatch(): React.ReactNode {
        const spec = this.spec;
        const { bezel } = spec;
        const scale = this.displayScale;
        const k = spec.width * scale / bezel.display.width;
        const [left, top, right, bottom] = bezel.casing;
        const bare = !this.bezels;
        const screen = bare ? { left: 0, top: 0 } : { left: (bezel.display.cx - bezel.display.width / 2 - left) * k, top: (bezel.display.cy - bezel.display.height / 2 - top) * k };
        return <div className='pebble-stage' style={{ padding: `${STAGE_PADDING_Y}px ${STAGE_PADDING_X + (bare ? BARE_SIDE : 0)}px` }}>
            <div className={`pebble-watch ${spec.round ? 'round' : 'rect'}${bare ? ' bare' : ''}`} style={bare ? { width: spec.width * scale, height: spec.height * scale } : { width: (right - left) * k, height: (bottom - top) * k }} data-scale={scale} ref={e => { if (e) { this.applyScale(); } }}
                role='group' aria-label={`${spec.model} (${spec.id}), ${spec.width}×${spec.height}${spec.round ? ' round' : ''}${spec.color ? ' colour' : ' black and white'}`}
                title={this.model.state.emulatorRunning ? WATCH_KEYS_HINT : undefined}>
                {!bare && <div className={`pebble-bezel pebble-bezel-${bezel.asset}`} style={{
                    inset: -EDGE * k, backgroundSize: `${bezel.width * k}px ${bezel.height * k}px`, backgroundPosition: `${(EDGE - left) * k}px ${(EDGE - top) * k}px`,
                }} />}
                <div className='pebble-screen' style={{ ...screen, width: spec.width * scale, height: spec.height * scale }}>
                    <div className='pebble-vnc' ref={this.setDisplay} />
                    {spec.touch && this.live && <div className='pebble-touch' title='Touch screen' aria-hidden='true'
                        onPointerDown={e => { if (e.button === 0) { e.currentTarget.setPointerCapture(e.pointerId); this.touch(e, true); } }}
                        onPointerMove={e => { if (this.touching) { this.touch(e, true); } }}
                        onPointerUp={e => { if (this.touching) { this.touch(e, false); } }}
                        onPointerCancel={e => { if (this.touching) { this.touch(e, false); } }} />}
                    {!this.live && <div className='pebble-screen-overlay' data-state={this.status.dot || 'idle'}><span className='pebble-screen-model'>{spec.model}</span>
                        <span>{this.model.state.operation !== 'none' || this.model.state.emulatorRunning || this.runtimeUnavailable ? this.statusText : `${spec.width}×${spec.height}`}</span>
                        {this.model.project && !this.model.state.emulatorRunning && this.model.state.operation === 'none' && <button className='theia-button secondary pebble-run-button' data-command='pebble.run'
                            title={this.model.project.projectType === 'package' ? PACKAGE_RUN_MESSAGE : `Run in the emulator (${spec.id})`}
                            disabled={this.model.state.operation !== 'none' || this.model.project.projectType === 'package'} onClick={() => this.commands.executeCommand('pebble.run')}><span className='codicon codicon-play' />Run</button>}
                        {!this.model.project && !this.model.state.emulatorRunning && <span className='pebble-emulator-empty'>Open a Pebble project to run it here.</span>}</div>}
                </div>
                {(['back', 'up', 'select', 'down'] as const).map(b => bare ? this.bareButton(b, WATCH_BUTTON_LABELS[b], k, bezel) : this.hwButton(b, WATCH_BUTTON_LABELS[b], k, bezel))}
            </div>
        </div>;
    }

    /** Below the preview, at a fixed height: the keyboard tip while it applies, and App / Watchface Settings unless the controls column beside the watch has it. */
    protected renderFooter(settings: boolean): React.ReactNode {
        const keys = this.keyboardActive && this.model.state.emulatorRunning;
        return <div className='pebble-preview-footer' style={{ height: FOOTER_HEIGHT }}>
            <span className='pebble-keyboard-tip' role='status' title={keys ? WATCH_KEYS_HINT : undefined}>
                {keys && <><span className='codicon codicon-keyboard' /><span className='pebble-ellipsis'>Keyboard navigation is active</span></>}</span>
            {settings && this.renderAppSettings()}
        </div>;
    }

    protected renderAppSettings(): React.ReactNode {
        const why = this.model.appSettingsUnavailable;
        return <button className={`theia-button secondary pebble-app-settings${why ? ' unavailable' : ''}`} data-command='pebble.appSettings'
            title={why ? `App / Watchface Settings: ${why}` : 'App / Watchface Settings'} disabled={this.model.appSettingsOpening}
            onClick={() => this.commands.executeCommand('pebble.appSettings')}><span className='codicon codicon-gear' />App settings</button>;
    }

    protected field(k: keyof PebbleEmulatorWidget['form']) {
        return {
            value: String(this.form[k]),
            onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
                (this.form as Record<string, unknown>)[k] = e.target.type === 'checkbox' ? (e.target as HTMLInputElement).checked : e.target.value;
                this.update();
            },
        };
    }

    /** `disabled` and the reason for a control: no emulator, not available on it now, or still being sent. */
    protected gate(kind: EmulatorControl['kind'] | 'dataLogDownload', key: string, title?: string): { disabled: boolean; title?: string } {
        const { emulatorRunning, device } = this.model.state;
        const reason = !emulatorRunning ? 'Start the emulator first.'
            : this.installingShown ? 'Wait until the app is installed.' : device?.unavailable[kind];
        return { disabled: !!reason || this.busy.has(this.busyKey(key)), title: reason ?? title };
    }

    /** A Run or Restart is installing into the emulator shown (controls for others still work). */
    protected get installingShown(): boolean {
        const { state } = this.model;
        return state.operation === 'installing' && (!state.emulatorRunning || !!state.emulators?.find(e => e.id === state.activeEmulator)?.installing);
    }

    /** The running emulators and one that is starting: when there is any. */
    protected get showDevices(): boolean {
        const { state } = this.model;
        return (state.emulators?.length ?? 0) > 0 || (state.operation === 'installing' && !!state.platform);
    }

    protected async emulatorAction(action: () => Promise<OperationResult>): Promise<void> {
        try {
            const r = await action();
            r.diagnostics.forEach(d => d.severity === 'error' ? this.messages.error(`${d.message}${d.action ? ' ' + d.action : ''}`) : this.messages.warn(d.message));
        } catch (e) {
            void this.messages.error(String(e));
        }
    }

    /**
     * One entry per running emulator, in platform order: selecting it shows that emulator here (it keeps
     * running, as do the others), × stops only it. + starts one of another platform beside them.
     */
    protected renderDevices(): React.ReactNode {
        const { state } = this.model;
        const list = state.emulators ?? [];
        const starting = state.operation === 'installing' && state.platform && !list.some(e => e.platform === state.platform) ? state.platform : undefined;
        return <div className='pebble-devices' style={{ height: DEVICES_HEIGHT }}>
            <div className='pebble-devices-list' role='tablist' aria-label='Running emulators'>
                {list.map(e => {
                    const active = e.id === state.activeEmulator;
                    const name = `${e.platform} (${PLATFORM_SPECS[e.platform].model})`;
                    return <div key={e.id} className={`pebble-device${active ? ' active' : ''}`} data-emulator={e.platform}>
                        <button role='tab' aria-selected={active} className='pebble-device-select' data-action='select-emulator'
                            title={`${name}, SDK ${e.sdk}${e.app ? `, ${e.app}` : ''}${e.installing ? ', installing' : ''}${active ? '' : '. Show it here; it keeps running.'}`}
                            onClick={() => !active && this.emulatorAction(() => this.service.selectEmulator(e.id))}>
                            <span className={`pebble-dot ${e.installing ? 'busy' : 'ok'}`} /><span className='pebble-ellipsis'>{e.platform}</span></button>
                        <button className='pebble-icon-button codicon codicon-close pebble-device-close' data-action='stop-emulator' title={`Stop the ${name} emulator`}
                            aria-label={`Stop the ${e.platform} emulator`} onClick={() => this.emulatorAction(() => this.service.stopEmulator(e.id))} />
                    </div>;
                })}
                {starting && <div className='pebble-device active' data-emulator={starting} role='tab' aria-selected={!state.emulatorRunning} title={`Starting the ${starting} (${PLATFORM_SPECS[starting].model}) emulator`}>
                    <span className='pebble-device-select'><span className='pebble-dot busy' /><span className='pebble-ellipsis'>{starting}</span></span></div>}
            </div>
            <span className='pebble-muted pebble-small pebble-devices-count'>{list.length} running</span>
            {this.iconButton('add', state.operation === 'none' ? 'Start another emulator' : 'Start another emulator: wait for the current operation',
                () => undefined, { disabled: state.operation !== 'none', 'aria-haspopup': 'menu', 'data-action': 'add-emulator',
                    onClick: e => openToolbarMenu(this.menus, PEBBLE_ADD_EMULATOR_MENU, e.currentTarget) })}
        </div>;
    }

    protected hint(text: string): React.ReactNode {
        return <p className='pebble-hint'><span className='codicon codicon-info' />{text}</p>;
    }

    /**
     * A collapsible group of controls. Its header says what the watch has now, so a closed group still
     * shows it; `footer` holds the group's Apply (and links), under the last row. A closed group keeps its
     * rows in the page, hidden, with what was typed in them.
     */
    protected group(id: string, title: string, summary: React.ReactNode, body: React.ReactNode, footer?: React.ReactNode): React.ReactNode {
        const open = this.openGroups.has(id);
        return <section className={`pebble-group${open ? ' open' : ''}`} data-group={id} key={id}>
            <button className='pebble-group-head' aria-expanded={open} aria-controls={`pebble-group-${id}`}
                onClick={() => { if (open) { this.openGroups.delete(id); } else { this.openGroups.add(id); } this.update(); }}>
                <span className={`codicon codicon-chevron-${open ? 'down' : 'right'}`} /><span className='pebble-group-title'>{title}</span>
                <span className='pebble-group-summary pebble-ellipsis'>{summary}</span>
            </button>
            <div className='pebble-group-body' id={`pebble-group-${id}`} hidden={!open}>
                {body}
                {footer && <div className='pebble-group-foot'>{footer}</div>}
            </div>
        </section>;
    }

    protected renderDevice(): React.ReactNode {
        const { device, platform } = this.model.state;
        const frozen = !!platform && FROZEN_PLATFORMS.includes(platform);
        const battery = this.battery;
        // Not disabled while a value is on its way: the field keeps its focus, and the next value is queued.
        const gate = this.gate('battery', '', `${frozen ? 'This watch rounds the level to 10 %. ' : ''}${device?.battery ? '' : 'The watch does not report its level.'}`.trim() || undefined);
        const invalid = !!this.batteryDraft && !/^(100|\d{1,2})$/.test(battery.percent.trim());
        // The level the watch reports, else the one last applied here (some firmware does not report it).
        const known = device?.battery ?? this.sensorSent.battery;
        const power = !device ? 'No emulator' : `${known ? `${known.percent} % · ${known.charging ? 'charging' : 'not charging'}` : 'Level not set'} · phone ${device.phoneConnected ? 'connected' : 'disconnected'}`;
        return <>
            {this.group('power', 'Power', power, <>
                <div className='pebble-row'><span className='pebble-label'>Battery</span>
                    <span className='pebble-with-unit'><input className='theia-input pebble-battery' type='number' min={0} max={100} aria-label='Battery percent' aria-invalid={invalid} {...gate}
                        value={battery.percent} onChange={e => this.editBattery(e.target.value)}
                        onKeyDown={e => { if (e.key === 'Enter' && !invalid) { void this.commitBattery(); } else if (e.key === 'Escape') { this.discardBattery(); } }} /><span className='pebble-unit'>%</span></span>
                    <label className='pebble-check'><input type='checkbox' className='pebble-charging' checked={battery.charging} {...gate}
                        onChange={e => this.editBattery(battery.percent, e.target.checked)} />Charging</label>
                </div>
                <div className='pebble-row'><span className='pebble-label'>Phone</span>
                    <span className='pebble-segmented'>{([true, false] as const).map(c =>
                        <button key={String(c)} data-action={c ? 'bt-on' : 'bt-off'} className={(device?.phoneConnected ?? true) === c ? 'active' : ''} aria-pressed={(device?.phoneConnected ?? true) === c}
                            {...this.gate('bluetooth', 'bt')}
                            onClick={() => { if (device?.phoneConnected !== c) { void this.emu('bt', { kind: 'bluetooth', connected: c }, c ? 'Phone connected' : 'Phone disconnected'); } }}>{c ? 'Connected' : 'Disconnected'}</button>)}</span>
                </div>
                {device && !device.phoneConnected && this.hint(`The watch tells apps about a lost connection after about 25 seconds. ${frozen
                    ? 'Until you connect again, this emulator takes only button presses and shows no logs.' : 'On this emulator AppMessage and PebbleKit JS keep working.'}`)}
            </>, <button className='theia-button secondary pebble-apply' data-action='set-battery' {...gate} {...invalid ? { disabled: true, title: 'The level is a whole number from 0 to 100.' } : {}}
                onClick={() => this.commitBattery()}>Apply</button>)}
            {this.group('time', 'Time', device ? `${this.sensorSent.time ? `${this.sensorSent.time} · ` : ''}${device.timeFormat}` : 'No emulator', <>
                <div className='pebble-row'><span className='pebble-label'>Date, time</span>
                    <input className='theia-input pebble-grow pebble-datetime' type='datetime-local' step={1} aria-label='Watch date and time' {...this.field('datetime')} />
                </div>
                <div className='pebble-row'><span className='pebble-label'>Clock</span>
                    <span className='pebble-segmented'>{(['12h', '24h'] as const).map(f =>
                        <button key={f} data-action={f} className={(device?.timeFormat ?? '12h') === f ? 'active' : ''} aria-pressed={(device?.timeFormat ?? '12h') === f}
                            {...this.gate('timeFormat', 'fmt', 'A watchface that updates once a minute shows the change at the next minute')}
                            onClick={() => { if (device?.timeFormat !== f) { void this.emu('fmt', { kind: 'timeFormat', format: f }, `${f} clock`); } }}>{f}</button>)}</span>
                </div>
            </>, <>
                <button className='pebble-link-button' data-action='pc-time' {...this.gate('datetime', 'time', 'Use this PC’s date, time and time zone')}
                    onClick={() => this.sendTime()}>Use this PC’s time</button>
                <button className='theia-button secondary pebble-apply' data-action='set-time' {...this.gate('datetime', 'time')} {...this.form.datetime ? {} : { disabled: true, title: 'Choose a date and time.' }}
                    onClick={() => this.sendTime(this.form.datetime)}>Apply</button>
            </>)}
            {this.renderDisplay()}
            {this.renderHealth()}
        </>;
    }

    /** The timeline Quick View over the watchface, and the system text size. */
    protected renderDisplay(): React.ReactNode {
        const { device, platform } = this.model.state;
        // Until a value is set here the watch has its own defaults: Quick View hidden, medium text.
        const size = CONTENT_SIZES.find(([id]) => id === (device?.contentSize ?? 'medium'))?.[1];
        const summary = !device ? 'No emulator' : `Quick View ${device.quickView ? 'shown' : 'hidden'} · ${size} text`;
        return this.group('display', 'Display', summary, <>
            <div className='pebble-row'><span className='pebble-label'>Quick View</span>
                <span className='pebble-segmented'>{([true, false] as const).map(on =>
                    <button key={String(on)} data-action={on ? 'quick-view-on' : 'quick-view-off'} className={(device?.quickView ?? false) === on ? 'active' : ''} aria-pressed={(device?.quickView ?? false) === on}
                        {...this.gate('quickView', 'qv', 'The timeline Quick View over the watchface: the unobstructed area shrinks while it shows')}
                        onClick={() => this.emu('qv', { kind: 'quickView', on }, on ? 'Quick View shown' : 'Quick View hidden')}>{on ? 'Show' : 'Hide'}</button>)}</span>
            </div>
            <div className='pebble-row'><span className='pebble-label'>Text size</span>
                <span className='pebble-segmented'>{CONTENT_SIZES.filter(([size]) => !platform || contentSizeOffered(size, platform)).map(([size, label]) =>
                    <button key={size} data-action={`text-${size}`} className={(device?.contentSize ?? 'medium') === size ? 'active' : ''} aria-pressed={(device?.contentSize ?? 'medium') === size}
                        {...this.gate('contentSize', 'text', 'The watch’s text size, as in Settings > Display. Apps read it with preferred_content_size()')}
                        onClick={() => this.emu('text', { kind: 'contentSize', size }, `Text size ${label}`)}>{label}</button>)}</span>
            </div>
        </>);
    }

    /** Today's health totals, on the emulators whose firmware takes them. */
    protected renderHealth(): React.ReactNode {
        const spec = this.spec;
        const supported = HEALTH_PLATFORMS.includes(spec.id);
        const running = this.model.state.emulatorRunning;
        const sent = running ? this.model.state.device : undefined;
        const whole = (text: string, max: number) => /^\d+$/.test(text.trim()) && Number(text) <= max;
        const steps = Number(this.form.steps), sleep = Number(this.form.sleep), restful = Number(this.form.restful);
        const stepsOk = whole(this.form.steps, STEPS_MAX);
        const sleepOk = whole(this.form.sleep, SLEEP_MAX_MINUTES) && whole(this.form.restful, sleep);
        const off = { disabled: true, title: `The ${spec.model} emulator takes no health data.` };
        const gate = (kind: 'steps' | 'sleep' | 'distance' | 'calories' | 'activeTime') => supported ? this.gate(kind, kind) : off;
        const distance = Number(this.form.distance), active = Number(this.form.active), resting = Number(this.form.resting), activeTime = Number(this.form.activeTime);
        const distanceOk = whole(this.form.distance, DISTANCE_MAX_METERS);
        const caloriesOk = whole(this.form.active, CALORIES_MAX) && whole(this.form.resting, CALORIES_MAX);
        const activeTimeOk = whole(this.form.activeTime, SLEEP_MAX_MINUTES);
        const valueInput = (field: 'distance' | 'active' | 'resting' | 'activeTime', kind: 'distance' | 'calories' | 'activeTime', max: number, label: string, unit: string, ok: boolean) =>
            <span className='pebble-with-unit'><input className={`theia-input pebble-battery pebble-${field}`} type='number' min={0} max={max} aria-label={label} aria-invalid={!ok} {...gate(kind)} {...this.field(field)} />
                <span className='pebble-unit'>{unit}</span></span>;
        const minutes = (field: 'sleep' | 'restful', label: string, unit: string) => <span className='pebble-with-unit'>
            <input className={`theia-input pebble-battery pebble-${field}`} type='number' min={0} max={SLEEP_MAX_MINUTES} aria-label={label} aria-invalid={!sleepOk} {...gate('sleep')} {...this.field(field)} />
            <span className='pebble-unit'>{unit}</span></span>;
        // Apply sends each total that differs from what this emulator last took, one command each.
        const changes: [string, EmulatorControl, string][] = [];
        if (sent?.steps !== steps) { changes.push(['steps', { kind: 'steps', count: steps }, `Steps ${steps}`]); }
        if (sent?.sleep?.minutes !== sleep || sent.sleep.restfulMinutes !== restful) { changes.push(['sleep', { kind: 'sleep', minutes: sleep, restfulMinutes: restful }, `Sleep ${sleep} min, ${restful} restful`]); }
        if (sent?.distance !== distance) { changes.push(['distance', { kind: 'distance', meters: distance }, `Distance ${distance} m`]); }
        if (sent?.calories?.active !== active || sent.calories.resting !== resting) { changes.push(['calories', { kind: 'calories', active, resting }, `Calories ${active} active, ${resting} resting`]); }
        if (sent?.activeMinutes !== activeTime) { changes.push(['activeTime', { kind: 'activeTime', minutes: activeTime }, `Active time ${activeTime} min`]); }
        const allOk = stepsOk && sleepOk && distanceOk && caloriesOk && activeTimeOk;
        const apply = async () => { for (const [key, control, label] of changes) { if (!await this.emu(key, control, label)) { return; } } };
        const summary = !supported ? 'Not on this emulator' : !sent ? 'No emulator' : [sent.steps !== undefined && `${sent.steps} steps`, sent.sleep && `${sent.sleep.minutes} min sleep`,
            sent.distance !== undefined && `${sent.distance} m`, sent.calories && `${sent.calories.active + sent.calories.resting} kcal`,
            sent.activeMinutes !== undefined && `${sent.activeMinutes} min active`].filter(Boolean).join(' · ') || 'Nothing sent';
        return this.group('health', 'Health today', summary, <>
            <div className='pebble-row'><span className='pebble-label'>Steps</span>
                <span className='pebble-with-unit'><input className='theia-input pebble-steps' type='number' min={0} max={STEPS_MAX} aria-label='Steps today' aria-invalid={!stepsOk} {...gate('steps')} {...this.field('steps')} /></span>
            </div>
            <div className='pebble-row'><span className='pebble-label'>Sleep</span>
                {minutes('sleep', 'Total sleep today in minutes', 'min')}
                {minutes('restful', 'Restful sleep today in minutes', 'restful')}
            </div>
            <div className='pebble-row'><span className='pebble-label'>Distance</span>
                {valueInput('distance', 'distance', DISTANCE_MAX_METERS, 'Distance today in meters', 'm', distanceOk)}
            </div>
            <div className='pebble-row'><span className='pebble-label'>Calories</span>
                {valueInput('active', 'calories', CALORIES_MAX, 'Active calories today in kcal', 'active', caloriesOk)}
                {valueInput('resting', 'calories', CALORIES_MAX, 'Resting calories today in kcal', 'resting', caloriesOk)}
            </div>
            <div className='pebble-row'><span className='pebble-label'>Active time</span>
                {valueInput('activeTime', 'activeTime', SLEEP_MAX_MINUTES, 'Active time today in minutes', 'min', activeTimeOk)}
            </div>
            {!supported && this.hint(`Health data works only on the ${HEALTH_PLATFORMS.map(p => PLATFORM_SPECS[p].model).join(', ')} (${HEALTH_PLATFORMS.join(', ')}) emulators.`)}
        </>, <button className='theia-button secondary pebble-apply' data-action='set-health' {...gate('steps')}
            {...!supported || (allOk && changes.length) ? {} : { disabled: true, title: !allOk ? `Steps 0 to ${STEPS_MAX}; sleep and active time at most ${SLEEP_MAX_MINUTES} min, restful sleep part of the total; distance 0 to ${DISTANCE_MAX_METERS} m; calories 0 to ${CALORIES_MAX} kcal.` : 'The emulator has these totals already.' }}
            onClick={apply}>Apply</button>);
    }

    /** The X/Y pad (drag or arrow keys), X, Y and Z fields and a Z slider. Every change is sent as it is made. */
    protected renderAccel(): React.ReactNode {
        const gate = this.gate('accel', '');
        const value = this.accel;
        const axisInput = (axis: Axis) => <input className='theia-input pebble-axis-value' type='number' min={-ACCEL_LIMIT} max={ACCEL_LIMIT} step={10} {...gate}
            aria-label={`Accelerometer ${axis.toUpperCase()} in milli-g`} data-axis={axis} value={this.accelText[axis] ?? String(value[axis])}
            onChange={e => { this.accelText[axis] = e.target.value; this.update(); }} onBlur={() => this.commitAccelText(axis)}
            onKeyDown={e => { if (e.key === 'Enter') { this.commitAccelText(axis); } else if (e.key === 'Escape') { delete this.accelText[axis]; this.update(); } }} />;
        const percentOf = (v: number) => `${50 + v / ACCEL_LIMIT * 50}%`;
        return <>
            <div className='pebble-row pebble-accel'><span className='pebble-label' title='Milli-g: 1000 is the pull of gravity. The watch keeps reporting the last position; flat, face up is 0, 0, -1000.'>Tilt</span>
                <div className='pebble-pad' role='application' tabIndex={gate.disabled ? -1 : 0} aria-disabled={gate.disabled} title={gate.title ?? 'Drag, or use the arrow keys (Shift for larger steps)'}
                    aria-label={`Accelerometer X and Y pad: X ${value.x}, Y ${value.y} milli-g. Arrow keys move, Home centres.`}
                    onPointerDown={e => {
                        if (gate.disabled || e.button !== 0) { return; }
                        e.preventDefault();
                        e.currentTarget.focus();
                        e.currentTarget.setPointerCapture(e.pointerId);
                        this.startPadDrag();
                        this.moveAccel(this.padPoint(e));
                    }}
                    onPointerMove={e => { if (this.padDrag) { this.moveAccel(this.padPoint(e)); } }}
                    onPointerUp={e => { if (this.padDrag) { this.moveAccel(this.padPoint(e)); this.endPadDrag(); } }}
                    onPointerCancel={() => this.cancelPadDrag()} onLostPointerCapture={() => this.endPadDrag()}
                    onKeyDown={e => { if (!gate.disabled) { this.padKey(e); } }}>
                    <span className='pebble-pad-name pebble-pad-y'>+Y</span><span className='pebble-pad-name pebble-pad-x'>+X</span>
                    <span className='pebble-pad-dot' style={{ left: percentOf(value.x), top: percentOf(-value.y) }} />
                </div>
                <div className='pebble-axes'>
                    {(['x', 'y'] as const).map(axis => <div key={axis} className='pebble-axis'><span className='pebble-unit'>{axis.toUpperCase()}</span>{axisInput(axis)}</div>)}
                    <div className='pebble-axis'><span className='pebble-unit'>Z</span>{axisInput('z')}</div>
                </div>
            </div>
        </>;
    }

    /** A heart rate reading is sent with Send; only the emery emulator takes one. */
    protected renderHeartRate(spec: PlatformSpec): React.ReactNode {
        const supported = HEART_RATE_PLATFORMS.includes(spec.id);
        const sent = this.model.state.emulatorRunning ? this.model.state.device?.heartRate : undefined;
        const qualityName = (q: string) => HEART_RATE_QUALITY_NAMES.find(n => n[0] === q)?.[1] ?? q;
        const bpm = Number(this.form.bpm);
        const valid = /^\d+$/.test(this.form.bpm.trim()) && bpm >= HEART_RATE_RANGE.min && bpm <= HEART_RATE_RANGE.max;
        const gate = supported ? this.gate('heartRate', 'heartRate') : { disabled: true, title: `The ${spec.model} emulator takes no heart rate.` };
        // Why this emulator takes no reading now (it is charging).
        const blocked = supported && this.model.state.emulatorRunning ? this.model.state.device?.unavailable.heartRate : undefined;
        const status = !supported ? 'Not available' : sent ? `Last sent: ${sent.bpm} BPM, ${qualityName(sent.quality).toLowerCase()}` : 'No reading sent';
        return this.group('heart-rate', 'Heart rate', status, <>
            <div className='pebble-row'><span className='pebble-label'>Reading</span>
                <span className='pebble-with-unit'><input className='theia-input pebble-battery pebble-bpm' type='number' min={HEART_RATE_RANGE.min} max={HEART_RATE_RANGE.max} aria-label='Beats per minute' aria-invalid={!valid} {...gate} {...this.field('bpm')} />
                    <span className='pebble-unit'>BPM</span></span>
                <select className='theia-select pebble-grow pebble-quality' aria-label='Heart rate signal quality' {...gate} {...this.field('quality')}>
                    {HEART_RATE_QUALITY_NAMES.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                </select>
            </div>
            {this.hint(blocked ? blocked : supported ? 'Apps get each reading as the raw heart rate. The filtered heart rate takes only Acceptable or better, when the watch next updates it. A reading cannot be taken back.'
                : `Heart rate simulation works only on the ${HEART_RATE_PLATFORMS.map(p => PLATFORM_SPECS[p].model).join(', ')} (${HEART_RATE_PLATFORMS.join(', ')}) emulator.`)}
        </>, <button className='theia-button secondary pebble-apply' data-action='heart-rate' {...gate} {...valid || gate.disabled ? {} : { disabled: true, title: `Heart rate must be ${HEART_RATE_RANGE.min} to ${HEART_RATE_RANGE.max} BPM.` }}
                onClick={() => this.emu('heartRate', { kind: 'heartRate', bpm, quality: this.form.quality as HeartRateQuality }, `Heart rate ${bpm} BPM, ${qualityName(this.form.quality).toLowerCase()}`)}>Send</button>);
    }

    protected renderSensors(spec: PlatformSpec): React.ReactNode {
        const noCompass = this.model.state.device?.unavailable.compass;
        const within = (text: string, limit: number) => text.trim() !== '' && Math.abs(Number(text)) <= limit;
        const headingOk = /^\d+$/.test(this.form.heading.trim()) && Number(this.form.heading) <= 359;
        const locationOk = within(this.form.latitude, 90) && within(this.form.longitude, 180);
        const a = this.accel;
        const compassSummary = !spec.compass ? `The ${spec.model} has no compass` : noCompass ? 'No readings on this emulator' : this.sensorSent.compass ?? 'Not set';
        return <>
            {spec.touch && this.hint(`The ${spec.model} has a touch screen: click or drag on the display.`)}
            {this.group('motion', 'Motion', `${a.x}, ${a.y}, ${a.z} milli-g`, <>
                {this.renderAccel()}
                <div className='pebble-row'><span className='pebble-label'>Tap</span>
                    <select className='theia-select pebble-grow' aria-label='Tap direction' {...this.field('tap')}>
                        {['x+', 'x-', 'y+', 'y-', 'z+', 'z-'].map(d => <option key={d} value={d}>{d}</option>)}
                    </select>
                    <button className='theia-button secondary pebble-apply' data-action='tap' {...this.gate('tap', 'tap')}
                        onClick={() => this.emu('tap', { kind: 'tap', direction: this.form.tap as 'x+' }, `Tap ${this.form.tap}`)}>Tap</button>
                </div>
                <div className='pebble-row'><span className='pebble-label'>Preset</span>
                    <select className='theia-select pebble-grow' aria-label='Accelerometer orientation' {...this.field('accel')}>
                        {['tilt-left', 'tilt-right', 'tilt-forward', 'tilt-back', 'gravity+x', 'gravity-x', 'gravity+y', 'gravity-y', 'gravity+z', 'gravity-z', 'none'].map(d => <option key={d} value={d}>{d}</option>)}
                    </select>
                    <button className='theia-button secondary pebble-apply' data-action='accel' {...this.gate('accel', 'accel')}
                        onClick={() => { this.accelText = {}; void this.emu('accel', { kind: 'accel', preset: this.form.accel as 'none' }, `Motion ${this.form.accel}`); }}>Apply</button>
                </div>
            </>, <button className='pebble-link-button' data-action='accel-reset' {...this.gate('accel', '', 'Flat, face up: 0, 0, -1000')}
                onClick={() => { this.accelText = {}; this.moveAccel(ACCEL_REST, true); }}>Reset orientation</button>)}
            {this.renderHeartRate(spec)}
            {this.group('compass', 'Compass', compassSummary, <>
                {spec.compass && <div className='pebble-row'><span className='pebble-label'>Heading</span>
                    <span className='pebble-with-unit'><input className='theia-input pebble-heading' type='number' min={0} max={359} aria-label='Compass heading in degrees' {...this.field('heading')} /><span className='pebble-unit'>°</span></span>
                    <label className='pebble-check'><input type='checkbox' checked={this.form.calibrated}
                        onChange={e => { this.form.calibrated = e.target.checked; this.update(); }} />Calibrated</label>
                </div>}
                {!spec.compass ? this.hint(`The ${spec.model} has no compass.`) : noCompass && this.hint(noCompass)}
            </>, spec.compass && <button className='theia-button secondary pebble-apply' data-action='set-compass' {...this.gate('compass', 'compass')} {...headingOk ? {} : { disabled: true, title: 'Heading must be a whole number from 0 to 359.' }}
                onClick={() => this.sendSensor('compass', { kind: 'compass', heading: Number(this.form.heading), calibrated: this.form.calibrated },
                    `${this.form.heading}°${this.form.calibrated ? ', calibrated' : ', not calibrated'}`)}>Apply</button>)}
            {this.group('location', 'Phone location', this.sensorSent.location ?? 'Not set', <>
                <div className='pebble-row'><span className='pebble-label'>Position</span>
                    <input className='theia-input pebble-grow' type='number' step='any' placeholder='Latitude' aria-label='Phone latitude' {...this.field('latitude')} />
                    <input className='theia-input pebble-grow' type='number' step='any' placeholder='Longitude' aria-label='Phone longitude' {...this.field('longitude')} />
                </div>
            </>, <button className='theia-button secondary pebble-apply' data-action='set-location' {...this.gate('location', 'location')} {...locationOk ? {} : { disabled: true, title: 'Latitude must be -90 to 90 and longitude -180 to 180.' }}
                onClick={() => this.sendSensor('location', { kind: 'location', latitude: Number(this.form.latitude), longitude: Number(this.form.longitude) },
                    `${this.form.latitude.trim()}, ${this.form.longitude.trim()}`)}>Apply</button>)}
            {this.renderVoice(spec)}
        </>;
    }

    /** Sets the watch's date and time (`local`, else this PC's), and keeps it for the Time group's summary. */
    protected async sendTime(local?: string): Promise<void> {
        const emulator = this.model.state.activeEmulator;
        const ok = await this.emu('time', local ? { kind: 'datetime', local } : { kind: 'datetime' }, local ? `Date and time ${local.replace('T', ' ')}` : 'This PC’s time');
        if (ok && emulator === this.model.state.activeEmulator) {
            const when = local ? new Date(local) : new Date();
            this.sensorSent.time = local ? `Set to ${when.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}` : 'This PC’s time';
            this.update();
        }
    }

    /** Sends a compass reading or the phone's location, and keeps it for the group's summary. */
    protected async sendSensor(kind: 'compass' | 'location', control: EmulatorControl, summary: string): Promise<void> {
        const emulator = this.model.state.activeEmulator;
        if (await this.emu(kind, control, kind === 'compass' ? `Compass ${summary}` : 'Phone location') && emulator === this.model.state.activeEmulator) {
            this.sensorSent[kind] = summary;
            this.update();
        }
    }

    /**
     * Dictation replies and the microphone (Voice). A reply is answered by `pebble transcribe`, which keeps
     * running until it is stopped or replaced; the microphone input by `pebble emu-mic`, until it ends.
     */
    protected renderVoice(spec: PlatformSpec): React.ReactNode {
        const { device, emulatorRunning, app } = this.model.state;
        const f = this.form;
        const live = emulatorRunning ? device : undefined;
        const text = f.dictText.trim();
        const dictOk = f.dictMode !== 'text' || (text !== '' && text.length <= DICTATION_TEXT_MAX && !text.includes('"'));
        const reply = live?.dictationReply;
        const errorName = (id: string) => DICTATION_ERRORS.find(e => e[0] === id)?.[1] ?? id;
        const setReply = () => this.emu('dictation', { kind: 'dictation', reply: f.dictMode === 'text' ? { text } : { error: f.dictMode as 'disabled' } },
            f.dictMode === 'text' ? 'Dictation reply' : `Dictation error ${errorName(f.dictMode)}`);
        const hz = Number(f.micHz), volume = Number(f.micVolume), duration = f.micDuration.trim() ? Number(f.micDuration) : undefined;
        const micOk = (f.micSource !== 'tone' || (hz >= MIC_TONE_RANGE.min && hz <= MIC_TONE_RANGE.max))
            && (f.micSource === 'file' ? !!f.micFile : volume >= 1 && volume <= 100)
            && (duration === undefined || (duration > 0 && duration <= MIC_DURATION_MAX));
        const input = f.micSource === 'tone' ? { source: 'tone' as const, hz, volume, duration }
            : f.micSource === 'noise' ? { source: 'noise' as const, volume, duration } : { source: 'file' as const, file: f.micFile, loop: f.micLoop, duration };
        const micGate = this.gate('mic', 'mic', 'Plays into the watch microphone (pebble emu-mic); the watch takes it while an app listens');
        const noApp = app ? undefined : { disabled: true, title: 'Run an app first: the permission is the running app’s.' };
        const permission = { grant: 'allowed', deny: 'denied', reset: 'the default (allowed)' } as const;
        const state = f.micPermission as keyof typeof permission;
        const micBlocked = emulatorRunning ? device?.unavailable.mic : MIC_PLATFORMS.includes(spec.id) ? undefined : `The ${spec.model} emulator has no microphone for apps.`;
        const answering = !reply ? 'Not answering' : reply.text !== undefined ? `Answering “${reply.text}”` : `Answering: ${errorName(reply.error)}`;
        const micState = `${live?.micPlaying ? `Playing ${live.micPlaying}` : 'Silent'}${live?.micPermission ? ` · ${permission[live.micPermission]}` : ''}`;
        return <>
            {this.group('dictation', 'Dictation', answering, <>
            <div className='pebble-row'><span className='pebble-label'>Reply</span>
                <select className='theia-select pebble-grow pebble-dict-mode' aria-label='Dictation reply' {...this.field('dictMode')}>
                    <option value='text'>Reply with text</option>
                    {DICTATION_ERRORS.map(([id, name]) => <option key={id} value={id}>Error: {name}</option>)}
                </select>
            </div>
            <div className='pebble-row'><span className='pebble-label' />
                {f.dictMode === 'text' ? <input className='theia-input pebble-grow pebble-dict-text' placeholder='Transcribed text' aria-label='Transcribed text' maxLength={DICTATION_TEXT_MAX}
                    aria-invalid={!dictOk} {...this.field('dictText')} onKeyDown={e => { if (e.key === 'Enter' && dictOk) { void setReply(); } }} />
                    : <span className='pebble-grow pebble-muted pebble-small'>Every dictation ends with this error.</span>}
            </div>
            </>, <>
                {reply && <button className='pebble-link-button' data-action='dictation-stop' {...this.gate('dictation', 'dictation', 'Stop answering: dictation then gets no reply')}
                    onClick={() => this.emu('dictation', { kind: 'dictation', reply: null }, 'Dictation reply off')}>Stop answering</button>}
                <button className='theia-button secondary pebble-apply' data-action='dictation' {...this.gate('dictation', 'dictation', 'Answers every dictation of the app with this, until stopped (pebble transcribe)')}
                    {...dictOk ? {} : { disabled: true, title: `The text is 1 to ${DICTATION_TEXT_MAX} characters, without double quotes.` }} onClick={setReply}>Apply</button>
            </>)}
            {this.group('microphone', 'Microphone', micState, <>
            <div className='pebble-row'><span className='pebble-label'>Source</span>
                <select className='theia-select pebble-grow pebble-mic-source' aria-label='Microphone input' {...this.field('micSource')}>
                    <option value='tone'>Tone</option><option value='noise'>White noise</option><option value='file'>WAV file</option>
                </select>
                {f.micSource === 'tone' && <span className='pebble-with-unit'><input className='theia-input pebble-battery pebble-mic-hz' type='number' min={MIC_TONE_RANGE.min} max={MIC_TONE_RANGE.max}
                    aria-label='Tone frequency in hertz' {...this.field('micHz')} /><span className='pebble-unit'>Hz</span></span>}
                {f.micSource === 'file' && <button className='pebble-link-button pebble-ellipsis pebble-mic-file' data-action='mic-file' title={f.micFile || 'Choose a WAV file'} onClick={() => this.chooseMicFile()}>
                    {f.micFile ? f.micFile.split('\\').pop() : 'Choose…'}</button>}
            </div>
            <div className='pebble-row'><span className='pebble-label' />
                {f.micSource === 'file' ? <label className='pebble-check' title='Repeat the file until stopped'><input type='checkbox' className='pebble-mic-loop' checked={f.micLoop}
                    onChange={e => { f.micLoop = e.target.checked; this.update(); }} />Loop</label>
                    : <span className='pebble-with-unit' title='Amplitude, in % of full scale'><input className='theia-input pebble-battery pebble-mic-volume' type='number' min={1} max={100} aria-label='Volume in percent' {...this.field('micVolume')} /><span className='pebble-unit'>%</span></span>}
                <span className='pebble-with-unit' title='Stop after this long; empty: until Stop, or the end of the file'><input className='theia-input pebble-battery pebble-mic-duration' type='number' min={0} max={MIC_DURATION_MAX} placeholder='∞'
                    aria-label='Duration in seconds' {...this.field('micDuration')} /><span className='pebble-unit'>s</span></span>
                {live?.micPlaying && <button className='pebble-link-button' data-action='mic-stop' {...this.gate('mic', 'mic')} onClick={() => this.emu('mic', { kind: 'mic', input: null }, 'Microphone off')}>Stop</button>}
                <button className='theia-button secondary pebble-apply' data-action='mic-play' {...micGate} {...micOk || micGate.disabled ? {} : { disabled: true, title: `A tone is ${MIC_TONE_RANGE.min} to ${MIC_TONE_RANGE.max} Hz, the volume 1 to 100 %, the duration up to ${MIC_DURATION_MAX} s.` }}
                    onClick={() => this.emu('mic', { kind: 'mic', input }, 'Microphone')}>Play</button>
            </div>
            <div className='pebble-row'><span className='pebble-label'>Permission</span>
                <select className='theia-select pebble-grow pebble-mic-permission' aria-label='Microphone permission of the running app' {...this.field('micPermission')}
                    title={live?.micPermission ? `Last set from here: ${permission[live.micPermission]}` : 'The emulator allows the microphone to apps that declare it'}>
                    <option value='grant'>Allowed</option><option value='deny'>Denied</option><option value='reset'>Default (allowed)</option>
                </select>
                <button className='theia-button secondary pebble-apply' data-action='mic-permission'
                    {...this.gate('micPermission', 'micPermission', 'The running app’s microphone permission, as its user would set it in the phone app (pebble emu-permission)')} {...noApp}
                    onClick={() => this.emu('micPermission', { kind: 'micPermission', state }, `Microphone ${permission[state]}`)}>Apply</button>
            </div>
            {this.hint(micBlocked ?? 'The watch takes microphone input only while an app captures or streams. The emulator allows the microphone to apps that declare WatchMicrophone.')}
            </>)}
        </>;
    }

    /** Chooses the WAV file the microphone plays. */
    protected async chooseMicFile(): Promise<void> {
        const file = await this.fileDialog.showOpenDialog({ title: 'Play into the watch microphone', openLabel: 'Choose', canSelectFiles: true, canSelectFolders: false, canSelectMany: false, filters: { 'WAV audio': ['wav'] } });
        if (!file) { return; }
        this.form.micFile = file.path.fsPath();
        this.update();
    }

    /** Lists the watch's data logging sessions, or downloads one into the project's data-logging folder. */
    protected renderDataLogging(): React.ReactNode {
        const { device, emulatorRunning, activeEmulator, app } = this.model.state;
        const sessions = emulatorRunning ? device?.dataLogs : undefined;
        const chosen = sessions?.find(s => String(s.id) === this.form.dataLog) ?? sessions?.[0];
        const project = this.model.projectUri;
        return this.group('data-logging', 'Data logging', !sessions ? 'Not listed' : `${sessions.length} session${sessions.length === 1 ? '' : 's'}`, <>
            <div className='pebble-row'><span className='pebble-label'>Session</span>
                <select className='theia-select pebble-grow pebble-data-log' aria-label='Data logging session' disabled={!sessions?.length} value={chosen ? String(chosen.id) : ''}
                    onChange={e => { this.form.dataLog = e.target.value; this.update(); }}>
                    {!sessions ? <option value=''>Not listed yet</option> : !sessions.length ? <option value=''>No sessions</option>
                        : sessions.map(s => <option key={s.id} value={String(s.id)}>Session {s.id}, tag {s.tag}{s.appUuid === app?.uuid ? `, ${app.name}` : ''}</option>)}
                </select>
                <button className='pebble-link-button' data-action='data-log-list' {...this.gate('dataLogging', 'dataLog', 'The app’s data logging sessions on the watch (pebble data-logging list)')}
                    onClick={() => this.emu('dataLog', { kind: 'dataLogging' }, 'Data logging list')}>List</button>
                <button className='theia-button secondary pebble-apply' data-action='data-log-download' {...this.gate('dataLogDownload', 'dataLog', 'Saves the session’s data in data-logging/ of the project (pebble data-logging download)')}
                    {...chosen && project ? {} : { disabled: true, title: project ? 'List the sessions first.' : 'Open a project first: the data is saved in it.' }}
                    onClick={async () => {
                        let uris: string[] | undefined;
                        const ok = await this.control(this.busyKey('dataLog', activeEmulator), async () => { const r = await this.service.downloadDataLog(project!, chosen!.id, activeEmulator); uris = r.fileUris; return r; }, `Session ${chosen!.id}`, activeEmulator);
                        if (ok && uris?.[0]) { void this.messages.info(`Session ${chosen!.id} saved: ${new URI(project!).relative(new URI(uris[0]))?.toString() ?? uris[0]}`); }
                    }}>Download</button>
            </div>
        </>);
    }

    /**
     * What the simulated phone sends: a notification, its own battery and network (the Phone plugin's data),
     * timeline pins and AppMessages for the running app.
     */
    protected renderPhone(): React.ReactNode {
        const { app, device } = this.model.state;
        const f = this.form;
        const list = (text: string) => text.split(',').map(t => t.trim()).filter(Boolean);
        const actions = list(f.noteActions);
        const noteOk = (f.noteTitle.trim() !== '' || f.noteBody.trim() !== '') && actions.length <= NOTIFICATION_ACTIONS_MAX;
        const reminders = list(f.pinReminders).map(Number);
        const pinOk = f.pinId.trim() !== '' && f.pinTitle.trim() !== '' && /^-?\d+$/.test(f.pinStarts.trim()) && reminders.length <= PIN_REMINDERS_MAX && reminders.every(m => Number.isInteger(m) && m >= 0);
        const noApp = app ? undefined : { disabled: true, title: 'Run an app first: pins and AppMessages go to the running app.' };
        const keys = Object.keys(device?.messageKeys ?? {});
        if (!f.msgKey.trim() && keys.length) { f.msgKey = keys[0]; }
        const phone = this.plugins.form('phone');
        const sendNote = async () => {
            const title = f.noteTitle.trim() || f.noteBody.trim();
            if (await this.emu('note', { kind: 'notification', title: f.noteTitle, body: f.noteBody, sender: f.noteSender, actions }, 'Notification')) { this.noteSent = `Sent “${title}”`; this.update(); }
        };
        const pins = device?.pins?.length;
        return <>
            {this.group('notification', 'Notification', this.noteSent ?? 'None sent', <>
            <div className='pebble-row'><span className='pebble-label'>Title</span>
                <input className='theia-input pebble-grow pebble-note-title' placeholder='Title' aria-label='Notification title' maxLength={64} {...this.field('noteTitle')} />
            </div>
            <div className='pebble-row'><span className='pebble-label'>Text</span>
                <input className='theia-input pebble-grow pebble-note-body' placeholder='Text' aria-label='Notification text' maxLength={512} {...this.field('noteBody')}
                    onKeyDown={e => { if (e.key === 'Enter' && noteOk) { void sendNote(); } }} />
            </div>
            <div className='pebble-row'><span className='pebble-label'>From</span>
                <input className='theia-input pebble-grow pebble-note-sender' placeholder='From' aria-label='Notification sender' maxLength={64} {...this.field('noteSender')} />
                <input className='theia-input pebble-grow pebble-note-actions' placeholder='Actions' aria-label={`Notification actions, comma-separated, up to ${NOTIFICATION_ACTIONS_MAX}`} aria-invalid={actions.length > NOTIFICATION_ACTIONS_MAX} {...this.field('noteActions')} />
            </div>
            </>, <>
                <button className='theia-button secondary pebble-apply' data-action='send-notification' {...this.gate('notification', 'note', 'Shows on the watch as from a phone app; actions are added to its menu after Dismiss')}
                    {...noteOk ? {} : { disabled: true, title: `A notification needs a title or a text, and at most ${NOTIFICATION_ACTIONS_MAX} actions.` }} onClick={sendNote}>Send</button>
            </>)}
            {phone && this.group('phone-data', 'Phone battery, network', phone.now, this.plugins.renderForm(phone, 'Now', 'The phone’s battery and network as apps read them from the Phone plugin. The watch’s own battery is in the Device tab.'))}
            {this.group('timeline', 'Timeline', pins ? `${pins} pin${pins === 1 ? '' : 's'} inserted` : 'No pins inserted', <>
            <div className='pebble-row'><span className='pebble-label'>Pin</span>
                <input className='theia-input pebble-grow pebble-pin-title' placeholder='Pin title' aria-label='Pin title' maxLength={64} {...this.field('pinTitle')} />
                <select className='theia-select pebble-pin-layout' aria-label='Pin layout' {...this.field('pinLayout')}>
                    {PIN_LAYOUTS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select>
            </div>
            <div className='pebble-row'><span className='pebble-label' />
                <input className='theia-input pebble-grow pebble-pin-body' placeholder='Text (optional)' aria-label='Pin text' maxLength={512} {...this.field('pinBody')} />
            </div>
            <div className='pebble-row'><span className='pebble-label' />
                <span className='pebble-with-unit' title='When the pin starts, from now (negative: in the past)'><span className='pebble-unit'>in</span>
                    <input className='theia-input pebble-battery pebble-pin-starts' type='number' aria-label='Pin starts in minutes from now' {...this.field('pinStarts')} /><span className='pebble-unit'>min</span></span>
                <label className='pebble-check' title='A notification when the pin arrives (createNotification)'><input type='checkbox' className='pebble-pin-notify' checked={f.pinNotify}
                    onChange={e => { f.pinNotify = e.target.checked; this.update(); }} />Notify</label>
            </div>
            <div className='pebble-row'><span className='pebble-label' />
                <span className='pebble-with-unit pebble-grow'><span className='pebble-unit'>Reminders</span>
                <input className='theia-input pebble-pin-reminders' placeholder='10, 5' aria-label={`Reminders, minutes before the pin, comma-separated, up to ${PIN_REMINDERS_MAX}`}
                    title={`Up to ${PIN_REMINDERS_MAX} reminders, in minutes before the pin. Set the watch's time in the Device tab to reach them.`} aria-invalid={reminders.length > PIN_REMINDERS_MAX} {...this.field('pinReminders')} /><span className='pebble-unit'>min before</span></span>
            </div>
            <div className='pebble-row'><span className='pebble-label' />
                <input className='theia-input pebble-grow pebble-pin-id' placeholder='Pin id' aria-label='Pin id' maxLength={64} {...this.field('pinId')} />
                <button className='pebble-link-button' data-action='insert-pin-file' {...this.gate('insertPin', 'pin', 'Insert a pin from a JSON file (the timeline pin format)')} {...noApp} onClick={() => this.insertPinFile()}>From file…</button>
                <button className='theia-button secondary pebble-apply' data-action='insert-pin' {...this.gate('insertPin', 'pin', 'Adds the pin to the running app’s timeline (pebble insert-pin); the same id replaces it')} {...noApp}
                    {...pinOk ? {} : { disabled: true, title: `A pin needs an id, a title, a start in whole minutes and up to ${PIN_REMINDERS_MAX} reminders.` }}
                    onClick={() => this.emu('pin', { kind: 'insertPin', form: { id: f.pinId.trim(), title: f.pinTitle, body: f.pinBody, layout: f.pinLayout as 'genericPin', startsIn: Number(f.pinStarts), duration: 0, notify: f.pinNotify, reminders } }, `Pin ${f.pinId.trim()}`)}>Insert</button>
            </div>
            <div className='pebble-row'><span className='pebble-label' />
                <input className='theia-input pebble-grow pebble-pin-delete' placeholder='Pin id to delete' aria-label='Id of the pin to delete' list='pebble-pin-ids' maxLength={64} {...this.field('pinDelete')} />
                <datalist id='pebble-pin-ids'>{device?.pins?.map(id => <option key={id} value={id} />)}</datalist>
                <button className='theia-button secondary pebble-apply' data-action='delete-pin' {...this.gate('deletePin', 'pin', 'Removes the pin from the timeline (pebble delete-pin)')} {...f.pinDelete.trim() ? {} : { disabled: true }}
                    onClick={() => this.emu('pin', { kind: 'deletePin', id: f.pinDelete.trim() }, `Delete pin ${f.pinDelete.trim()}`)}>Delete</button>
            </div>
            </>)}
            {this.group('app-message', 'AppMessage', app ? `To ${app.name}` : 'No app running', <>
            <div className='pebble-row'><span className='pebble-label'>Key</span>
                <input className='theia-input pebble-grow pebble-msg-key' placeholder='Key' aria-label='Message key: a name from the app, or a number' list='pebble-message-keys' {...this.field('msgKey')} />
                <datalist id='pebble-message-keys'>{keys.map(k => <option key={k} value={k} />)}</datalist>
                <select className='theia-select pebble-msg-type' aria-label='Value type' {...this.field('msgType')}>{APP_MESSAGE_TYPES.map(t => <option key={t} value={t}>{t}</option>)}</select>
            </div>
            <div className='pebble-row'><span className='pebble-label' />
                <input className='theia-input pebble-grow pebble-msg-value' placeholder={f.msgType === 'bytes' ? 'Hex, for example DEADBEEF' : 'Value'} aria-label='Value' {...this.field('msgValue')} />
                <button className='theia-button secondary pebble-apply' data-action='send-app-message' {...this.gate('appMessage', 'msg', 'Sends one value to the running app, as its phone side would (pebble send-app-message)')} {...noApp}
                    {...f.msgKey.trim() ? {} : { disabled: true, title: 'Choose a key.' }}
                    onClick={() => this.emu('msg', { kind: 'appMessage', entries: [{ key: f.msgKey.trim(), type: f.msgType as 'int', value: f.msgValue }] }, `AppMessage ${f.msgKey.trim()}`)}>Send</button>
            </div>
            {!app ? this.hint('AppMessages and pins go to the running app: run one first.') : !keys.length && this.hint('The app’s message keys are listed once it is built; numbers work too.')}
            </>)}
            {this.renderDataLogging()}
        </>;
    }

    /** Inserts a pin from a JSON file (the timeline pin format, with an id). */
    protected async insertPinFile(): Promise<void> {
        const file = await this.fileDialog.showOpenDialog({ title: 'Insert a timeline pin', openLabel: 'Insert', canSelectFiles: true, canSelectFolders: false, canSelectMany: false, filters: { 'Pin JSON': ['json'] } });
        if (!file) { return; }
        let json: string;
        try {
            json = (await this.files.read(file)).value;
        } catch (e) {
            void this.messages.error(`The pin file could not be read: ${(e as Error).message}`);
            return;
        }
        await this.emu('pin', { kind: 'insertPin', json }, `Pin from ${file.path.base}`);
    }

    protected selectTab(id: Tab, focus = false): void {
        this.tab = id;
        if (this.collapsed) { this.collapsed = false; }
        this.update();
        if (focus) { requestAnimationFrame(() => this.node.querySelector<HTMLElement>(`.pebble-tab[data-tab=${id}]`)?.focus()); }
    }

    /** Arrow keys, Home and End move between the tabs (WAI-ARIA tabs with automatic activation). */
    protected tabKey(e: React.KeyboardEvent, tabs: Tab[]): void {
        const i = tabs.indexOf(this.tab);
        const next = e.key === 'ArrowRight' ? tabs[(i + 1) % tabs.length] : e.key === 'ArrowLeft' ? tabs[(i + tabs.length - 1) % tabs.length]
            : e.key === 'Home' ? tabs[0] : e.key === 'End' ? tabs[tabs.length - 1] : undefined;
        if (next) { e.preventDefault(); this.selectTab(next, true); }
    }

    /** Run targets the platform selected in the toolbar, which may not be the emulator shown. */
    protected renderPending(pending: string): React.ReactNode {
        const { state } = this.model;
        const runs = state.emulators?.some(e => e.platform === pending);
        const text = runs ? `Run installs into ${pending} and shows it.` : `Run starts ${pending} beside it.`;
        return <div className='pebble-platform-pending' role='status' title={`The panel shows the running ${state.platform} emulator. ${text} ${state.platform} keeps running.`}>
            <span className='codicon codicon-info' /><span className='pebble-ellipsis'>Showing {state.platform}. {text}</span></div>;
    }

    /**
     * Two regions: the preview, which centers the watch and scrolls on its own, and the controls region
     * below it, which can be resized with the line above its tabs or collapsed to the tabs. Both only
     * change sizes; the watch, its display element and the emulator stay as they are.
     */
    protected render(): React.ReactNode {
        const { state } = this.model;
        const running = state.emulatorRunning;
        const spec = this.spec;
        const tabs: [Tab, string, string][] = [['device', 'Device', 'settings'], ['phone', 'Phone', 'device-mobile'], ['plugins', 'Plugins', 'plug'], ['sensors', 'Sensors', 'pulse']];
        const dock = this.dockHeight;
        // Side by side the controls cannot be collapsed: they take no room from the watch.
        const wide = this.wide, collapsed = this.collapsed && !wide;
        // The same elements in both layouts, so switching keeps the display connection and focus.
        return <div className={`pebble-emulator${wide ? ' wide' : ''}`}>
            <div className='pebble-emulator-body'>
                {this.renderHeader()}
                {this.showDevices && this.renderDevices()}
                {this.pendingPlatform && this.renderPending(this.pendingPlatform)}
                <div className='pebble-emulator-preview' role='group' aria-label='Watch and its buttons' aria-keyshortcuts='ArrowUp ArrowDown ArrowRight Enter ArrowLeft Backspace Escape'
                    tabIndex={running ? 0 : -1} onPointerDown={e => this.previewPointerDown(e)} onFocus={() => this.previewFocus()} onBlur={e => this.previewBlur(e)}
                    onKeyDown={e => this.watchKeyDown(e)} onKeyUp={e => this.watchKeyUp(e)}>{this.renderWatch()}</div>
                {this.renderFooter(!wide)}
            </div>
            <div className={`pebble-emulator-dock${collapsed ? ' collapsed' : ''}`} style={wide ? { width: this.sideWidth } : { height: dock }}>
                {!collapsed && !wide && <div className='pebble-dock-sash' role='separator' aria-orientation='horizontal' aria-label='Resize the emulator controls'
                    aria-valuenow={dock} aria-valuemin={MIN_CONTROLS_HEIGHT} tabIndex={0} title='Drag to resize the controls'
                    onPointerDown={this.sashDown} onPointerMove={this.sashMove} onPointerUp={this.sashUp} onPointerCancel={this.sashUp} onKeyDown={this.sashKey} />}
                <div className='pebble-dock-bar'>
                    <div className='pebble-tabs' role='tablist' aria-label='Emulator controls' onKeyDown={e => this.tabKey(e, tabs.map(t => t[0]))}>{tabs.map(([id, label, icon]) => {
                        const selected = this.tab === id && !collapsed;
                        return <button key={id} role='tab' id={`pebble-emulator-tab-${id}`} aria-selected={selected} aria-controls='pebble-emulator-controls' tabIndex={this.tab === id ? 0 : -1}
                            title={label} className={`pebble-tab${selected ? ' active' : ''}`} data-tab={id}
                            onClick={() => this.selectTab(id)}><span className={`codicon codicon-${icon}`} /><span className='pebble-tab-label'>{label}</span></button>;
                    })}</div>
                    {!wide && <button className={`pebble-icon-button codicon codicon-chevron-${collapsed ? 'up' : 'down'} pebble-dock-toggle`} data-action='collapse-controls'
                        title={collapsed ? 'Show the emulator controls' : 'Hide the emulator controls (more room for the watch)'} aria-label={collapsed ? 'Show the emulator controls' : 'Hide the emulator controls'}
                        aria-expanded={!collapsed} aria-controls='pebble-emulator-controls' onClick={() => this.setCollapsed(!collapsed)} />}
                </div>
                {!collapsed && <div className='pebble-panel pebble-controls' id='pebble-emulator-controls' role='tabpanel' aria-labelledby={`pebble-emulator-tab-${this.tab}`}>
                    {this.tab === 'device' && this.renderDevice()}
                    {this.tab === 'phone' && this.renderPhone()}
                    {this.tab === 'plugins' && this.plugins.render()}
                    {this.tab === 'sensors' && this.renderSensors(spec)}
                    <p className='pebble-muted pebble-small pebble-last-control' role='status'>{[...this.busy].some(k => k.startsWith(this.busyKey(''))) ? 'Working…' : this.lastResult || (!running && this.tab !== 'plugins' && 'These controls apply to a running emulator.')}</p>
                </div>}
                {wide && <div className='pebble-preview-footer pebble-dock-foot' style={{ height: FOOTER_HEIGHT }}>{this.renderAppSettings()}</div>}
            </div>
        </div>;
    }
}
