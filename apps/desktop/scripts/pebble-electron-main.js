// Electron entry point (pattern of the Theia IDE's theia-electron-main.js): point Theia at the
// bundled VS Code extensions and tell the Pebble core where the installed resources are, then start
// Theia's generated main.
const path = require('path');

// Packaged with asar, __dirname is inside app.asar; extraResources live in <resources>/app/... and
// <resources>/{runtime,docs,...}. From a source checkout, use the app folder.
const packaged = __dirname.includes('.asar');
const appDir = packaged ? path.join(process.resourcesPath, 'app') : path.resolve(__dirname, '..');

// The downloaded extensions, and our own (only grammars, which colour the names of the Pebble SDK).
process.env.THEIA_DEFAULT_PLUGINS = [path.join(appDir, 'plugins'), packaged ? path.join(appDir, 'extensions') : path.join(appDir, 'resources', 'extensions')]
    .map(folder => `local-dir:${folder}`).join(',');
// Window and taskbar icon, set on every window by @pebble-workbench/theia's electron-main module.
process.env.PEBBLE_WORKBENCH_ICON = packaged
    ? path.join(process.resourcesPath, 'app.asar.unpacked', 'resources', 'branding', 'icon-256.png')
    : path.resolve(__dirname, '..', 'resources', 'branding', 'icon-256.png');
// Skills shipped with the IDE (core's skills.ts reads them; nothing is installed without a click).
process.env.PEBBLE_WORKBENCH_SKILLS = packaged
    ? path.join(process.resourcesPath, 'skills')
    : path.resolve(__dirname, '..', 'resources', 'skills');
if (packaged) {
    // Used by @pebble-workbench/core to name the bundled runtime setup script in its guidance.
    process.env.PEBBLE_WORKBENCH_RESOURCES = process.resourcesPath;
    // Node keeps the compiled code of the main process and the backend (pebble-electron-main-module passes the folder on).
    process.env.PEBBLE_WORKBENCH_COMPILE_CACHE = path.join(require('electron').app.getPath('userData'), 'compile-cache');
    require('module').enableCompileCache(process.env.PEBBLE_WORKBENCH_COMPILE_CACHE);
}

if (process.platform === 'linux') {
    // Chromium's spelling checker downloads its dictionaries from Google there; Windows and macOS have their own.
    // Turning it off is not enough: the download also starts then, unless there is no language.
    require('electron').app.on('session-created', session => { session.setSpellCheckerLanguages([]); session.setSpellCheckerEnabled(false); });
}

require('../lib/backend/electron-main');
