import { inject, injectable } from '@theia/core/shared/inversify';
import { AbstractViewContribution } from '@theia/core/lib/browser';
import { StorageService } from '@theia/core/lib/browser/storage-service';
import { CommandRegistry } from '@theia/core/lib/common/command';
import { MessageService } from '@theia/core/lib/common/message-service';
import { CommandMenu, MenuModelRegistry } from '@theia/core/lib/common/menu';
import { emulatorKind } from '@pebble-workbench/core/lib/notification-kinds';
import { PebbleCommands } from './pebble-contribution.js';
import { PebbleEmulatorWidget, Scale } from './pebble-emulator-widget.js';
import { DEFAULT_RIGHT_PANEL_WIDTH } from './pebble-shell.js';
import { PEBBLE_EMULATOR_MENU, PEBBLE_EMULATOR_PICKER, PEBBLE_EMULATOR_ZOOM_MENU } from './pebble-toolbar.js';
import { OperationResult, PLATFORM_IDS, PebbleWorkbenchService, Platform } from '../common/pebble-runtime-protocol.js';
import { PLATFORM_SPECS } from '../common/platforms.js';
import { PebbleModel } from './pebble-model.js';
import { PebbleNotificationManager, about } from './pebble-notifications.js';
import { PebbleRecorder } from './pebble-recorder.js';
import { askBeforeReplacing } from './pebble-foreign-emulator.js';

const EMULATOR_MIN_WIDTH = 320;
const EMULATOR_WIDENED_KEY = 'pebble.emulator.widened';

const SCALES: [Scale, string][] = [['fit', 'Fit'], [1, '1×'], [2, '2×'], [3, '3×']];

/** A menu entry whose text follows the panel's state (a menu action's label is fixed). */
const entry = (id: string, order: string, label: () => string, run: () => unknown, on: { visible?: () => boolean; enabled?: () => boolean; toggled?: () => boolean } = {}): CommandMenu => ({
    id, sortString: order, get label() { return label(); }, isVisible: () => on.visible?.() ?? true, isEnabled: () => on.enabled?.() ?? true, isToggled: () => on.toggled?.() ?? false, run: async () => { await run(); },
});

/** Docks the emulator in the right panel; Pebble: Show Emulator reveals it (Run does too). Fills the menus of its toolbar. */
@injectable()
export class PebbleEmulatorContribution extends AbstractViewContribution<PebbleEmulatorWidget> {
    @inject(StorageService) protected readonly storage!: StorageService;
    @inject(PebbleModel) protected readonly model!: PebbleModel;
    @inject(PebbleWorkbenchService) protected readonly service!: PebbleWorkbenchService;
    @inject(MessageService) protected readonly messages!: MessageService;
    @inject(PebbleNotificationManager) protected readonly notifications!: PebbleNotificationManager;
    @inject(PebbleRecorder) protected readonly recorder!: PebbleRecorder;
    @inject(CommandRegistry) protected readonly registry!: CommandRegistry;

    constructor() {
        super({
            widgetId: PebbleEmulatorWidget.ID,
            widgetName: PebbleEmulatorWidget.LABEL,
            defaultWidgetOptions: { area: 'right' },
            toggleCommandId: 'pebble.emulator.toggle',
        });
    }

