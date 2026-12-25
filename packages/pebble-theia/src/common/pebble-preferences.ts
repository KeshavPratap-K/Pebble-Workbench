import { PreferenceSchema } from '@theia/core/lib/common/preferences/preference-schema';
import { PreferenceScope } from '@theia/core/lib/common/preferences/preference-scope';
import { isOSX, isWindows } from '@theia/core/lib/common/os';
import { AUTO_CHECK_UPDATES, AUTO_UPDATE } from './pebble-extensions-protocol.js';

export const STATUS_BAR_HIDDEN = 'pebble.statusBar.hidden';
/** 0.1.x AI Setup's choice; no longer registered, only removed by the AI panel's migration. */
export const AI_SETUP_PROVIDERS = 'pebble.ai.setup.providers';
/** The AI agent chosen in the AI panel: an official extension, or Theia's AI Chat with GitHub Copilot. */
export const AI_AGENT = 'pebble.ai.agent';
export type AiAgentId = 'claude-code' | 'codex' | 'copilot';
export const WINDOW_SCALING = 'pebble.window.scaling';
export const OPEN_FOLDERS_IN_NEW_WINDOW = 'pebble.window.openFoldersInNewWindow';
export type OpenFoldersInNewWindow = 'ask' | 'on' | 'off';
/** The in-app updater: `default`, `manual` or `none`; `stable` or `alpha`. */
export const UPDATE_MODE = 'pebble.update.mode';
export const UPDATE_CHANNEL = 'pebble.update.channel';

const SYSTEM = isWindows ? 'Windows' : 'system';

/** There is no installable app for macOS yet. */
const hidden = isOSX;

/** Registered in the frontend and the backend, as Theia needs it. */
export const pebblePreferenceSchema: PreferenceSchema = {
    properties: {
        [WINDOW_SCALING]: {
            type: 'string', enum: ['windows', 'resolution'], default: 'windows', scope: PreferenceScope.User,
            enumDescriptions: [`Follow the ${SYSTEM} display scale.`, `Size by screen resolution: the ${SYSTEM} scale counts only as far as the screen has pixels for it (none up to 1080 lines, 133 % at 1440, 200 % at 2160). Text and icons become smaller on scaled screens.`],
            markdownDescription: 'Interface size of the whole window. A [Window Zoom Level](command:workbench.action.openSettings?%22window.zoomLevel%22) you set (also with Zoom In and Zoom Out) wins; **View > Appearance > Reset Zoom** returns to this size.',
        },
        [OPEN_FOLDERS_IN_NEW_WINDOW]: {
            type: 'string', enum: ['ask', 'on', 'off'], default: 'ask', scope: PreferenceScope.User,
            enumDescriptions: ['Ask each time, with the option to remember the answer.', 'Open in a new window.', 'Open in this window.'],
            markdownDescription: 'Where **Open Folder** and **Open Recent** open a folder while another one is open, like VS Code\'s `window.openFoldersInNewWindow`. Replaces `#workspace.preserveWindow#` for them.',
        },
        [AUTO_CHECK_UPDATES]: {
            type: 'boolean', default: true, scope: PreferenceScope.User,
            markdownDescription: 'Look for updates of installed extensions when the Extensions view is first shown. Registries are configured under [Manage Extension Sources](command:pebble.extensions.manageSources).',
        },
        [AUTO_UPDATE]: {
            type: 'boolean', default: false, scope: PreferenceScope.User,
            description: 'Install extension updates as soon as they are found. Off: updates are listed and you choose.',
        },
        [AI_AGENT]: {
            type: 'string', enum: ['', 'claude-code', 'codex', 'copilot'], default: '', scope: PreferenceScope.User,
            enumDescriptions: ['None: the AI panel offers the choices.', 'The official Claude Code extension (Anthropic).', 'The official Codex extension (OpenAI).', 'Theia\'s AI Chat with GitHub Copilot.'],
            markdownDescription: 'The AI agent shown in the AI panel. Choose or switch it in the panel ([Switch AI Agent](command:pebble.ai.switch)), which also installs the extension.',
        },
        [UPDATE_MODE]: {
            hidden, type: 'string', enum: ['default', 'manual', 'none'], default: 'default', scope: PreferenceScope.User,
            enumDescriptions: isWindows
                ? ['Check for updates of Pebble Workbench and download them automatically; you choose when to restart.', 'Check only when you choose Help > Check for Updates…, and download only when you choose to.', 'Never check for updates.']
                : ['Check for new versions of Pebble Workbench and show when there is one; you download and install it.', 'Check only when you choose Help > Check for Updates….', 'Never check for updates.'],
            markdownDescription: 'Updates of Pebble Workbench itself. Only an installed release checks for updates; a build without an update feed never does.',
        },
        [UPDATE_CHANNEL]: {
            hidden, type: 'string', enum: ['stable', 'alpha'], default: 'alpha', scope: PreferenceScope.User,
            enumDescriptions: ['Releases only.', 'Releases and pre-releases (alpha versions).'],
            description: 'Which releases of Pebble Workbench are offered as updates.',
        },
        [STATUS_BAR_HIDDEN]: {
            type: 'array', items: { type: 'string' },
            default: ['editor-status-eol', 'editor-language-status-items', 'prettier.status', 'bottom-panel-toggle'],
            description: 'Status bar items that are not shown. Remove an entry to show it: "editor-status-eol" (line endings), "editor-language-status-items" (language service details), "prettier.status" (Prettier) and "bottom-panel-toggle". Their commands stay in the Command Palette and the menus.',
        },
    },
};
