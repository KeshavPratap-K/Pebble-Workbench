import { injectable, inject, interfaces, postConstruct } from '@theia/core/shared/inversify';
import { CommandContribution, CommandRegistry } from '@theia/core/lib/common/command';
import { PreferenceScope, PreferenceService } from '@theia/core/lib/common/preferences';
import { WindowService } from '@theia/core/lib/browser/window/window-service';
import { SecondaryWindowService } from '@theia/core/lib/browser/window/secondary-window-service';
import { ElectronCommands } from '@theia/core/lib/electron-browser/menu/electron-menu-contribution';
import { ElectronWindowService } from '@theia/core/lib/electron-browser/window/electron-window-service';
import { ElectronSecondaryWindowService } from '@theia/core/lib/electron-browser/window/electron-secondary-window-service';
import { PREF_WINDOW_ZOOM_LEVEL, ZoomLevel } from '@theia/core/lib/electron-common/electron-window-preferences';
import { WINDOW_SCALING } from '../common/pebble-preferences.js';
import '@theia/core/lib/electron-common/electron-api';

/**
 * The zoom level of the "resolution" interface size. One app pixel gets at most as many screen pixels as the
 * screen has for it: 1 up to 1080 lines, 1.33 at 1440, 2 at 2160. Windows scaling counts up to there and no
 * further, and nothing is ever enlarged beyond it.
 */
export function resolutionZoomLevel(screenLines: number, windowsScale: number): number {
    const target = Math.max(1, Math.round(screenLines * windowsScale) / 1080);
    const factor = Math.min(1, target / windowsScale);
    return factor < 0.995 ? Math.log(factor) / Math.log(ZoomLevel.ZOOM_BASE) : ZoomLevel.DEFAULT;
}

/** A window zoom the user set wins; without one, the chosen interface size decides. */
async function effectiveZoomLevel(preferences: PreferenceService): Promise<number> {
    const chosen = preferences.inspect<number>(PREF_WINDOW_ZOOM_LEVEL)?.globalValue;
    if (chosen !== undefined || preferences.get(WINDOW_SCALING) !== 'resolution') { return chosen ?? ZoomLevel.DEFAULT; }
    // devicePixelRatio is Windows' scale times the zoom now in effect; screen sizes do not change with zoom.
    const current = await window.electronTheiaCore.getZoomLevel();
    const windowsScale = window.devicePixelRatio / Math.pow(ZoomLevel.ZOOM_BASE, current);
    return resolutionZoomLevel(Math.min(window.screen.width, window.screen.height), windowsScale);
}

@injectable()
class PebbleWindowService extends ElectronWindowService {
    @inject(PreferenceService) protected readonly allPreferences!: PreferenceService;

    @postConstruct()
    protected override init(): void {
        super.init();
        void this.allPreferences.ready.then(() => {
            this.allPreferences.onPreferenceChanged(e => { if (e.preferenceName === WINDOW_SCALING) { void this.updateWindowZoomLevel(); } });
            // The window moved to a screen with another scale or size, or the screen changed.
            window.addEventListener('resize', () => this.updateWindowZoomLevel());
            void this.updateWindowZoomLevel();
        });
    }

    protected override async updateWindowZoomLevel(): Promise<void> {
        const level = await effectiveZoomLevel(this.allPreferences);
        if (Math.abs(await window.electronTheiaCore.getZoomLevel() - level) > 0.01) {
            window.electronTheiaCore.setZoomLevel(level);
        }
    }
}

/** Widgets moved to their own window get the same size as the main one. */
@injectable()
class PebbleSecondaryWindowService extends ElectronSecondaryWindowService {
    @inject(PreferenceService) protected readonly allPreferences!: PreferenceService;

    protected override async updateWindowZoomLevel(): Promise<void> {
        await super.updateWindowZoomLevel(await effectiveZoomLevel(this.allPreferences));
    }

    protected override windowCreated(...args: Parameters<ElectronSecondaryWindowService['windowCreated']>): void {
        super.windowCreated(...args);
        void effectiveZoomLevel(this.allPreferences).then(level => window.electronTheiaCore.setZoomLevel(level, args[0].name));
    }
}

/** Reset Zoom returns to the automatic size, instead of storing an explicit 100 %. */
@injectable()
class PebbleResetZoomContribution implements CommandContribution {
    @inject(PreferenceService) protected readonly preferences!: PreferenceService;

    registerCommands(commands: CommandRegistry): void {
        commands.registerHandler(ElectronCommands.RESET_ZOOM.id, {
            isEnabled: () => this.preferences.get(WINDOW_SCALING) === 'resolution',
            execute: () => this.preferences.set(PREF_WINDOW_ZOOM_LEVEL, undefined, PreferenceScope.User),
        });
    }
}

export function bindPebbleWindowScaling(bind: interfaces.Bind, rebind: interfaces.Rebind): void {
    rebind(WindowService).to(PebbleWindowService).inSingletonScope();
    rebind(SecondaryWindowService).to(PebbleSecondaryWindowService).inSingletonScope();
    bind(PebbleResetZoomContribution).toSelf().inSingletonScope();
    bind(CommandContribution).toService(PebbleResetZoomContribution);
}