    override registerCommands(commands: CommandRegistry): void {
        super.registerCommands(commands);
        commands.registerCommand(PebbleCommands.SHOW_EMULATOR, {
            execute: async () => {
                const widget = await this.openView({ activate: false, reveal: true });
                // Once per layout, for layouts saved when the panel still started too narrow. After that the user's width is kept.
                if (widget.node.clientWidth < EMULATOR_MIN_WIDTH && !await this.storage.getData(EMULATOR_WIDENED_KEY, false)) {
                    this.shell.resize(DEFAULT_RIGHT_PANEL_WIDTH, 'right');
                }
                void this.storage.setData(EMULATOR_WIDENED_KEY, true);
            }
        });
        for (const id of PLATFORM_IDS) {
            commands.registerCommand({ id: `pebble.emulator.start.${id}`, category: 'Pebble', label: `Start Emulator: ${PLATFORM_SPECS[id].model} (${id})` }, {
                execute: () => this.startEmulator(id),
                isEnabled: () => this.model.state.operation === 'none' && this.model.runtime?.ready !== false && !this.model.state.emulators?.some(e => e.platform === id),
            });
        }
        for (const [scale, label] of SCALES) {
            commands.registerCommand({ id: `pebble.emulator.scale.${scale}`, category: 'Pebble', label: `Emulator Display Scale: ${label}` }, {
                execute: () => this.tryGetWidget()?.setScale(scale),
                isEnabled: () => !!this.tryGetWidget(),
                isToggled: () => !!this.tryGetWidget()?.isScale(scale),
            });
        }
        commands.registerCommand(PebbleCommands.RECORD, {
            execute: () => this.tryGetWidget()?.toggleRecording(),
            isEnabled: () => !!this.tryGetWidget()?.canRecord,
            isToggled: () => this.recorder.recording,
        });
        commands.registerCommand({ id: 'pebble.emulator.bezels', category: 'Pebble', label: 'Emulator: Show Watch Bezel' }, {
            execute: () => { const w = this.tryGetWidget(); w?.setBezels(!w.bezels); },
            isEnabled: () => !!this.tryGetWidget(),
            isToggled: () => !!this.tryGetWidget()?.bezels,
        });
        commands.registerCommand({ id: 'pebble.emulator.realColors', category: 'Pebble', label: 'Emulator: Real Screen Colors' }, {
            execute: () => { const w = this.tryGetWidget(); w?.setRealColors(!w.realColors); },
            isEnabled: () => !!this.tryGetWidget()?.hasColor,
            isVisible: () => !!this.tryGetWidget()?.hasColor,
            isToggled: () => !!this.tryGetWidget()?.realColors,
        });
    }

    override registerMenus(menus: MenuModelRegistry): void {
        super.registerMenus(menus);
        this.registerPicker(menus);
        const zoom = PEBBLE_EMULATOR_ZOOM_MENU, steps = [['in', 1], ['out', -1]] as const;
        steps.forEach(([name, direction], i) => menus.registerCommandMenu([...zoom, '1_step'], entry(`pebble.emulator.zoom.${name}`, String(i), () => {
            const w = this.tryGetWidget(), next = w?.zoomStep(direction);
            return `Zoom ${name === 'in' ? 'In' : 'Out'}${next ? ` to ${Math.round(next * 100)}%` : ''}`;
        }, () => { const w = this.tryGetWidget(), next = w?.zoomStep(direction); if (next) { w!.setScale(next); } }, { enabled: () => !!this.tryGetWidget()?.zoomStep(direction) })));
        SCALES.forEach(([scale, label], i) => menus.registerMenuAction([...zoom, '2_scale'], { commandId: `pebble.emulator.scale.${scale}`, label: scale === 'fit' ? 'Fit to Panel' : label, order: String(i) }));
        menus.registerMenuAction([...zoom, '3_bezel'], { commandId: 'pebble.emulator.bezels', label: 'Show Watch Bezel', order: '0' });
        menus.registerMenuAction([...zoom, '3_bezel'], { commandId: 'pebble.emulator.realColors', label: 'Real Screen Colors', order: '1' });
        const items = [
            ['1_app', PebbleCommands.APP_SETTINGS], ['1_app', PebbleCommands.SHOW_LOGS], ['1_app', PebbleCommands.SCREENSHOT], ['1_app', PebbleCommands.RECORD], ['1_app', PebbleCommands.SCREENSHOT_ALL],
            ['3_data', PebbleCommands.EDIT_PLUGIN_DATA], ['3_data', PebbleCommands.RESET_PLUGIN_DATA],
            ['4_emulator', PebbleCommands.STOP], ['4_emulator', PebbleCommands.RESTART_EMULATOR], ['4_emulator', PebbleCommands.RESET_EMULATOR],
        ] as const;
        items.forEach(([group, c], i) => menus.registerMenuAction([...PEBBLE_EMULATOR_MENU, group], { commandId: c.id, label: c.label, order: String(i) }));
    }

