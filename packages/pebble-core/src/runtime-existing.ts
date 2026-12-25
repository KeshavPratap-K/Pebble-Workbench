import { CheckFix, CheckLink, CheckRow } from './runtime-check.js';
import { DISTRO_RE } from './runtime-config.js';
import { WslDiscovery, WslRegistration } from './runtime-discovery.js';
import { managedRuntime } from './wsl.js';

/**
 * Pure helpers for "use an existing WSL distribution": which registrations can be offered and why the others
 * cannot, and the instructions a user follows by hand when the shared validator finds tools missing. Pebble
 * Workbench never installs, configures, stops or removes anything in an existing distribution; these
 * instructions are for the user's own terminal.
 */

export interface ExistingDistro {
    name: string;
    wslVersion?: number;
    /** From wsl.exe's own (English) state word; undefined for a localized one. */
    running?: boolean;
    isDefault: boolean;
    /** Can be chosen. */
    selectable: boolean;
    /** Why it cannot, or a note for one that can. */
    reason?: string;
    /** The registration's own default user is root (commands here always name a non-root user). */
    defaultUserIsRoot?: boolean;
    installPath?: string;
}

/** The registrations as the choice list: nothing is started to build it. WSL 1, other programs' distributions and unusable names are shown with the reason. */
export function describeDistros(discovery: WslDiscovery): ExistingDistro[] {
    return discovery.distributions.map((d: WslRegistration): ExistingDistro => {
        const base: ExistingDistro = {
            name: d.name, wslVersion: d.wslVersion, running: d.running, isDefault: d.isDefault, selectable: false,
            defaultUserIsRoot: d.defaultUid === undefined ? undefined : d.defaultUid === 0, installPath: d.basePath,
        };
        if (d.internal) { return { ...base, reason: 'It belongs to another program (Docker, Rancher Desktop or Podman) and is not a place for development tools.' }; }
        if (d.wslVersion === 1) { return { ...base, reason: 'WSL 1 is not supported; Pebble Workbench needs WSL 2. Pebble Workbench does not convert it.' }; }
        if (d.wslVersion !== 2) { return { ...base, reason: 'Its WSL version could not be read, so it is not offered.' }; }
        if (!DISTRO_RE.test(d.name)) { return { ...base, reason: 'Its name has spaces or characters that cannot be passed to wsl.exe safely; it cannot be used by name.' }; }
        const note = d.name.toLowerCase() === managedRuntime().distribution.toLowerCase() ? 'This is the distribution Pebble Workbench itself manages.' : undefined;
        return { ...base, selectable: true, reason: note };
    });
}

export interface MissingTool {
    id: string;
    label: string;
    status: string;
    required: boolean;
    detail: string;
}

export interface ManualStep {
    title: string;
    /** Where to run it: in the distribution's terminal as the chosen user, or Windows PowerShell. */
    shell: CheckFix['shell'];
    commands: string[];
    note?: string;
}

export interface ManualInstructions {
    intro: string;
    steps: ManualStep[];
    links: CheckLink[];
}

/** What the manifest names (pebble-tool and the SDK are "latest" or a version); the same file fresh setup installs from. */
export interface ManifestPins {
    apt: { installOptions?: string; packages: string[] };
    uv: { version: string };
    python: { executable: string };
    pebbleTool: { version: string };
    sdk: { version: string };
}

const NOT_RUN = new Set(['pending', 'not-tested', 'cancelled']);

/** The rows that did not pass and were actually looked at (a row that never ran is not a missing tool). */
export function missingTools(rows: readonly CheckRow[]): MissingTool[] {
    return rows.filter(r => r.status !== 'passed' && !NOT_RUN.has(r.status))
        .map(r => ({ id: r.id, label: r.label, status: r.status, required: r.required, detail: r.detail }));
}

/**
 * Manual instructions from what is missing and the manifest's pins. They never use root for anything but the
 * package manager and say so; nothing here is run by Pebble Workbench.
 */
export function manualInstructions(rows: readonly CheckRow[], pins: ManifestPins, user: string): ManualInstructions {
    const failed = new Set(rows.filter(r => r.status !== 'passed' && !NOT_RUN.has(r.status)).map(r => r.id as string));
    const pkg = (names: string[]) => names.filter(n => pins.apt.packages.includes(n));
    const apt = new Set<string>();
    if (failed.has('node')) { pkg(['nodejs', 'npm']).forEach(p => apt.add(p)); }
    if (failed.has('build-tools')) { pkg(['build-essential']).forEach(p => apt.add(p)); }
    if (failed.has('libraries')) { pins.apt.packages.filter(p => /^lib/.test(p)).forEach(p => apt.add(p)); }
    if (failed.has('clangd')) { pkg(['clangd']).forEach(p => apt.add(p)); }
    const toolsMissing = ['pebble-tool', 'sdk', 'toolchain'].some(id => failed.has(id));
    if (toolsMissing) { pkg(['ca-certificates', 'curl', 'python3']).forEach(p => apt.add(p)); }
    const steps: ManualStep[] = [];
    if (apt.size > 0) {
        steps.push({
            title: 'System packages (as the administrator of that distribution)', shell: 'wsl',
            commands: ['sudo apt-get update', `sudo apt-get install ${pins.apt.installOptions ?? '--no-install-recommends'} ${[...apt].join(' ')}`],
            note: 'This is Ubuntu or Debian syntax. Pebble Workbench does not run it for you in a distribution it did not create.',
        });
    }
    if (failed.has('pebble-tool')) {
        steps.push({
            title: `The Pebble tool (as ${user}, not as root)`, shell: 'wsl',
            commands: [`curl -LsSf https://astral.sh/uv/${pins.uv.version}/install.sh | sh`,
                `uv tool install --python ${pins.python.executable} ${pins.pebbleTool.version === 'latest' ? 'pebble-tool' : `pebble-tool==${pins.pebbleTool.version}`}`],
            note: 'Skip the first command if uv is already installed. Open a new terminal afterwards so ~/.local/bin is on the PATH.',
        });
    }
    if (failed.has('sdk') || failed.has('toolchain')) {
        steps.push({
            title: `The Pebble SDK (as ${user})`, shell: 'wsl',
            commands: pins.sdk.version === 'latest' ? ['pebble sdk install latest'] : [`pebble sdk install ${pins.sdk.version}`, `pebble sdk activate ${pins.sdk.version}`],
            note: failed.has('toolchain') && !failed.has('sdk') ? `The SDK is there but its compiler or emulator is not: "pebble sdk uninstall <version>" first, then install it again.` : undefined,
        });
    }
    const unfixable = rows.filter(r => ['wsl', 'distro', 'user', 'drives', 'system'].includes(r.id) && r.status !== 'passed' && !NOT_RUN.has(r.status));
    for (const r of unfixable) {
        steps.push({ title: `${r.label}: ${r.detail}`, shell: r.fix?.shell ?? 'wsl', commands: r.fix?.commands ?? [], note: r.fix?.note });
    }
    const links = new Map<string, CheckLink>();
    for (const r of rows) { if (r.status !== 'passed' && !NOT_RUN.has(r.status)) { r.fix?.links.forEach(l => links.set(l.url, l)); } }
    return {
        intro: 'Pebble Workbench does not install or change anything in a distribution it did not create. To use this one, run these steps yourself, then choose Rescan.',
        steps, links: [...links.values()],
    };
}
