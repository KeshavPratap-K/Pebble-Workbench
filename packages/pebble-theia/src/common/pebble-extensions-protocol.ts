import type { ExtensionSourcesConfig, Provenance, SourceTestResult, VsixInfo } from '@pebble-workbench/core';

export type { ExtensionSource, ExtensionSourcesConfig, Provenance, SourceFailure, SourceTestResult, VsixInfo } from '@pebble-workbench/core';

export const PEBBLE_EXTENSIONS_PATH = '/services/pebble-extensions';

/** Extension settings; user scope only, so a workspace cannot change them. */
export const AUTO_CHECK_UPDATES = 'extensions.autoCheckUpdates';
export const AUTO_UPDATE = 'extensions.autoUpdate';

/**
 * Bundled extensions the IDE needs for Source Control, C/C++ and the project files. Theia cannot remove any
 * bundled extension through the IDE; disabling one of these asks first.
 */
export const CORE_EXTENSIONS: ReadonlySet<string> = new Set([
    'vscode.git', 'vscode.git-base', 'vscode.cpp', 'llvm-vs-code-extensions.vscode-clangd',
    'vscode.javascript', 'vscode.typescript', 'vscode.json', 'vscode.html', 'vscode.css', 'vscode.markdown',
]);

export interface SourcesState {
    config: ExtensionSourcesConfig;
    /** The saved file cannot be used. */
    error?: string;
    /** Windows path of the configuration. */
    file: string;
}

export interface ExtensionUpdate {
    id: string;
    displayName: string;
    current: string;
    available: string;
    sourceId: string;
    sourceName: string;
}

export interface UpdateCheck {
    updates: ExtensionUpdate[];
    /** Extensions that could not be checked, with the reason. */
    problems: string[];
    checked: number;
    /** User extensions without a source to ask (VSIX, URL, or the source is disabled or removed). */
    skipped: Array<{ id: string; reason: string }>;
}

export interface VsixReport {
    /** Names the checked copy of the package; absent when it cannot be installed. */
    token?: string;
    info?: VsixInfo;
    /** Why it cannot be installed. */
    errors: string[];
    /** Where a downloaded package finally came from, without query. */
    from?: string;
    warning?: string;
    /** The version of this extension that is installed now. */
    installed?: string;
    builtin?: boolean;
}

export interface InstallResult {
    ok: boolean;
    message?: string;
    /** Dependencies that are not installed afterwards. */
    missing?: string[];
}

export const PebbleExtensionsService = Symbol('PebbleExtensionsService');
export interface PebbleExtensionsService {
    getSources(): Promise<SourcesState>;
    saveSources(config: ExtensionSourcesConfig): Promise<SourcesState>;
    resetSources(): Promise<SourcesState>;
    testSource(url: string): Promise<SourceTestResult>;
    /** Forgets what is known about the registries, e.g. that one did not answer. */
    refreshSources(): Promise<void>;
    /** The user chose this source for the next installation of the extension. */
    chooseSource(extensionId: string, sourceId: string | undefined): Promise<void>;
    provenance(): Promise<Record<string, Provenance>>;
    checkUpdates(): Promise<UpdateCheck>;
    inspectVsixFile(uri: string): Promise<VsixReport>;
    downloadVsix(requestId: string, url: string): Promise<VsixReport>;
    cancelDownload(requestId: string): Promise<void>;
    installVsix(token: string): Promise<InstallResult>;
    discardVsix(token: string): Promise<void>;
}