    /**
     * The watch picker. While emulators run: each with its state (choosing one shows it, the others keep running),
     * Stop for each, a submenu that starts another beside them, and Run's target in a submenu. Otherwise only the target.
     */
    protected registerPicker(menus: MenuModelRegistry): void {
        const picker = PEBBLE_EMULATOR_PICKER, add = [...picker, '3_more', '1_start'], target = [...picker, '3_more', '2_target'];
        const running = (id: Platform) => this.model.state.emulators?.find(e => e.platform === id);
        const starting = (id: Platform) => !running(id) && this.model.state.operation === 'installing' && this.model.state.platform === id;
        const any = () => !!this.model.state.emulators?.length || PLATFORM_IDS.some(starting);
        PLATFORM_IDS.forEach((id, i) => {
            const order = String(i), name = `${PLATFORM_SPECS[id].model} (${id})`;
            menus.registerCommandMenu([...picker, '1_running'], entry(`pebble.emulator.show.${id}`, order,
                () => { const e = running(id); return `${name}: ${!e ? 'starting' : e.installing ? 'installing' : 'running'}${e?.app ? `, ${e.app}` : ''}`; },
                () => { const e = running(id); return e && e.id !== this.model.state.activeEmulator ? this.report(emulatorKind(id, 'show'), this.service.selectEmulator(e.id)) : undefined; },
                { visible: () => !!running(id) || starting(id), enabled: () => !!running(id), toggled: () => running(id)?.id === this.model.state.activeEmulator }));
            menus.registerCommandMenu([...picker, '2_stop'], entry(`pebble.emulator.stop.${id}`, order, () => `Stop ${name}`,
                () => { const e = running(id); return e && this.report(emulatorKind(id, 'stop'), this.service.stopEmulator(e.id)); }, { visible: () => !!running(id) }));
            menus.registerCommandMenu(add, entry(`pebble.emulator.add.${id}`, order, () => name, () => this.registry.executeCommand(`pebble.emulator.start.${id}`),
                { visible: any, enabled: () => this.registry.isEnabled(`pebble.emulator.start.${id}`) }));
            // Alone in the picker, or in the submenu.
            const choose = (path: string[], visible: () => boolean) => menus.registerCommandMenu(path, entry(`pebble.emulator.target.${id}`, order, () => name,
                () => this.registry.executeCommand(`pebble.platform.${id}`), {
                    visible: () => visible() && this.registry.isVisible(`pebble.platform.${id}`), enabled: () => this.registry.isEnabled(`pebble.platform.${id}`),
                    toggled: () => this.model.selectedPlatform === id,
                }));
            choose([...picker, '4_target'], () => !any());
            choose(target, any);
        });
        menus.registerSubmenu(add, 'Start Another Emulator', { sortString: '1' });
        menus.registerSubmenu(target, 'Run Target', { sortString: '2' });
    }

    /** Shows the problems of an action of the picker; when it works, those of `kind` are over. */
    protected async report(kind: string, action: Promise<OperationResult>): Promise<void> {
        try {
            const r = await action;
            if (r.ok) { this.notifications.clearKind(kind); }
            r.diagnostics.forEach(d => d.severity === 'error' ? this.messages.error(`${d.message}${d.action ? ' ' + d.action : ''}`, about(kind)) : this.messages.warn(d.message, about(kind)));
        } catch (e) {
            void this.messages.error(String(e), about(kind));
        }
    }

    /** Starts an emulator beside the running ones; a running one of that platform is only shown. */
    protected async startEmulator(platform: Platform): Promise<void> {
        await this.openView({ activate: false, reveal: true });
        await this.report(emulatorKind(platform, 'start'), askBeforeReplacing(options => this.service.startEmulator(platform, options), this.model.runtime?.where));
    }
}
