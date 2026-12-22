import { inject, injectable } from '@theia/core/shared/inversify';
import * as React from '@theia/core/shared/react';
import { AbstractViewContribution, ContextMenuRenderer } from '@theia/core/lib/browser';
import { TabBarToolbarContribution, TabBarToolbarRegistry } from '@theia/core/lib/browser/shell/tab-bar-toolbar';
import { StorageService } from '@theia/core/lib/browser/storage-service';
import { CommandRegistry } from '@theia/core/lib/common/command';
import { MessageService } from '@theia/core/lib/common/message-service';
import { MenuModelRegistry, MenuPath } from '@theia/core/lib/common/menu';
import { PebbleCommands } from './pebble-contribution.js';
import { PebbleEmulatorWidget, Scale } from './pebble-emulator-widget.js';
import { DEFAULT_RIGHT_PANEL_WIDTH } from './pebble-shell.js';
import { PEBBLE_ADD_EMULATOR_MENU, openToolbarMenu } from './pebble-toolbar.js';
import { OperationResult, PLATFORM_IDS, PebbleWorkbenchService, Platform } from '../common/pebble-runtime-protocol.js';
import { PLATFORM_SPECS } from '../common/platforms.js';
import { PebbleModel } from './pebble-model.js';
import { PebbleRecorder } from './pebble-recorder.js';
import { askBeforeReplacing } from './pebble-foreign-emulator.js';

const EMULATOR_MIN_WIDTH = 320;
const EMULATOR_WIDENED_KEY = 'pebble.emulator.widened';

/** The three-dot menu in the panel's header. */
const EMULATOR_MENU: MenuPath = ['pebble-emulator-menu'];
const SCALE_MENU: MenuPath = [...EMULATOR_MENU, '2_scale', 'scale'];
const SCALES: [Scale, string][] = [['fit', 'Fit'], [1, '1×'], [2, '2×'], [3, '3×']];

/** Docks the emulator in the right panel; Pebble: Show Emulator reveals it (Run does too). Adds the menu to its header. */
@injectable()
export class PebbleEmulatorContribution extends AbstractViewContribution<PebbleEmulatorWidget> implements TabBarToolbarContribution {
    @inject(StorageService) protected readonly storage!: StorageService;
    @inject(ContextMenuRenderer) protected readonly menus!: ContextMenuRenderer;
    @inject(PebbleModel) protected readonly model!: PebbleModel;
    @inject(PebbleWorkbenchService) protected readonly service!: PebbleWorkbenchService;
    @inject(MessageService) protected readonly messages!: MessageService;
    @inject(PebbleRecorder) protected readonly recorder!: PebbleRecorder;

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
    }

    override registerMenus(menus: MenuModelRegistry): void {
        super.registerMenus(menus);
        PLATFORM_IDS.forEach((id, i) => menus.registerMenuAction(PEBBLE_ADD_EMULATOR_MENU, { commandId: `pebble.emulator.start.${id}`, label: `${PLATFORM_SPECS[id].model} (${id})`, order: String(i) }));
        menus.registerSubmenu(SCALE_MENU, 'Display Scale');
        SCALES.forEach(([scale, label], i) => menus.registerMenuAction(SCALE_MENU, { commandId: `pebble.emulator.scale.${scale}`, label, order: String(i) }));
        menus.registerMenuAction([...EMULATOR_MENU, '2_scale'], { commandId: 'pebble.emulator.bezels', label: 'Show Watch Bezel', order: '9' });
        const items = [
            ['1_app', PebbleCommands.APP_SETTINGS], ['1_app', PebbleCommands.SHOW_LOGS], ['1_app', PebbleCommands.SCREENSHOT], ['1_app', PebbleCommands.RECORD], ['1_app', PebbleCommands.SCREENSHOT_ALL],
            ['3_data', PebbleCommands.EDIT_PLUGIN_DATA], ['3_data', PebbleCommands.RESET_PLUGIN_DATA],
            ['4_emulator', PebbleCommands.STOP], ['4_emulator', PebbleCommands.RESTART_EMULATOR], ['4_emulator', PebbleCommands.RESET_EMULATOR],
        ] as const;
        items.forEach(([group, c], i) => menus.registerMenuAction([...EMULATOR_MENU, group], { commandId: c.id, label: c.label, order: String(i) }));
    }

    /** Starts an emulator beside the running ones (the panel's + button); a running one of that platform is only shown. */
    protected async startEmulator(platform: Platform): Promise<void> {
        await this.openView({ activate: false, reveal: true });
        let r: OperationResult;
        try {
            r = await askBeforeReplacing(options => this.service.startEmulator(platform, options), this.model.runtime?.distribution);
        } catch (e) {
            void this.messages.error(String(e));
            return;
        }
        r.diagnostics.forEach(d => d.severity === 'error' ? this.messages.error(`${d.message}${d.action ? ' ' + d.action : ''}`) : this.messages.warn(d.message));
    }

    registerToolbarItems(toolbar: TabBarToolbarRegistry): void {
        const isVisible = (w: unknown) => w instanceof PebbleEmulatorWidget;
        toolbar.registerItem({
            id: 'pebble.emulator.menu', priority: 989, isVisible,
            render: () => this.button('pebble.emulator.menu', 'kebab-vertical', 'Emulator Actions', e => openToolbarMenu(this.menus, EMULATOR_MENU, e), { 'aria-haspopup': 'menu' }),
        });
    }

    /** Like Theia's own header buttons, which cannot change their tooltip or open a menu. */
    protected button(id: string, icon: string, title: string, run: (e: HTMLElement) => void, aria: React.AriaAttributes): React.ReactNode {
        return <div key={id} className='item enabled'>
            <div id={id} className={`codicon codicon-${icon} action-label`} role='button' tabIndex={0} title={title} aria-label={title.split(':')[0]} {...aria}
                onClick={e => run(e.currentTarget)} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); run(e.currentTarget); } }} />
        </div>;
    }
}
