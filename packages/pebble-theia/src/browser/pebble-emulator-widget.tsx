import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { ContextMenuRenderer, Message, ReactWidget, StatefulWidget, Widget } from '@theia/core/lib/browser';
import { CommandService } from '@theia/core/lib/common/command';
import { MessageService } from '@theia/core/lib/common/message-service';
import URI from '@theia/core/lib/common/uri';
import * as React from '@theia/core/shared/react';
import { PACKAGE_RUN_MESSAGE } from '@pebble-workbench/core/lib/new-project';
import { contentSizeUnavailable, defaultContentSize, zoneOffset } from '@pebble-workbench/core/lib/device';
import * as situations from '@pebble-workbench/core/lib/situations';
import { undoDimming } from '@pebble-workbench/core/lib/backlight';
import { showRealColors } from '@pebble-workbench/core/lib/real-colors';
import { maskRound } from '@pebble-workbench/core/lib/screen-recording';
import { Fields, LiveValue, LiveValues, ReadFields, isWhole } from '@pebble-workbench/core/lib/live-values';
import { emulatorKind } from '@pebble-workbench/core/lib/notification-kinds';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { FileDialogService } from '@theia/filesystem/lib/browser/file-dialog/file-dialog-service';
import type RFB from '@novnc/novnc/lib/rfb.js';
import {
    ACCEL_LIMIT, ACCEL_REST, APP_MESSAGE_TYPES, DICTATION_ERRORS, DICTATION_TEXT_MAX, MIC_DURATION_MAX, MIC_PLATFORMS, MIC_TONE_RANGE, NOTIFICATION_ACTIONS_MAX, PIN_LAYOUTS, PIN_REMINDERS_MAX, CALORIES_MAX, CONTENT_SIZES, DISTANCE_MAX_METERS, EmulatorControl, FROZEN_PLATFORMS, HEALTH_PLATFORMS, contentSizeOffered, SLEEP_MAX_MINUTES, STEPS_MAX, HEART_RATE_PLATFORMS, HEART_RATE_RANGE, OperationResult, PebbleWorkbenchService, WatchButton
} from '../common/pebble-runtime-protocol.js';
import { Bezel, PLATFORM_SPECS, PlatformSpec } from '../common/platforms.js';
import { PebbleModel } from './pebble-model.js';
import { PebbleNotificationManager, about } from './pebble-notifications.js';
import { PebbleRecorder } from './pebble-recorder.js';
import { PEBBLE_EMULATOR_MENU, PEBBLE_EMULATOR_PICKER, PEBBLE_EMULATOR_ZOOM_MENU, openToolbarMenu } from './pebble-toolbar.js';
import { Choice, GroupExtras, PluginsView, SliderOptions, SwitchInput } from './pebble-plugins-view.js';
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
/** The groups that are closed at first. */
const CLOSED_GROUPS = ['dictation', 'microphone'];
/** 'fit', or CSS pixels per watch pixel as chosen with the zoom buttons or the Display Scale menu. */
export type Scale = 'fit' | number;
/** The largest manual size, CSS px per watch pixel; the smallest is MIN_SCALE. */
const MAX_SCALE = 3;
const percent = (scale: number) => `${Math.round(scale * 100)}%`;

/** Padding left and right of the casing in the stage, CSS px. */
const STAGE_PADDING_X = 8;
/** Padding above and below the casing, CSS px each. */
const STAGE_PADDING_Y = 16;
/** Height of the controls region below the watch until it is dragged, where the window is tall enough: shows the whole Device tab as it is at first, its tab strip, rows and result line (pebble.css), CSS px. */
const CONTROLS_HEIGHT = 502;
/** The controls region when collapsed: its tab strip only (pebble.css, `.pebble-dock-bar`). */
const DOCK_BAR_HEIGHT = 41;
/** The smallest controls region that can be dragged to, and the smallest preview it leaves. */
const MIN_CONTROLS_HEIGHT = 120;
const MIN_PREVIEW_HEIGHT = 140;
/** The toolbar: platform, status and actions (pebble.css). */
const ROW_HEIGHT = 41;
/** The line that says another platform is selected than the one running (pebble.css). */
const PENDING_HEIGHT = 26;
/** The smallest watch that Fit makes room for: one physical pixel per watch pixel at 150% display scaling. */
const MIN_SCALE = 2 / 3;
/** Room kept left and right of a watch shown without its bezel for the watch buttons, which stay where they are on the bezel (pebble.css). */
const BARE_SIDE = 36;
/** The strip below the preview for the keyboard tip. Always there, so the watch does not move. */
const FOOTER_HEIGHT = 24;
/** The controls column beside the watch: half the panel, within these bounds (the controls are centred at 528 px, pebble.css). */
const SIDE_MIN_WIDTH = 380;
const SIDE_MAX_WIDTH = 600;
/** The key that presses each watch button, for the hint on it. */
const WATCH_BUTTON_KEYS: Record<WatchButton, [string, string]> = { back: ['←', 'Left, Backspace or Esc'], up: ['↑', 'Up'], select: ['→', 'Right or Enter'], down: ['↓', 'Down'] };
/** Image pixels kept around the casing bounds for its soft edge. */
const EDGE = 4;

const offsetText = (minutes: number): string => `UTC${minutes < 0 ? '-' : '+'}${Math.floor(Math.abs(minutes) / 60)}${minutes % 60 ? `:${String(Math.abs(minutes) % 60).padStart(2, '0')}` : ''}`;
/** The time zones that the Time group offers, with their offset now. */
const timeZones = (now = Date.now()): [id: string, label: string][] => Intl.supportedValuesOf('timeZone').map(id => [id, `${id.replace(/_/g, ' ')} (${offsetText(zoneOffset(id, now))})`]);
const CALIBRATIONS = [['calibrated', 'Calibrated'], ['calibrating', 'Calibrating'], ['uncalibrated', 'Uncalibrated']] as const;
/** The compass point nearest to a heading. */
const pointOf = (heading: number): string => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(heading / 45) % 8];
/** The Clock's choice of a place that More has the list for. */
const OTHER = 'other';

/**
 * Emulator panel: the real QEMU framebuffer (noVNC, view-only, loopback websockify from
 * pebble-tool) inside the supplied bezel artwork of the selected watch, whose physical buttons are
 * the hitboxes. Values are sent as soon as they are finished (core's live-values.ts) and show what the backend
 * says the emulator has, not the last click; actions have their own button. The Plugins tab is pebble-plugins-view.
 * Several emulators can run; the picker in the toolbar selects the one shown (and controlled) without restarting any.
 */
@injectable()
export class PebbleEmulatorWidget extends ReactWidget implements StatefulWidget {
    static readonly ID = 'pebble-emulator';
    static readonly LABEL = 'Emulator';

