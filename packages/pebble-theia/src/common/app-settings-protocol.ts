import type { AppConfigPage } from '@pebble-workbench/core';

/** Electron main process service that shows an app's phone-side settings page (one window per IDE window). */
export const APP_SETTINGS_WINDOW_PATH = '/services/pebble-app-settings-window';

export interface WindowBounds { x: number; y: number; width: number; height: number }

/** Resolved colours of the active theme, for the window's own title bar; the page is not themed. */
export interface AppSettingsTheme {
    background: string;
    foreground: string;
    muted: string;
    border: string;
    accent: string;
    button: string;
    buttonText: string;
}

export interface AppSettingsResult {
    /** What the page returned, as it returned it; undefined when the window was closed without an answer. */
    response?: string;
    bounds: WindowBounds;
}

export interface AppSettingsWindow {
    /** Shows the page; resolves when the window has closed. */
    open(page: AppConfigPage, theme: AppSettingsTheme, bounds?: WindowBounds): Promise<AppSettingsResult>;
    /** Brings an open window to the front; false when there is none. */
    focus(): Promise<boolean>;
    /** Closes the window of that session, without an answer. */
    close(id: string): Promise<void>;
    setTheme(theme: AppSettingsTheme): Promise<void>;
}