    @inject(PebbleModel) protected readonly model!: PebbleModel;
    @inject(ContextMenuRenderer) protected readonly menus!: ContextMenuRenderer;
    @inject(PebbleWorkbenchService) protected readonly service!: PebbleWorkbenchService;
    @inject(CommandService) protected readonly commands!: CommandService;
    @inject(MessageService) protected readonly messages!: MessageService;
    @inject(PebbleNotificationManager) protected readonly notifications!: PebbleNotificationManager;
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
    /** Whether a colour watch is shown in the colours of a real screen (real-colors.ts). Off (the default): as the emulator draws it. */
    realColors = false;
    /** The recoloured copy of the watch screen, on top of noVNC's canvas, while there is one, and its next repaint. */
    protected colorsCanvas: HTMLCanvasElement | null = null;
    protected colorsFrame: number | undefined;
    /** The controls region (Device, Plugins, Sensors) below the watch: its height while expanded, and whether it is collapsed to its tab strip. */
    /** As dragged; undefined until then. */
    protected controlsHeight: number | undefined;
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
    /** The values that are sent without a button: edits and requests. */
    protected readonly values = new LiveValues(() => this.update());
    /** The closed groups of controls, in every tab (kept with the layout). */
    protected closedGroups = new Set<string>(CLOSED_GROUPS);
    /** The groups whose exact fields show ("More"). */
    protected readonly moreGroups = new Set<string>();
    /** Per emulator: the health situation that is being sent, one command after the other. */
    protected readonly healthPending = new Map<string, string>();
    /** Per emulator: what it last took of the values that the backend's device state does not have (some firmware does not report the battery there). */
    protected readonly taken = new Map<string, { compass?: Fields; location?: Fields; battery?: Fields; clock?: Fields }>();
    /** The notification last sent to the emulator shown, for its group's summary. */
    protected noteSent: string | undefined;
    /** Per emulator: the newest accelerometer position still to be sent or being sent; the backend's device.accel is the last one it took. */
    protected readonly accelPending = new Map<string, Accel>();
    protected readonly accelSending = new Set<string>();
    /** A drag on the X/Y pad, with the position it started from (restored when the drag is cancelled). */
    protected padDrag: { start: Accel } | undefined;
    /** Axis values typed but not sent yet. */
    protected accelText: Partial<Record<Axis, string>> = {};
    /** The active emulator at the last update; the last result belongs to it. */
    protected shownEmulator: string | undefined;
    /** The date field's first value. */
    protected readonly started = situations.localIn('');
    protected readonly zones = timeZones();
    protected form = {
        tap: 'x+', accel: 'tilt-left',
        noteTitle: 'Test notification', noteBody: 'Sent from Pebble Workbench', noteSender: 'Workbench', noteActions: 'Yes, No',
        pinId: 'test-pin-1', pinTitle: 'Test pin', pinBody: 'Inserted by Pebble Workbench', pinLayout: 'genericPin', pinStarts: '10', pinNotify: true, pinReminders: '5', pinOpen: false, pinArgument: '0', pinDelete: 'test-pin-1',
        msgKey: '', msgType: 'int', msgValue: '1',
        dictMode: 'text', dictText: 'Hello from Workbench', micSource: 'tone', micHz: '440', micVolume: '25', micDuration: '5', micLoop: false, micFile: '', dataLog: '',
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
            runtimeWhere: () => this.model.runtime?.where ?? 'in the Pebble runtime',
            group: (...args) => this.group(...args),
            values: this.values, field: (...args) => this.liveField(...args), toggle: (...args) => this.toggleValue(...args),
            choices: (...args) => this.choices(...args), sliderRow: (...args) => this.sliderRow(...args),
        });
        this.toDispose.push(this.model.onDidChange(() => {
            const shown = this.model.state.activeEmulator;
            const operation = this.model.state.operation;
            const finished = operation === 'none' && this.lastOperation !== 'none';
            this.lastOperation = operation;
            for (const id of this.taken.keys()) { if (!this.model.state.emulators?.some(e => e.id === id)) { this.taken.delete(id); } }
            // The last result belongs to the emulator it was sent to.
            if (shown !== this.shownEmulator) {
                // Buttons still held belong to the emulator that was shown, which keeps running.
                this.releaseAll();
                this.shownEmulator = shown; this.lastResult = ''; this.touching = false; this.values.discard(); this.noteSent = undefined;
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
    protected override onAfterShow(msg: Message): void { super.onAfterShow(msg); this.repaintColors(); }
    protected override onBeforeHide(msg: Message): void { this.releaseAll(); super.onBeforeHide(msg); }
    protected override onBeforeDetach(msg: Message): void { this.releaseAll(); this.disconnectVnc(); super.onBeforeDetach(msg); }
    protected override onResize(msg: Widget.ResizeMessage): void { super.onResize(msg); this.update(); }

    setScale(scale: Scale): void { this.scale = scale; this.update(); }
    setBezels(on: boolean): void { this.bezels = on; this.update(); }
    setRealColors(on: boolean): void { this.realColors = on; this.update(); }
    /** Whether the watch shown has a colour screen: Real Screen Colors is only for those. */
    get hasColor(): boolean { return this.spec.color; }

    /** Whether a size in the Zoom menu is the one chosen now (on a scaled display 2× can be reached by zooming, too). */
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
    zoomStep(direction: 1 | -1): number | undefined {
        const dpr = window.devicePixelRatio || 1;
        const now = this.displayScale * dpr;
        const min = Math.max(1, Math.ceil(MIN_SCALE * dpr - 0.001)), max = Math.round(MAX_SCALE * dpr);
        const next = direction > 0 ? Math.max(min, Math.floor(now + 0.001) + 1) : Math.min(max, Math.ceil(now - 0.001) - 1);
        return next >= min && next <= max ? next / dpr : undefined;
    }

    /** Display scale and the controls region are kept with the layout (Theia's layout restorer). */
    storeState(): object {
        return { scale: this.scale, bezels: this.bezels, realColors: this.realColors, controlsHeight: this.controlsHeight, collapsed: this.collapsed, tab: this.tab, closedGroups: [...this.closedGroups] };
    }
    restoreState(state: object): void {
        const s = state as Partial<{ scale: Scale; bezels: boolean; realColors: boolean; controlsHeight: number; collapsed: boolean; tab: Tab; closedGroups: unknown }>;
        if (s.scale === 'fit' || (typeof s.scale === 'number' && s.scale >= MIN_SCALE - 0.001 && s.scale <= MAX_SCALE + 0.5)) { this.scale = s.scale; }
        if (typeof s.controlsHeight === 'number' && s.controlsHeight >= MIN_CONTROLS_HEIGHT) { this.controlsHeight = Math.round(s.controlsHeight); }
        this.collapsed = s.collapsed === true;
        this.bezels = s.bezels !== false;
        this.realColors = s.realColors === true;
        if (s.tab === 'device' || s.tab === 'phone' || s.tab === 'plugins' || s.tab === 'sensors') { this.tab = s.tab; }
        if (Array.isArray(s.closedGroups)) { this.closedGroups = new Set(s.closedGroups.filter((g): g is string => typeof g === 'string')); }
        this.update();
    }

    /** The toolbar's height as rendered (it does not wrap), else its nominal height. */
    protected get headerHeight(): number {
        return this.node.querySelector<HTMLElement>('.pebble-emulator-header')?.offsetHeight || ROW_HEIGHT;
    }

    /** Height of the controls region until it is dragged: all of the Device tab, but the whole watch comes first (any platform's, so the line does not move with the platform). */
    protected get firstControlsHeight(): number {
        const dpr = window.devicePixelRatio || 1, scale = Math.ceil(MIN_SCALE * dpr - 0.001) / dpr;
        const watch = Math.max(...Object.values(PLATFORM_SPECS).map(({ width, bezel: { casing, display } }) => (casing[3] - casing[1]) * width / display.width)) * scale;
        return Math.min(CONTROLS_HEIGHT, Math.floor(this.node.clientHeight - this.headerHeight - watch - 2 * STAGE_PADDING_Y - FOOTER_HEIGHT));
    }

    /** Height of the controls region: its tab strip when collapsed, else the chosen height, but never so tall that the preview gets smaller than MIN_PREVIEW_HEIGHT. */
    protected get dockHeight(): number {
        if (this.wide) { return 0; }
        if (this.collapsed) { return DOCK_BAR_HEIGHT; }
        const room = this.node.clientHeight - this.headerHeight - MIN_PREVIEW_HEIGHT - FOOTER_HEIGHT;
        return Math.max(MIN_CONTROLS_HEIGHT, Math.min(this.controlsHeight ?? this.firstControlsHeight, room));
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
    get displayScale(): number {
        const dpr = window.devicePixelRatio || 1;
        if (this.scale !== 'fit') { return Math.max(1, Math.round(this.scale * dpr)) / dpr; }
        const { bezel, width, height } = this.spec;
        const [left, top, right, bottom] = bezel.casing;
        const perImagePx = bezel.display.width / width;
        const availW = Math.max(80, this.node.clientWidth - (this.wide ? this.sideWidth : 0) - 2 * STAGE_PADDING_X - 12 - (this.bezels ? 0 : 2 * BARE_SIDE));
        const availH = this.node.clientHeight - this.headerHeight - this.dockHeight - 2 * STAGE_PADDING_Y - FOOTER_HEIGHT - (this.pendingPlatform ? PENDING_HEIGHT : 0);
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
        // noVNC says nowhere that it has drawn: every update of the canvas ends with this call.
        const { _display: screen } = rfb, flip = screen.flip;
        screen.flip = (...args) => { flip.apply(screen, args); this.repaintColors(); };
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
        const rendering = Math.abs(physical - Math.round(physical)) < 0.01 ? 'pixelated' : 'auto';
        canvas.style.imageRendering = rendering;
        if (this.colorsCanvas) { this.colorsCanvas.style.imageRendering = rendering; }
        (this.display.firstElementChild as HTMLElement | null)?.style.setProperty('overflow', 'hidden');
    }

    /** The watch's pixels in noVNC's canvas (see GifEncoder for the format), without QEMU's border; undefined while there are none. */
    protected screenPixels({ width, height, vncInset: inset = 0 }: PlatformSpec): Uint32Array<ArrayBuffer> | undefined {
        const context = this.live ? this.display?.querySelector('canvas')?.getContext('2d') : undefined;
        if (!context || context.canvas.width < inset + width || context.canvas.height < inset + height) { return undefined; }
        return new Uint32Array(context.getImageData(inset, inset, width, height).data.buffer);
    }

    /**
     * Real Screen Colors: a second canvas covers noVNC's, which stays as it is because noVNC updates only parts of
     * it. It has the watch's native size and is painted at most once per frame, and only after noVNC has drawn or
     * the panel was shown again; a hidden window gets no frames.
     */
    protected readonly setColorsCanvas = (el: HTMLCanvasElement | null): void => {
        this.colorsCanvas = el;
        if (el) { this.paintColors(); }
    };
    protected repaintColors(): void {
        if (!this.colorsCanvas || !this.isVisible) { return; }
        this.colorsFrame ??= requestAnimationFrame(() => { this.colorsFrame = undefined; this.paintColors(); });
    }
    protected paintColors(): void {
        const { spec, colorsCanvas } = this, pixels = colorsCanvas && this.screenPixels(spec);
        if (!pixels) { return; }
        showRealColors(pixels, spec.id);
        colorsCanvas.getContext('2d')?.putImageData(new ImageData(new Uint8ClampedArray(pixels.buffer), spec.width, spec.height), 0, 0);
    }

    /** Whether the Record button and command do something: stop a recording, or start one of the live screen. */
    get canRecord(): boolean { return this.recorder.recording || (this.live && !!this.model.projectUri); }

    /**
     * Records the emulator shown now, or ends the recording. The pixels are those of the display's canvas without
     * QEMU's border and as bright as with the backlight on, so zoom and bezel play no part. Real Screen Colors counts as it is at each picture, so
     * switching it goes into the recording as it does into the panel. The recording ends with this display connection: when the
     * emulator stops, another one is shown or the panel closes.
     */
    toggleRecording(): void {
        if (this.recorder.recording) { void this.recorder.stop(); return; }
        const { model: { projectUri }, rfb, spec } = this, { id, width, height, round, color } = spec;
        if (!projectUri) { return; }
        this.recorder.start(projectUri, id, {
            width, height, grab: () => {
                const pixels = this.rfb === rfb ? this.screenPixels(spec) : undefined;
                if (!pixels) { return undefined; }
                undoDimming(pixels, id);
                if (color && this.realColors) { showRealColors(pixels, id); }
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
        const kind = emulatorKind(emulator, key.slice(key.indexOf(':') + 1));
        this.busy.add(key);
        this.update();
        try {
            const r = await control();
            if (r.ok) { this.notifications.clearKind(kind); }
            // Sent, not confirmed: the watch does not report these values back.
            report(r.ok ? `${label}: ${key.endsWith(':plugins') ? 'done' : 'sent'}${r.durationMs ? ` (${(r.durationMs / 1000).toFixed(1)} s)` : ''}` : `${label}: failed`);
            r.diagnostics.forEach(d => d.severity === 'error' ? this.messages.error(`${d.message}${d.action ? ' ' + d.action : ''}`, about(kind)) : this.messages.warn(d.message, about(kind)));
            return r.ok;
        } catch (e) {
            report(`${label}: failed`);
            void this.messages.error(`${label} failed: ${e}`, about(kind));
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

    /** The emulator shown, as the live values know it. */
    protected get shown(): string { return this.model.state.activeEmulator ?? ''; }

    /**
     * One field of a value that is sent without a button: when it is finished with Enter or by leaving it. The
     * fields of one value are in one element with `data-live`; moving between them is not leaving. Escape gives up
     * the edit. `valid` is about this field alone.
     */
    protected liveField(key: string, field: string, known: Fields, read: ReadFields, valid: (text: string) => boolean = () => true) {
        const emulator = this.shown, value = this.values.fields(emulator, key, known)[field] ?? '';
        return {
            value,
            'aria-invalid': this.values.editing(key) && value.trim() !== '' && !valid(value),
            onChange: (e: React.ChangeEvent<HTMLInputElement>) => this.values.edit(key, { [field]: e.target.value }),
            onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => {
                if (e.key === 'Enter') { this.finishValue(emulator, key, known, read, false); }
                if (e.key === 'Escape' && this.values.editing(key)) { e.stopPropagation(); this.values.discard(key); }
            },
            onBlur: (e: React.FocusEvent<HTMLInputElement>) => {
                // Another application came to the front: the field keeps the focus of this window.
                if (document.activeElement === e.currentTarget || e.currentTarget.closest('[data-live]')?.contains(e.relatedTarget)) { return; }
                this.finishValue(emulator, key, known, read, true);
            },
        };
    }

    /** Sends an edited value; an invalid one is not sent, and the result line says why. */
    protected finishValue(emulator: string, key: string, known: Fields, read: ReadFields, leaving: boolean): void {
        const reason = emulator === this.shown ? this.values.finish(emulator, key, known, read, leaving) : undefined;
        if (reason) { this.lastResult = reason; this.update(); }
    }

    /** A switch or a choice of a value: finished with the click. */
    protected toggleValue(key: string, change: Fields, known: Fields, read: ReadFields): void {
        this.values.edit(key, change);
        this.finishValue(this.shown, key, known, read, false);
    }

    /** One command as a live value of the emulator shown now; `take` keeps what it took where the backend does not. */
    protected liveControl(key: string, fields: Fields, c: EmulatorControl, label: string, take?: 'compass' | 'location' | 'battery' | 'clock'): LiveValue {
        const emulator = this.shown;
        return {
            fields, send: async () => {
                const ok = await this.control(this.busyKey(key, emulator), () => this.service.emulatorControl(c, emulator), label, emulator);
                if (ok && take) { this.taken.set(emulator, { ...this.taken.get(emulator), [take]: fields }); }
                return ok;
            },
        };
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
        const kind = emulatorKind(emulator, 'accel');
        let sent: Accel | undefined;
        try {
            for (let next = this.accelPending.get(emulator); next && next !== sent; next = this.accelPending.get(emulator)) {
                sent = next;
                const started = Date.now();
                const r = await this.service.emulatorControl({ kind: 'accel', ...sent }, emulator);
                if (emulator === this.model.state.activeEmulator) { this.lastResult = `Accelerometer ${sent.x}, ${sent.y}, ${sent.z}: ${r.ok ? 'sent' : 'failed'}`; }
                if (r.ok) { this.notifications.clearKind(kind); }
                if (!r.ok) {
                    r.diagnostics.forEach(d => this.messages.error(`${d.message}${d.action ? ' ' + d.action : ''}`, about(kind)));
                    this.endPadDrag();
                    break;
                }
                this.update();
                await new Promise(resolve => setTimeout(resolve, ACCEL_INTERVAL_MS - (Date.now() - started)));
            }
        } catch (e) {
            if (emulator === this.model.state.activeEmulator) { this.lastResult = 'Accelerometer: failed'; }
            this.endPadDrag();
            void this.messages.error(`Accelerometer failed: ${e}`, about(kind));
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
        const kind = emulatorKind(emulator, `press-${button}`);
        void this.service.emulatorControl({ kind: 'button', button, action: 'down' }, emulator)
            .then(r => {
                if (r.ok) { this.notifications.clearKind(kind); }
                r.diagnostics.forEach(d => void this.messages.error(d.message, about(kind)));
            }, e => void this.messages.error(String(e), about(kind)));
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
            if (this.live) { return { text: 'Running', dot: 'ok', detail: `Running: live display of the ${state.platform} emulator` }; }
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
     * The toolbar: which watch and its state, then zoom, record and screenshot, then the menu with everything
     * else. Run and Stop stay in the main toolbar. The watch menu has the running emulators, too.
     */
    protected renderHeader(): React.ReactNode {
        const { state, project, selectedPlatform } = this.model;
        const running = state.emulatorRunning;
        const status = this.status;
        const list = state.emulators ?? [];
        const platform = (running || state.operation === 'installing' ? state.platform : undefined) ?? selectedPlatform;
        const others = list.filter(e => e.id !== state.activeEmulator).length;
        const described = list.map(e => `${e.platform} (${PLATFORM_SPECS[e.platform].model}), SDK ${e.sdk}${e.app ? `, ${e.app}` : ''}${e.installing ? ', installing' : ''}`);
        const zoom = `Zoom: ${this.scale === 'fit' ? 'fit to panel, ' : ''}${percent(this.displayScale)}`;
        return <div className='pebble-emulator-header'>
            <div className='pebble-emulator-identity'>
                <button className='pebble-dropdown pebble-platform' data-action='pick-emulator' data-running={list.length} aria-haspopup='menu'
                    title={described.length ? `Running:\n${described.join('\n')}` : 'Target watch platform for Run'}
                    aria-label={`Watch platform: ${platform ?? 'none'}${list.length ? `, ${list.length} running` : ''}`}
                    disabled={!this.showDevices && (!project || state.operation !== 'none')} onClick={e => openToolbarMenu(this.menus, PEBBLE_EMULATOR_PICKER, e.currentTarget)}>
                    <span className='pebble-ellipsis'>{platform ?? 'Platform'}</span>{others > 0 && <span className='pebble-muted'>+{others}</span>}<span className='codicon codicon-chevron-down' />
                </button>
                <span className='pebble-status pebble-grow pebble-vnc-status' title={status.detail ?? status.text} role='status' data-state={status.dot || 'idle'}>
                    <span className={`pebble-dot ${status.dot}`} /><span className='pebble-ellipsis pebble-status-text'>{status.text}</span></span>
            </div>
            {this.iconButton('zoom-in', zoom, () => undefined, { 'aria-haspopup': 'menu', 'aria-label': zoom, 'data-action': 'zoom', onClick: e => openToolbarMenu(this.menus, PEBBLE_EMULATOR_ZOOM_MENU, e.currentTarget) })}
            {this.renderRecord()}
            {this.iconButton('device-camera', running ? state.device?.unavailable.screenshot ?? 'Take screenshot (saved in screenshots/)' : 'Take screenshot: start the emulator first',
                () => this.commands.executeCommand('pebble.screenshot'), { disabled: !running || !!state.device?.unavailable.screenshot, 'data-command': 'pebble.screenshot' })}
            {this.iconButton('ellipsis', 'More emulator actions', () => undefined, { id: 'pebble.emulator.menu', 'aria-haspopup': 'menu', onClick: e => openToolbarMenu(this.menus, PEBBLE_EMULATOR_MENU, e.currentTarget) })}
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
                    {this.realColors && spec.color && this.live && <canvas key={spec.id} className='pebble-real-colors' width={spec.width} height={spec.height} ref={this.setColorsCanvas} aria-hidden='true' />}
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

    /** Below the preview, at a fixed height: the keyboard tip while it applies. */
    protected renderFooter(): React.ReactNode {
        const keys = this.keyboardActive && this.model.state.emulatorRunning;
        return <div className='pebble-preview-footer' style={{ height: FOOTER_HEIGHT }}>
            <span className='pebble-keyboard-tip' role='status' title={keys ? WATCH_KEYS_HINT : undefined}>
                {keys && <><span className='codicon codicon-keyboard' /><span className='pebble-ellipsis'>Keyboard navigation is active</span></>}</span>
        </div>;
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

    /** Whether an emulator runs or is starting. */
    protected get showDevices(): boolean {
        const { state } = this.model;
        return (state.emulators?.length ?? 0) > 0 || (state.operation === 'installing' && !!state.platform);
    }

    protected hint(text: string): React.ReactNode {
        return <p className='pebble-hint'><span className='codicon codicon-info' />{text}</p>;
    }

    /**
     * A collapsible group of controls: a heading over its rows, or closed one line that says what the watch has now
     * (`openSummary` is what an open one still says). `more` holds its exact fields, which "More" unfolds under the
     * rows; `footer` its links. What is closed stays in the page, hidden, with what was typed in it.
     */
    protected group(id: string, title: string, summary: React.ReactNode, body: React.ReactNode, { more, footer, openSummary = summary }: GroupExtras = {}): React.ReactNode {
        const open = !this.closedGroups.has(id), unfolded = this.moreGroups.has(id);
        const flip = (set: Set<string>) => { if (!set.delete(id)) { set.add(id); } this.update(); };
        return <section className={`pebble-group${open ? ' open' : ''}`} data-group={id} key={id}>
            <div className='pebble-group-top'>
                <button className='pebble-group-head' aria-expanded={open} aria-controls={`pebble-group-${id}`} onClick={() => flip(this.closedGroups)}>
                    <span className={`codicon codicon-chevron-${open ? 'down' : 'right'}`} /><span className='pebble-group-title'>{title}</span>
                    <span className='pebble-group-summary pebble-ellipsis'>{open ? openSummary : summary}</span>
                </button>
                {open && more && <button className='pebble-link-button pebble-more' data-action={`more-${id}`} aria-expanded={unfolded} aria-controls={`pebble-more-${id}`} aria-label={`${unfolded ? 'Less' : 'More'}: ${title}`}
                    title={unfolded ? 'Hide the exact values' : 'Show the exact values'} onClick={() => flip(this.moreGroups)}>{unfolded ? 'Less' : 'More'}<span className={`codicon codicon-chevron-${unfolded ? 'down' : 'right'}`} /></button>}
            </div>
            <div className='pebble-group-body' id={`pebble-group-${id}`} hidden={!open}>
                {body}
                {more && <div className='pebble-group-more' id={`pebble-more-${id}`} hidden={!unfolded}>{more}</div>}
                {footer && <div className='pebble-group-foot'>{footer}</div>}
            </div>
        </section>;
    }

    /** A value that is on or off, as a row with a switch at its end. */
    protected switchRow(label: string, checked: boolean, change: (on: boolean) => void, input: SwitchInput): React.ReactNode {
        return <label className='pebble-switch pebble-row' title={input.title}><span>{label}</span>
            <input type='checkbox' role='switch' checked={checked} onChange={e => change(e.target.checked)} {...input} /></label>;
    }

    /** One row of choices, of which one may be active; without a label it fills the row. */
    protected choices(label: string | undefined, name: string, options: readonly Choice[], active: string | undefined, pick: (value: string) => void, gate: { disabled?: boolean; title?: string } = {}): React.ReactNode {
        return <div className='pebble-row'>{label && <span className='pebble-label'>{label}</span>}
            <span className='pebble-segmented' role='group' aria-label={name}>{options.map(o =>
                <button key={o.value} data-action={o.action} className={active === o.value ? 'active' : ''} aria-pressed={active === o.value} disabled={gate.disabled || !!o.unavailable} title={gate.disabled ? gate.title : o.unavailable ?? o.title ?? gate.title}
                    onClick={() => pick(o.value)}>{o.label}</button>)}</span>
        </div>;
    }

    /** Buttons that each do something at once, side by side. */
    protected actions(label: string | undefined, options: readonly { label: string; action: string; title?: string; run: () => unknown }[], gate: { disabled?: boolean; title?: string }): React.ReactNode {
        return <div className='pebble-row'>{label && <span className='pebble-label'>{label}</span>}
            {options.map(o => <button key={o.action} className='theia-button secondary pebble-grow pebble-situation' data-action={o.action} disabled={gate.disabled} title={gate.disabled ? gate.title : o.title ?? gate.title} onClick={o.run}>{o.label}</button>)}
        </div>;
    }

    /** A value with a slider, sent when it is let go; the text beside it says what it is. */
    protected sliderRow(key: string, field: string, known: Fields, read: ReadFields, { label, min, max, text, value, gate }: SliderOptions): React.ReactNode {
        const emulator = this.shown;
        return <div className='pebble-row' data-live={key}><span className='pebble-label'>{label}</span>
            <input className='pebble-grow pebble-battery-slider' type='range' min={min} max={max} aria-label={label} aria-valuetext={text} {...gate} {...this.liveField(key, field, known, read)} value={value} aria-invalid={undefined}
                // The release can be outside of the slider, and comes before its last input event.
                onPointerDown={() => window.addEventListener('pointerup', () => setTimeout(() => { if (emulator === this.shown) { this.finishValue(emulator, key, known, read, false); } }), { once: true })} />
            <span className='pebble-unit pebble-slider-text'>{text}</span>
        </div>;
    }

    /** A choice between a few values, sent with the click. The control stays enabled while a choice is on its way. */
    protected choice(label: string, key: string, options: readonly (readonly [value: string, label: string, action: string, unavailable?: string])[], known: Fields, fallback: string, gate: { disabled: boolean; title?: string }, read: ReadFields): React.ReactNode {
        return this.choices(label, label, options.map(([value, text, action, unavailable]) => ({ value, label: text, action, unavailable })), this.values.fields(this.shown, key, known).value || fallback, value => this.toggleValue(key, { value }, known, read), gate);
    }

    protected renderDevice(): React.ReactNode {
        return <>
            {this.renderPower()}
            {this.renderTime()}
            {this.renderDisplay()}
            {this.renderHealth()}
        </>;
    }

    /** The clock format, and the watch's time: a moment of the day in a place. */
    protected renderTime(): React.ReactNode {
        const { device } = this.model.state;
        const known: Fields = this.taken.get(this.shown)?.clock ?? { moment: 'now', zone: '', local: this.started };
        const now = this.values.fields(this.shown, 'clock', known), gate = this.gate('datetime', '');
        const city = (zone: string) => zone ? zone.split('/').pop()!.replace(/_/g, ' ') : 'this PC';
        const says = (f: Fields) => `${f.moment === 'now' ? 'Now' : situations.MOMENTS[f.moment] ? f.moment
            : new Date(f.local).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}, ${city(f.zone)}`;
        const read = (f: Fields) => {
            const local = f.moment === 'custom' ? f.local : situations.momentIn(f.moment, f.zone);
            return !local || Number.isNaN(Date.parse(local)) ? 'Time not sent: choose a date and a time.'
                : this.liveControl('clock', { ...f, local }, f.moment === 'now' && !f.zone ? { kind: 'datetime' } : { kind: 'datetime', local, ...f.zone ? { zone: f.zone } : {} }, `Time: ${says({ ...f, local })}`, 'clock');
        };
        // `at` makes each click count: 23:59 again is a new half minute until midnight.
        const pick = (change: Fields) => this.toggleValue('clock', { ...change, at: String(Date.now()) }, known, read);
        const places: Choice[] = [{ value: '', label: 'This PC', action: 'zone-pc' }, ...situations.ZONE_SITUATIONS.map(z => ({ value: z.zone, label: z.label, action: `zone-${z.id}` })), { value: OTHER, label: 'Other…', action: 'zone-other', title: 'Choose from all time zones' }];
        const other = () => { this.moreGroups.add('time'); this.update(); requestAnimationFrame(() => this.node.querySelector<HTMLElement>('.pebble-zone')?.focus()); };
        return this.group('time', 'Time', device ? says(known) : 'No emulator', <>
            {this.choice('Clock', 'fmt', (['12h', '24h'] as const).map(f => [f, f, f] as const), { value: device?.timeFormat ?? '' }, '12h',
                this.gate('timeFormat', '', 'A watchface that updates once a minute shows the change at the next minute'),
                f => this.liveControl('fmt', f, { kind: 'timeFormat', format: f.value as '12h' }, `${f.value} clock`))}
            {this.choices('Moment', 'Moment', [{ value: 'now', label: 'Now', action: 'moment-now', title: 'The time it is now' }, { value: '10:10', label: '10:10', action: 'moment-1010', title: '10:10 today' }, { value: '23:59', label: '23:59', action: 'moment-2359', title: 'Half a minute before the date changes' }],
                now.moment, moment => pick({ moment }), gate)}
            {this.choices('Place', 'Place', places, places.some(c => c.value === now.zone) ? now.zone : OTHER, zone => zone === OTHER ? other() : pick({ zone }), gate)}
        </>, { more: <div data-live='clock'>
            <div className='pebble-row'><span className='pebble-label'>Date, time</span>
                <input className='theia-input pebble-grow pebble-datetime' type='datetime-local' step={1} aria-label='Watch date and time' {...gate} title={gate.title ?? 'Sent with Enter or when you leave it.'} {...this.liveField('clock', 'local', known, read)}
                    onChange={e => this.values.edit('clock', { local: e.target.value, moment: 'custom' })} />
            </div>
            <div className='pebble-row'><span className='pebble-label'>Time zone</span>
                <select className='theia-select pebble-grow pebble-zone' aria-label='Watch time zone' {...gate} title={gate.title ?? 'The watch gets the offset of this zone; PebbleKit JS keeps this PC’s'} value={now.zone} onChange={e => pick({ zone: e.target.value })}>
                    <option value=''>{`This PC’s (${offsetText(-new Date().getTimezoneOffset())})`}</option>
                    {this.zones.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select>
            </div>
        </div> });
    }

    /** The battery (level and charging are one command) and the phone connection. */
    protected renderPower(): React.ReactNode {
        const { device, platform } = this.model.state;
        const frozen = !!platform && FROZEN_PLATFORMS.includes(platform);
        const known: Fields = device?.battery ? { percent: String(device.battery.percent), charging: String(device.battery.charging) } : this.taken.get(this.shown)?.battery ?? { percent: '', charging: 'false' };
        const unset = !this.values.base(this.shown, 'battery', known).percent;
        const now = this.values.fields(this.shown, 'battery', known), ok = isWhole(now.percent, 0, 100);
        const gate = this.gate('battery', '', `${frozen ? 'This watch rounds the level to 10 %. ' : ''}${device?.battery ? 'Sent when you let go, with Enter or when you leave it.' : 'The watch does not report its level.'}`);
        const read = (f: Fields) => {
            // Charging alone, before any level was set: a new emulator is full.
            const text = unset && !f.percent ? '100' : f.percent;
            return isWhole(text, 0, 100) ? this.liveControl('battery', { percent: String(Number(text)), charging: f.charging }, { kind: 'battery', percent: Number(text), charging: f.charging === 'true' },
                `Battery ${Number(text)}%${f.charging === 'true' ? ', charging' : ''}`, 'battery') : 'Battery not sent: enter a whole number from 0 to 100.';
        };
        const connected = { value: device ? String(device.phoneConnected) : '' };
        const phone = (this.values.fields(this.shown, 'bt', connected).value || 'true') === 'true';
        const summary = !device ? 'No emulator' : `${unset ? 'Level not set' : `${known.percent} % · ${known.charging === 'true' ? 'charging' : 'not charging'}`} · phone ${device.phoneConnected ? 'connected' : 'disconnected'}`;
        return this.group('power', 'Power', summary, <>
            {this.sliderRow('battery', 'percent', known, read, { label: 'Battery', min: 0, max: 100, value: ok ? now.percent : '100', text: unset && !now.percent ? 'Not set' : `${now.percent} %`, gate })}
            {this.switchRow('Charging', now.charging === 'true', on => this.toggleValue('battery', { charging: String(on) }, known, read), { className: 'pebble-charging', ...gate, title: gate.disabled ? gate.title : undefined })}
            {this.switchRow('Phone connected', phone, on => this.toggleValue('bt', { value: String(on) }, connected,
                f => this.liveControl('bt', f, { kind: 'bluetooth', connected: f.value === 'true' }, f.value === 'true' ? 'Phone connected' : 'Phone disconnected')), { 'data-action': 'phone-connected', ...this.gate('bluetooth', '') })}
            {device && !device.phoneConnected && this.hint(`The watch tells apps about a lost connection after about 25 seconds. ${frozen
                ? 'Until you connect again, this emulator takes only button presses and shows no logs.' : 'On this emulator AppMessage and PebbleKit JS keep working.'}`)}
        </>, { more: <div className='pebble-row' data-live='battery'><span className='pebble-label'>Exact level</span>
            <span className='pebble-with-unit'><input className='theia-input pebble-battery' type='number' min={0} max={100} placeholder='Not set' aria-label='Battery percent' {...gate} {...this.liveField('battery', 'percent', known, read, x => isWhole(x, 0, 100))} /><span className='pebble-unit'>%</span></span>
        </div> });
    }

    /** The timeline Quick View over the watchface, and the system text size. */
    protected renderDisplay(): React.ReactNode {
        const { device, platform } = this.model.state;
        // Until a value is set here the watch has its own defaults: Quick View hidden, and the text size of its model.
        const textSize = device?.contentSize ?? defaultContentSize(this.spec.id), size = CONTENT_SIZES.find(([id]) => id === textSize)?.[1];
        const summary = !device ? 'No emulator' : `Quick View ${device.quickView ? 'on' : 'off'} · ${size} text`;
        const quick = { value: device?.quickView === undefined ? '' : String(device.quickView) };
        return this.group('display', 'Display', summary, <>
            {this.switchRow('Quick View', this.values.fields(this.shown, 'qv', quick).value === 'true', on => this.toggleValue('qv', { value: String(on) }, quick,
                f => this.liveControl('qv', f, { kind: 'quickView', on: f.value === 'true' }, f.value === 'true' ? 'Quick View shown' : 'Quick View hidden')),
                { 'data-action': 'quick-view', ...this.gate('quickView', '', 'The timeline Quick View over the watchface: the unobstructed area shrinks while it shows') })}
            {this.choice('Text size', 'text', CONTENT_SIZES.filter(([id]) => !platform || contentSizeOffered(id, platform)).map(([id, label]) => [id, label, `text-${id}`, platform && contentSizeUnavailable(id, platform)] as const),
                { value: device?.contentSize ?? '' }, textSize, this.gate('contentSize', '', 'The watch’s text size, as in Settings > Display. Apps read it with preferred_content_size()'),
                f => this.liveControl('text', f, { kind: 'contentSize', size: f.value as 'medium' }, `Text size ${CONTENT_SIZES.find(([id]) => id === f.value)?.[1]}`))}
        </>, { openSummary: '' });
    }

    /** Today's health totals, on the emulators whose firmware takes them. Each row is one command. */
    protected renderHealth(): React.ReactNode {
        const spec = this.spec;
        const supported = HEALTH_PLATFORMS.includes(spec.id);
        const sent = this.model.state.emulatorRunning ? this.model.state.device : undefined;
        const text = (n: number | undefined) => n === undefined ? '' : String(n);
        type Kind = 'steps' | 'sleep' | 'distance' | 'calories' | 'activeTime';
        type Field = [name: string, label: string, unit: string, max: number];
        const row = (kind: Kind, label: string, known: Fields, fields: Field[], limits: string, command: (n: Record<string, number>) => EmulatorControl | string, says: (n: Record<string, number>) => string) => {
            const read = (f: Fields) => {
                // The second total of a row that was never set is 0.
                const values = Object.fromEntries(fields.map(([name]) => [name, fields.length > 1 && !known[name] && !f[name]?.trim() ? '0' : f[name]]));
                if (!fields.every(([name, , , max]) => isWhole(values[name], 0, max))) { return `${label} not sent: ${limits}.`; }
                const n = Object.fromEntries(fields.map(([name]) => [name, Number(values[name])])), c = command(n);
                return typeof c === 'string' ? `${label} not sent: ${c}.` : this.liveControl(kind, Object.fromEntries(fields.map(([name]) => [name, String(n[name])])), c, says(n));
            };
            const gate = supported ? this.gate(kind, '', `${limits[0].toUpperCase()}${limits.slice(1)}. Sent with Enter or when you leave it.`) : { disabled: true, title: `The ${spec.model} emulator takes no health data.` };
            return <div className='pebble-row' data-live={kind}><span className='pebble-label'>{label}</span>
                {fields.map(([name, aria, unit, max]) => <span key={name} className='pebble-with-unit'>
                    <input className={`theia-input pebble-${name}`} type='number' min={0} max={max} placeholder='Not set' aria-label={aria} {...gate} {...this.liveField(kind, name, known, read, t => isWhole(t, 0, max))} />
                    {unit && <span className='pebble-unit'>{unit}</span>}</span>)}
            </div>;
        };
        const summary = !supported ? 'Not on this emulator' : !sent ? 'No emulator' : [sent.steps !== undefined && `${sent.steps} steps`, sent.sleep && `${sent.sleep.minutes} min sleep`,
            sent.distance !== undefined && `${sent.distance} m`, sent.calories && `${sent.calories.active + sent.calories.resting} kcal`,
            sent.activeMinutes !== undefined && `${sent.activeMinutes} min active`].filter(Boolean).join(' · ') || 'Not set';
        const now = sent && { steps: sent.steps, sleep: sent.sleep?.minutes, restful: sent.sleep?.restfulMinutes, distance: sent.distance, active: sent.calories?.active, resting: sent.calories?.resting, activeTime: sent.activeMinutes };
        const active = this.healthPending.get(this.shown) ?? (now && situations.HEALTH_SITUATIONS.find(s => (Object.keys(now) as (keyof typeof now)[]).every(k => now[k] === s[k]))?.id);
        const gate = supported ? this.gate('steps', '') : { disabled: true, title: `The ${spec.model} emulator takes no health data.` };
        return this.group('health', 'Health today', summary, this.choices(undefined, 'Health today', situations.HEALTH_SITUATIONS.map(s => ({ value: s.id, label: s.label, action: `health-${s.id}` })), active, id => this.sendHealth(id), gate), { more: <>
            {row('steps', 'Steps', { steps: text(sent?.steps) }, [['steps', 'Steps today', '', STEPS_MAX]], `a whole number from 0 to ${STEPS_MAX}`,
                n => ({ kind: 'steps', count: n.steps }), n => `Steps ${n.steps}`)}
            {row('sleep', 'Sleep', { sleep: text(sent?.sleep?.minutes), restful: text(sent?.sleep?.restfulMinutes) },
                [['sleep', 'Total sleep today in minutes', 'min', SLEEP_MAX_MINUTES], ['restful', 'Restful sleep today in minutes', 'restful', SLEEP_MAX_MINUTES]], `at most ${SLEEP_MAX_MINUTES} minutes, restful sleep part of the total`,
                n => n.restful > n.sleep ? 'restful sleep is part of the total' : { kind: 'sleep', minutes: n.sleep, restfulMinutes: n.restful }, n => `Sleep ${n.sleep} min, ${n.restful} restful`)}
            {row('distance', 'Distance', { distance: text(sent?.distance) }, [['distance', 'Distance today in meters', 'm', DISTANCE_MAX_METERS]], `whole meters from 0 to ${DISTANCE_MAX_METERS}`,
                n => ({ kind: 'distance', meters: n.distance }), n => `Distance ${n.distance} m`)}
            {row('calories', 'Calories', { active: text(sent?.calories?.active), resting: text(sent?.calories?.resting) },
                [['active', 'Active calories today in kcal', 'active', CALORIES_MAX], ['resting', 'Resting calories today in kcal', 'resting', CALORIES_MAX]], `whole numbers from 0 to ${CALORIES_MAX} kcal`,
                n => ({ kind: 'calories', active: n.active, resting: n.resting }), n => `Calories ${n.active} active, ${n.resting} resting`)}
            {row('activeTime', 'Active time', { activeTime: text(sent?.activeMinutes) }, [['activeTime', 'Active time today in minutes', 'min', SLEEP_MAX_MINUTES]], `at most ${SLEEP_MAX_MINUTES} minutes`,
                n => ({ kind: 'activeTime', minutes: n.activeTime }), n => `Active time ${n.activeTime} min`)}
        </> });
    }

    /** Sends the totals of a health situation, one command after the other; a later choice takes over. */
    protected async sendHealth(id: string): Promise<void> {
        const emulator = this.shown, running = this.healthPending.has(emulator);
        this.healthPending.set(emulator, id);
        this.update();
        if (running) { return; }
        try {
            for (let done = ''; done !== this.healthPending.get(emulator);) {
                done = this.healthPending.get(emulator)!;
                const s = situations.HEALTH_SITUATIONS.find(h => h.id === done)!;
                const commands: EmulatorControl[] = [{ kind: 'steps', count: s.steps }, { kind: 'sleep', minutes: s.sleep, restfulMinutes: s.restful }, { kind: 'distance', meters: s.distance },
                    { kind: 'calories', active: s.active, resting: s.resting }, { kind: 'activeTime', minutes: s.activeTime }];
                for (const c of commands) {
                    if (this.healthPending.get(emulator) !== done) { break; }
                    if (!await this.control(this.busyKey('health', emulator), () => this.service.emulatorControl(c, emulator), s.label, emulator)) { return; }
                }
            }
        } finally { this.healthPending.delete(emulator); this.update(); }
    }

    /** The X/Y pad (drag or arrow keys), X, Y and Z fields and a Z slider. Every change is sent as it is made. */
    protected renderAccel(): React.ReactNode {
        const gate = this.gate('accel', '');
        const value = this.accel;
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
                    {(['x', 'y', 'z'] as const).map(axis => <span key={axis} className='pebble-unit'>{axis.toUpperCase()} {value[axis]}</span>)}
                    <button className='pebble-link-button' data-action='accel-reset' {...this.gate('accel', '', 'Flat, face up: 0, 0, -1000')}
                        onClick={() => { this.accelText = {}; this.moveAccel(ACCEL_REST, true); }}>Reset orientation</button>
                </div>
            </div>
        </>;
    }

    /** A heart rate reading (rate and signal quality are one command); only the emery emulator takes one. */
    protected renderHeartRate(spec: PlatformSpec): React.ReactNode {
        const supported = HEART_RATE_PLATFORMS.includes(spec.id);
        const sent = this.model.state.emulatorRunning ? this.model.state.device?.heartRate : undefined;
        const qualityName = (q: string) => HEART_RATE_QUALITY_NAMES.find(n => n[0] === q)?.[1] ?? q;
        const { min, max } = HEART_RATE_RANGE;
        const gate = supported ? this.gate('heartRate', '', `${min} to ${max} BPM. Sent with Enter or when you leave it.`) : { disabled: true, title: `The ${spec.model} emulator takes no heart rate.` };
        // Why this emulator takes no reading now (it is charging).
        const blocked = supported && this.model.state.emulatorRunning ? this.model.state.device?.unavailable.heartRate : undefined;
        const status = !supported ? 'Not on this emulator' : blocked ? 'Not while charging' : sent ? `${sent.bpm} BPM, ${qualityName(sent.quality).toLowerCase()}` : 'No reading sent';
        const known: Fields = { bpm: sent ? String(sent.bpm) : '', quality: sent?.quality ?? 'excellent' };
        // A quality chosen first waits for the rate.
        const read = (f: Fields) => !f.bpm.trim() && !known.bpm ? undefined : !isWhole(f.bpm, min, max) ? `Heart rate not sent: it must be ${min} to ${max} BPM.`
            : this.liveControl('heartRate', { bpm: String(Number(f.bpm)), quality: f.quality }, { kind: 'heartRate', bpm: Number(f.bpm), quality: f.quality as HeartRateQuality }, `Heart rate ${Number(f.bpm)} BPM, ${qualityName(f.quality).toLowerCase()}`);
        const now = this.values.fields(this.shown, 'heartRate', known);
        const active = situations.HEART_RATE_SITUATIONS.find(s => String(s.bpm) === now.bpm && s.quality === now.quality)?.id;
        return this.group('heart-rate', 'Heart rate', status, this.choices(undefined, 'Heart rate', situations.HEART_RATE_SITUATIONS.map(s => ({ value: s.id, label: s.label, action: `heart-${s.id}`, title: `${s.bpm} BPM, ${qualityName(s.quality).toLowerCase()}. Apps get it as the raw heart rate; the filtered one takes only Acceptable or better.` })), active,
            id => { const s = situations.HEART_RATE_SITUATIONS.find(h => h.id === id)!; this.toggleValue('heartRate', { bpm: String(s.bpm), quality: s.quality }, known, read); }, gate), { more:
            <div className='pebble-row' data-live='heartRate'><span className='pebble-label'>Reading</span>
                <span className='pebble-with-unit'><input className='theia-input pebble-bpm' type='number' min={min} max={max} placeholder='Not set' aria-label='Beats per minute' {...gate} {...this.liveField('heartRate', 'bpm', known, read, t => isWhole(t, min, max))} />
                    <span className='pebble-unit'>BPM</span></span>
                <select className='theia-select pebble-grow pebble-quality' aria-label='Heart rate signal quality' {...gate} value={this.values.fields(this.shown, 'heartRate', known).quality}
                    onChange={e => this.toggleValue('heartRate', { quality: e.target.value }, known, read)}>
                    {HEART_RATE_QUALITY_NAMES.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                </select>
            </div> });
    }

    protected renderSensors(spec: PlatformSpec): React.ReactNode {
        const a = this.accel, gate = this.gate('accel', '');
        const axisInput = (axis: Axis) => <input className='theia-input pebble-grow pebble-axis-value' type='number' min={-ACCEL_LIMIT} max={ACCEL_LIMIT} step={10} {...gate}
            aria-label={`Accelerometer ${axis.toUpperCase()} in milli-g`} data-axis={axis} value={this.accelText[axis] ?? String(a[axis])}
            onChange={e => { this.accelText[axis] = e.target.value; this.update(); }} onBlur={() => this.commitAccelText(axis)}
            onKeyDown={e => { if (e.key === 'Enter') { this.commitAccelText(axis); } else if (e.key === 'Escape') { delete this.accelText[axis]; this.update(); } }} />;
        const play = (preset: string) => { this.accelText = {}; void this.emu('accel', { kind: 'accel', preset: preset as 'none' }, `Motion ${preset}`); };
        const tap = (direction: string) => this.emu('tap', { kind: 'tap', direction: direction as 'x+' }, `Tap ${direction}`);
        return <>
            {spec.touch && this.model.state.emulatorRunning && this.hint(`The ${spec.model} has a touch screen: click or drag on the display.`)}
            {this.group('motion', 'Motion', `${a.x}, ${a.y}, ${a.z} milli-g`, <>
                {this.renderAccel()}
                {this.actions('Tap', (['x', 'y', 'z'] as const).map(axis => ({ label: axis.toUpperCase(), action: `tap-${axis}`, title: `A tap along ${axis.toUpperCase()}; the other direction is under More`, run: () => tap(`${axis}+`) })), this.gate('tap', 'tap'))}
                {this.actions('Tilt to', [['left', 'Left'], ['right', 'Right'], ['forward', 'Front'], ['back', 'Back']].map(([id, label]) => ({ label, action: `tilt-${id}`, run: () => play(`tilt-${id}`) })), this.gate('accel', 'accel', 'Plays this motion'))}
            </>, { more: <>
                <div className='pebble-row'><span className='pebble-label'>X, Y, Z</span>{(['x', 'y', 'z'] as const).map(axis => <React.Fragment key={axis}>{axisInput(axis)}</React.Fragment>)}</div>
                <div className='pebble-row'><span className='pebble-label'>Tap</span>
                    <select className='theia-select pebble-grow' aria-label='Tap direction' {...this.field('tap')}>
                        {['x+', 'x-', 'y+', 'y-', 'z+', 'z-'].map(d => <option key={d} value={d}>{d}</option>)}
                    </select>
                    <button className='theia-button secondary pebble-apply' data-action='tap' {...this.gate('tap', 'tap')} onClick={() => tap(this.form.tap)}>Tap</button>
                </div>
                <div className='pebble-row'><span className='pebble-label'>Preset</span>
                    <select className='theia-select pebble-grow' aria-label='Accelerometer orientation' {...this.field('accel')}>
                        {['tilt-left', 'tilt-right', 'tilt-forward', 'tilt-back', 'gravity+x', 'gravity-x', 'gravity+y', 'gravity-y', 'gravity+z', 'gravity-z', 'none'].map(d => <option key={d} value={d}>{d}</option>)}
                    </select>
                    <button className='theia-button secondary pebble-apply' data-action='accel' {...this.gate('accel', 'accel', 'Plays this motion')} onClick={() => play(this.form.accel)}>Play</button>
                </div>
            </> })}
            {this.renderHeartRate(spec)}
            {this.renderCompass(spec)}
            {this.renderLocation()}
            {this.renderVoice(spec)}
        </>;
    }

    protected renderCompass(spec: PlatformSpec): React.ReactNode {
        const noCompass = this.model.state.device?.unavailable.compass;
        const known = this.taken.get(this.shown)?.compass ?? { heading: '', calibration: 'calibrated' };
        // A calibration chosen first goes with north.
        const read = (f: Fields) => { const heading = f.heading.trim() || '0'; return !isWhole(heading, 0, 359) ? 'Compass not sent: the heading is a whole number from 0 to 359.'
            : this.liveControl('compass', { heading: String(Number(heading)), calibration: f.calibration }, { kind: 'compass', heading: Number(heading), calibration: f.calibration as 'calibrated' }, `Compass ${Number(heading)}°, ${f.calibration}`, 'compass'); };
        const gate = spec.compass ? this.gate('compass', '') : { disabled: true, title: `The ${spec.model} has no compass.` };
        const now = this.values.fields(this.shown, 'compass', known), ok = isWhole(now.heading, 0, 359);
        const summary = !spec.compass ? `The ${spec.model} has none` : noCompass ? 'Not on this emulator' : known.heading ? `${known.heading}°, ${known.calibration}` : 'Not set';
        return this.group('compass', 'Compass', summary, <>
            {this.sliderRow('compass', 'heading', known, read, { label: 'Heading', min: 0, max: 359, value: ok ? now.heading : '0', text: ok ? `${now.heading}° ${pointOf(Number(now.heading))}` : 'Not set', gate })}
            {this.choices('State', 'Compass calibration', CALIBRATIONS.map(([value, label]) => ({ value, label, action: `compass-${value}` })), now.calibration, calibration => this.toggleValue('compass', { calibration }, known, read), gate)}
        </>, { more: <div className='pebble-row' data-live='compass'><span className='pebble-label'>Exact</span>
            <span className='pebble-with-unit'><input className='theia-input pebble-heading' type='number' min={0} max={359} placeholder='Not set' aria-label='Compass heading in degrees' {...gate} {...this.liveField('compass', 'heading', known, read, x => isWhole(x, 0, 359))} /><span className='pebble-unit'>°</span></span>
        </div> });
    }

    protected renderLocation(): React.ReactNode {
        const known = this.taken.get(this.shown)?.location ?? { latitude: '', longitude: '' };
        const within = (text: string, limit: number) => text.trim() !== '' && Math.abs(Number(text)) <= limit;
        const now = this.values.fields(this.shown, 'location', known);
        const read = (f: Fields) => !f.latitude.trim() && !f.longitude.trim() ? this.liveControl('location', { latitude: '', longitude: '' }, { kind: 'location', latitude: null }, 'Automatic phone location', 'location')
            : within(f.latitude, 90) && within(f.longitude, 180)
            ? this.liveControl('location', { latitude: String(Number(f.latitude)), longitude: String(Number(f.longitude)) }, { kind: 'location', latitude: Number(f.latitude), longitude: Number(f.longitude) }, 'Phone location', 'location')
            // One of the two typed: it waits for the other.
            : !f.latitude.trim() && !known.latitude && within(f.longitude, 180) || !f.longitude.trim() && !known.longitude && within(f.latitude, 90) ? undefined
                : 'Location not sent: latitude must be -90 to 90 and longitude -180 to 180.';
        const gate = this.gate('location', '', 'Latitude -90 to 90, longitude -180 to 180. Sent with Enter or when you leave them.');
        const input = (field: 'latitude' | 'longitude', placeholder: string, limit: number) => <input className={`theia-input pebble-grow pebble-${field}`} type='number' step='any' placeholder={placeholder} aria-label={`Phone ${field}`}
            {...gate} {...this.liveField('location', field, known, read, t => within(t, limit))} />;
        const place = (f: Fields) => situations.LOCATION_SITUATIONS.find(s => s.latitude === f.latitude && s.longitude === f.longitude);
        return this.group('location', 'Phone location', !known.latitude ? 'Automatic' : place(known)?.label ?? `${known.latitude}, ${known.longitude}`,
            this.choices(undefined, 'Phone location', [{ value: 'auto', label: 'Automatic', action: 'location-auto', title: 'Looked up from the IP address, as on a new emulator' }, ...situations.LOCATION_SITUATIONS.map(s => ({ value: s.id, label: s.label, action: `location-${s.id}` }))],
                !now.latitude && !now.longitude ? 'auto' : place(now)?.id,
                id => { const s = situations.LOCATION_SITUATIONS.find(l => l.id === id); this.toggleValue('location', { latitude: s?.latitude ?? '', longitude: s?.longitude ?? '' }, known, read); }, this.gate('location', '')),
            { more: <div className='pebble-row' data-live='location'><span className='pebble-label'>Position</span>
                {input('latitude', 'Latitude', 90)}
                {input('longitude', 'Longitude', 180)}
            </div> });
    }

    /**
     * Dictation replies and the microphone (Voice). A reply is answered by `pebble transcribe`, which keeps
     * running until it is stopped or replaced; the microphone input by `pebble emu-mic`, until it ends.
     */
    protected renderVoice(spec: PlatformSpec): React.ReactNode {
        const { device, emulatorRunning } = this.model.state;
        const live = emulatorRunning ? device : undefined, reply = live?.dictationReply;
        const errorName = (id: string) => DICTATION_ERRORS.find(e => e[0] === id)?.[1] ?? id;
        const known: Fields = { mode: !reply ? 'off' : reply.text !== undefined ? 'text' : reply.error, text: reply?.text ?? this.form.dictText };
        const now = this.values.fields(this.shown, 'dictation', known);
        const textOk = (text: string) => text.trim() !== '' && text.trim().length <= DICTATION_TEXT_MAX && !text.includes('"');
        const read = (f: Fields) => {
            if (f.mode === 'text' && !textOk(f.text)) { return `Reply not sent: the text is 1 to ${DICTATION_TEXT_MAX} characters, without double quotes.`; }
            this.form.dictText = f.text;
            return this.liveControl('dictation', { mode: f.mode, text: f.text.trim() }, { kind: 'dictation', reply: f.mode === 'off' ? null : f.mode === 'text' ? { text: f.text.trim() } : { error: f.mode as 'disabled' } },
                f.mode === 'off' ? 'Dictation reply off' : f.mode === 'text' ? 'Dictation reply' : `Dictation error ${errorName(f.mode)}`);
        };
        const gate = this.gate('dictation', '', 'Answers every dictation of the app with this, until it is off (pebble transcribe)');
        const pick = (mode: string) => this.toggleValue('dictation', { mode }, known, read);
        const errors = DICTATION_ERRORS.filter(([id]) => id !== 'no-speech-detected');
        return <>
            {this.group('dictation', 'Dictation', !reply ? 'Not answering' : reply.text !== undefined ? `Answers “${reply.text}”` : errorName(reply.error),
                this.choices(undefined, 'Dictation', [{ value: 'off', label: 'Off', action: 'dictation-off', title: 'Dictation gets no reply' }, { value: 'text', label: 'Text', action: 'dictation-text' }, { value: 'no-speech-detected', label: 'No speech', action: 'dictation-silence' }, { value: 'error', label: 'Error', action: 'dictation-error' }],
                    errors.some(([id]) => id === now.mode) ? 'error' : now.mode, mode => pick(mode === 'error' ? errors[0][0] : mode), gate),
                { more: <div data-live='dictation'>
                    <div className='pebble-row'><span className='pebble-label'>Text</span>
                        <input className='theia-input pebble-grow pebble-dict-text' placeholder='Transcribed text' aria-label='Transcribed text' maxLength={DICTATION_TEXT_MAX} {...gate} title={gate.disabled ? gate.title : 'Sent with Enter or when you leave it.'}
                            // With another reply chosen, the text waits for Text.
                            {...this.liveField('dictation', 'text', known, f => f.mode === 'text' ? read(f) : undefined, textOk)} />
                    </div>
                    {this.choices('Error', 'Dictation error', errors.map(([value, label]) => ({ value, label: value === 'disabled' ? 'Disabled' : label, action: `dictation-${value}` })), now.mode, pick, gate)}
                </div> })}
            {this.renderMicrophone(spec)}
        </>;
    }

    /** What the watch's microphone hears, played at once, and the running app's permission to use it. */
    protected renderMicrophone(spec: PlatformSpec): React.ReactNode {
        const { device, emulatorRunning, app } = this.model.state, f = this.form, live = emulatorRunning ? device : undefined;
        const hz = Number(f.micHz), volume = Number(f.micVolume), duration = f.micDuration.trim() ? Number(f.micDuration) : undefined;
        const bad = { hz: !(hz >= MIC_TONE_RANGE.min && hz <= MIC_TONE_RANGE.max), volume: !(volume >= 1 && volume <= 100), duration: duration !== undefined && !(duration > 0 && duration <= MIC_DURATION_MAX) };
        const wrong = bad.hz || bad.volume || bad.duration;
        const play = async (source: 'tone' | 'noise' | 'file') => {
            if (source === 'file' && !f.micFile) { await this.chooseMicFile(); if (!f.micFile) { return; } }
            await this.emu('mic', { kind: 'mic', input: source === 'tone' ? { source, hz, volume, duration } : source === 'noise' ? { source, volume, duration } : { source, file: f.micFile, loop: f.micLoop, duration } }, 'Microphone');
        };
        const micGate = this.gate('mic', 'mic', 'Plays into the watch microphone (pebble emu-mic). The watch takes it only while an app that declares WatchMicrophone listens.');
        const noApp = app ? undefined : { disabled: true, title: 'Run an app first: the permission is the running app’s.' };
        const names = { grant: 'allowed', deny: 'denied', reset: 'the default (allowed)' } as const, known = { state: live?.micPermission ?? '' };
        const read = (v: Fields) => this.liveControl('micPermission', v, { kind: 'micPermission', state: v.state as keyof typeof names }, `Microphone ${names[v.state as keyof typeof names]}`);
        const permission = { ...this.gate('micPermission', '', 'The running app’s microphone permission, as its user would set it in the phone app (pebble emu-permission)'), ...noApp };
        const missing = !MIC_PLATFORMS.includes(spec.id);
        const number = (k: 'micHz' | 'micVolume' | 'micDuration', cls: string, unit: string, name: string, invalid: boolean, min: number, max: number, title: string, placeholder?: string) =>
            <span className='pebble-with-unit' title={title}><input className={`theia-input ${cls}`} type='number' min={min} max={max} placeholder={placeholder} aria-label={name} aria-invalid={invalid} {...this.field(k)} /><span className='pebble-unit'>{unit}</span></span>;
        return this.group('microphone', 'Microphone', missing ? 'Not on this emulator' : `${live?.micPlaying ? `Playing ${live.micPlaying}` : 'Silent'}${live?.micPermission === 'deny' ? ', denied' : ''}`, <>
            {this.actions(undefined, [{ label: 'Tone', action: 'mic-tone', run: () => play('tone') }, { label: 'Noise', action: 'mic-noise', run: () => play('noise') }, { label: 'WAV file…', action: 'mic-wav', run: () => play('file') }],
                wrong && !micGate.disabled ? { disabled: true, title: `Under More: a tone is ${MIC_TONE_RANGE.min} to ${MIC_TONE_RANGE.max} Hz, the volume 1 to 100 %, the duration up to ${MIC_DURATION_MAX} s.` } : micGate)}
            {this.choices('Permission', 'Microphone permission of the running app', [{ value: 'grant', label: 'Allowed', action: 'mic-grant' }, { value: 'deny', label: 'Denied', action: 'mic-deny' }],
                this.values.fields(this.shown, 'micPermission', known).state === 'deny' ? 'deny' : 'grant', state => this.toggleValue('micPermission', { state }, known, read), permission)}
        </>, { more: <>
            <div className='pebble-row'><span className='pebble-label'>Tone</span>
                {number('micHz', 'pebble-mic-hz', 'Hz', 'Tone frequency in hertz', bad.hz, MIC_TONE_RANGE.min, MIC_TONE_RANGE.max, 'The pitch of the tone')}
                {number('micVolume', 'pebble-mic-volume', '%', 'Volume in percent', bad.volume, 1, 100, 'Amplitude of the tone or noise, in % of full scale')}
            </div>
            <div className='pebble-row'><span className='pebble-label'>Duration</span>
                {number('micDuration', 'pebble-mic-duration', 's', 'Duration in seconds', bad.duration, 0, MIC_DURATION_MAX, 'Stop after this long; empty: until Stop, or the end of the file', '∞')}
                <label className='pebble-check' title='Repeat the file until stopped'><input type='checkbox' className='pebble-mic-loop' checked={f.micLoop} onChange={e => { f.micLoop = e.target.checked; this.update(); }} />Loop the file</label>
            </div>
            <div className='pebble-row'><span className='pebble-label'>WAV file</span>
                <button className='pebble-link-button pebble-ellipsis pebble-mic-file' data-action='mic-file' title={f.micFile || 'Choose a WAV file'} onClick={() => this.chooseMicFile()}>{f.micFile ? f.micFile.split(/[\\/]/).pop() : 'Choose…'}</button>
                <button className='pebble-link-button' data-action='mic-reset' {...permission} title={permission.disabled ? permission.title : 'Takes the permission back to the emulator’s default (allowed)'} onClick={() => this.toggleValue('micPermission', { state: 'reset' }, known, read)}>Reset permission</button>
            </div>
        </>, footer: live?.micPlaying && <button className='pebble-link-button' data-action='mic-stop' {...this.gate('mic', 'mic')} onClick={() => this.emu('mic', { kind: 'mic', input: null }, 'Microphone off')}>Stop</button> });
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
        const argumentOk = !f.pinOpen || isWhole(f.pinArgument, 0, 0xffffffff);
        const noApp = app ? undefined : { disabled: true, title: 'Run an app first: pins and AppMessages go to the running app.' };
        const keys = Object.keys(device?.messageKeys ?? {});
        if (!f.msgKey.trim() && keys.length) { f.msgKey = keys[0]; }
        const sendNote = async (note: { title: string; body: string; sender: string; actions: string[] }) => {
            const emulator = this.shown, title = note.title.trim() || note.body.trim();
            if (await this.emu('note', { kind: 'notification', ...note }, 'Notification') && emulator === this.shown) { this.noteSent = `Sent “${title}”`; this.update(); }
        };
        const typed = { title: f.noteTitle, body: f.noteBody, sender: f.noteSender, actions };
        const noteGate = this.gate('notification', 'note', 'Shows on the watch as from a phone app');
        const pinGate = { ...this.gate('insertPin', 'pin', 'Adds the pin to the running app’s timeline (pebble insert-pin)'), ...noApp }, last = device?.pins?.at(-1);
        const removePin = (id: string) => this.emu('pin', { kind: 'deletePin', id }, `Delete pin ${id}`);
        const pins = device?.pins?.length;
        return <>
            {!app && this.model.state.emulatorRunning && this.hint('Pins and AppMessages go to the running app: run one first.')}
            {this.group('notification', 'Notification', this.noteSent ?? 'None sent', this.actions(undefined, situations.NOTIFICATION_SITUATIONS.map(n => ({ label: n.label, action: `note-${n.id}`, title: `${n.title}: ${n.body}`, run: () => sendNote({ title: n.title, body: n.body, sender: n.sender, actions: n.actions }) })), noteGate), { more: <>
            <div className='pebble-row'><span className='pebble-label'>Title</span>
                <input className='theia-input pebble-grow pebble-note-title' placeholder='Title' aria-label='Notification title' maxLength={64} {...this.field('noteTitle')} />
            </div>
            <div className='pebble-row'><span className='pebble-label'>Text</span>
                <input className='theia-input pebble-grow pebble-note-body' placeholder='Text' aria-label='Notification text' maxLength={512} {...this.field('noteBody')}
                    onKeyDown={e => { if (e.key === 'Enter' && noteOk && !noteGate.disabled) { void sendNote(typed); } }} />
            </div>
            <div className='pebble-row'><span className='pebble-label'>From</span>
                <input className='theia-input pebble-grow pebble-note-sender' placeholder='From' aria-label='Notification sender' maxLength={64} {...this.field('noteSender')} />
                <input className='theia-input pebble-grow pebble-note-actions' placeholder='Actions' aria-label={`Notification actions, comma-separated, up to ${NOTIFICATION_ACTIONS_MAX}`} aria-invalid={actions.length > NOTIFICATION_ACTIONS_MAX} {...this.field('noteActions')} />
            </div>
            <div className='pebble-group-foot'>
                <button className='theia-button secondary pebble-apply' data-action='send-notification' {...noteGate}
                    {...noteOk || noteGate.disabled ? {} : { disabled: true, title: `A notification needs a title or a text, and at most ${NOTIFICATION_ACTIONS_MAX} actions.` }} onClick={() => sendNote(typed)}>Send</button>
            </div>
            </> })}
            {this.plugins.renderPhoneData()}
            {this.group('timeline', 'Timeline', pins ? `${pins} pin${pins === 1 ? '' : 's'} inserted` : 'No pins inserted', this.actions(undefined, situations.PIN_SITUATIONS.map(s => ({ label: s.label, action: `pin-${s.id}`, title: `${s.pin.title}, in ${s.pin.startsIn} minutes`, run: () => this.emu('pin', { kind: 'insertPin', form: situations.pinOf(s, this.model.state.device?.pins) }, `Pin ${s.pin.title}`) })), pinGate), { more: <>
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
                <label className='pebble-check' title='An action in the pin’s menu that opens the app (openWatchApp)'><input type='checkbox' className='pebble-pin-open' checked={f.pinOpen}
                    onChange={e => { f.pinOpen = e.target.checked; this.update(); }} />Open app</label>
                <span className='pebble-with-unit pebble-grow'><span className='pebble-unit'>with argument</span>
                    <input className='theia-input pebble-pin-argument' type='number' min={0} max={0xffffffff} aria-label='Launch argument' title='What launch_get_args() gives the app' disabled={!f.pinOpen} aria-invalid={!argumentOk} {...this.field('pinArgument')} /></span>
            </div>
            <div className='pebble-row'><span className='pebble-label' />
                <input className='theia-input pebble-grow pebble-pin-id' placeholder='Pin id' aria-label='Pin id' maxLength={64} {...this.field('pinId')} />
                <button className='theia-button secondary pebble-apply' data-action='insert-pin' {...this.gate('insertPin', 'pin', 'Adds the pin to the running app’s timeline (pebble insert-pin); the same id replaces it')} {...noApp}
                    {...pinOk && argumentOk ? {} : { disabled: true, title: argumentOk ? `A pin needs an id, a title, a start in whole minutes and up to ${PIN_REMINDERS_MAX} reminders.` : 'The argument is a whole number from 0 to 4294967295.' }}
                    onClick={() => this.emu('pin', { kind: 'insertPin', form: { id: f.pinId.trim(), title: f.pinTitle, body: f.pinBody, layout: f.pinLayout as 'genericPin', startsIn: Number(f.pinStarts), duration: 0, notify: f.pinNotify, reminders, ...f.pinOpen ? { launchCode: Number(f.pinArgument) } : {} } }, `Pin ${f.pinId.trim()}`)}>Insert</button>
            </div>
            <div className='pebble-row'><span className='pebble-label' />
                <input className='theia-input pebble-grow pebble-pin-delete' placeholder='Pin id to delete' aria-label='Id of the pin to delete' list='pebble-pin-ids' maxLength={64} {...this.field('pinDelete')} />
                <datalist id='pebble-pin-ids'>{device?.pins?.map(id => <option key={id} value={id} />)}</datalist>
                <button className='theia-button secondary pebble-apply' data-action='delete-pin' {...this.gate('deletePin', 'pin', 'Removes the pin from the timeline (pebble delete-pin)')} {...f.pinDelete.trim() ? {} : { disabled: true }}
                    onClick={() => removePin(f.pinDelete.trim())}>Delete</button>
            </div>
            </>, footer: <>
                <button className='pebble-link-button' data-action='delete-last-pin' {...this.gate('deletePin', 'pin', last && `Removes ${last} from the timeline`)} {...last ? {} : { disabled: true, title: 'No pin was inserted from here.' }} onClick={() => removePin(last!)}>Delete last pin</button>
                <button className='pebble-link-button' data-action='insert-pin-file' {...this.gate('insertPin', 'pin', 'Insert a pin from a JSON file (the timeline pin format)')} {...noApp} onClick={() => this.insertPinFile()}>From file…</button>
            </> })}
            {this.group('app-message', 'AppMessage', app ? `To ${app.name}` : 'No app running', <>
            <div className='pebble-row'><span className='pebble-label'>Key</span>
                <select className='theia-select pebble-grow pebble-msg-keys' aria-label='Message key' value={f.msgKey} disabled={!keys.length && !f.msgKey.trim()} title={keys.length ? undefined : 'The app’s keys are listed once it is built. A number works too, under More.'} onChange={e => { f.msgKey = e.target.value; this.update(); }}>
                    {!keys.length && !f.msgKey.trim() && <option value=''>No keys</option>}
                    {[...new Set([...keys, ...f.msgKey.trim() ? [f.msgKey] : []])].map(k => <option key={k} value={k}>{k} ({f.msgType})</option>)}</select>
                <input className='theia-input pebble-grow pebble-msg-value' placeholder={f.msgType === 'bytes' ? 'DEADBEEF' : 'Value'} aria-label='Value' {...this.field('msgValue')} />
                <button className='theia-button secondary pebble-apply' data-action='send-app-message' {...this.gate('appMessage', 'msg', 'Sends one value to the running app, as its phone side would (pebble send-app-message)')} {...noApp}
                    {...f.msgKey.trim() ? {} : { disabled: true, title: 'Choose a key.' }}
                    onClick={() => this.emu('msg', { kind: 'appMessage', entries: [{ key: f.msgKey.trim(), type: f.msgType as 'int', value: f.msgValue }] }, `AppMessage ${f.msgKey.trim()}`)}>Send</button>
            </div>
            </>, { more: <div className='pebble-row'><span className='pebble-label'>Key, type</span>
                <input className='theia-input pebble-grow pebble-msg-key' placeholder='Name or number' aria-label='Message key: a name from the app, or a number' {...this.field('msgKey')} />
                <select className='theia-select pebble-msg-type' aria-label='Value type' {...this.field('msgType')}>{APP_MESSAGE_TYPES.map(x => <option key={x} value={x}>{x}</option>)}</select>
            </div> })}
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
                {this.pendingPlatform && this.renderPending(this.pendingPlatform)}
                <div className='pebble-emulator-preview' role='group' aria-label='Watch and its buttons' aria-keyshortcuts='ArrowUp ArrowDown ArrowRight Enter ArrowLeft Backspace Escape'
                    tabIndex={running ? 0 : -1} onPointerDown={e => this.previewPointerDown(e)} onFocus={() => this.previewFocus()} onBlur={e => this.previewBlur(e)}
                    onKeyDown={e => this.watchKeyDown(e)} onKeyUp={e => this.watchKeyUp(e)}>{this.renderWatch()}</div>
                {this.renderFooter()}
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
                    {this.tab === 'plugins' ? <p className='pebble-hint pebble-plugin-target'>{this.plugins.info}</p> : !running && <p className='pebble-hint'>These controls apply to a running emulator.</p>}
                    {this.tab === 'device' && this.renderDevice()}
                    {this.tab === 'phone' && this.renderPhone()}
                    {this.tab === 'plugins' && this.plugins.render()}
                    {this.tab === 'sensors' && this.renderSensors(spec)}
                </div>}
                {!collapsed && <p className='pebble-muted pebble-small pebble-last-control' role='status'>{[...this.busy].some(k => k.startsWith(this.busyKey(''))) ? 'Working…' : this.lastResult}</p>}
            </div>
        </div>;
    }
}
