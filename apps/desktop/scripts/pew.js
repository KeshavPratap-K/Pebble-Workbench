// The terminal command `pew` (long name: `pebble-workbench`). The launchers in the app's bin folder run this file with
// the app's own executable as Node.js (ELECTRON_RUN_AS_NODE). It answers --help and --version, checks the path, and
// starts the app on its own, so that the terminal is free at once. The app itself decides about the window.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const WINDOWS = process.platform === 'win32';
const HELP = `Usage: pew [file or folder]

  pew             open the last project, or a new window if Pebble Workbench is running
  pew .           open the current folder
  pew <folder>    open a folder
  pew <file>      open a file, with its folder as the project

  -h, --help      show this help
  -v, --version   show the version

pebble-workbench is the long name of the same command.
`;

/**
 * The arguments. PowerShell starts pew.cmd through cmd.exe without quoting `&` or `%`, so pew.cmd passes its original
 * command line in PEW_COMMAND_LINE instead: the text after `cmd.exe /c "`, which is `"<path>\pew.cmd" <arguments>"`.
 * No Windows file name has a quote, so quotes there only group.
 */
function readArguments(argv, commandLine) {
    if (commandLine !== undefined) {
        const rest = commandLine.replace(/^"?[^"]*"/, '').replace(/"\s*$/, '');
        return (rest.match(/(?:[^\s"]|"[^"]*(?:"|$))+/g) ?? []).map(a => a.replaceAll('"', ''));
    }
    // "C:\My Folder\" arrives as `C:\My Folder"`: Windows programs read \" as a quote.
    return WINDOWS ? argv.map(a => a.replace(/"$/, '\\')) : argv;
}

/** What to do: `text` to print, `error` to print and fail, or `args` for the app. */
function plan(args, version) {
    const end = args.includes('--') ? args.indexOf('--') : args.length;
    const isOption = (a, i) => i < end && a.startsWith('-');
    const options = args.filter(isOption);
    const files = args.filter((a, i) => i !== end && !isOption(a, i));
    if (options.some(o => o === '-h' || o === '--help')) { return { text: HELP }; }
    if (options.some(o => o === '-v' || o === '--version')) { return { text: `Pebble Workbench ${version}\n` }; }
    if (files.length > 1) { return { error: 'only one file or folder can be opened at a time. Put quotes around a path with spaces.' }; }
    if (files.length && !fs.existsSync(files[0])) { return { error: `there is no file or folder "${files[0]}".` }; }
    // Other options (--name=value) are for Electron. The path is absolute and first, so none of them can take it as a value.
    return { args: [...files.map(f => path.resolve(f)), ...options] };
}

/** Why the app could not show a window; it could only say so in a log that nobody sees. */
function cannotStart(options) {
    if (process.platform !== 'linux') { return undefined; }
    if (process.getuid() === 0 && !options.includes('--no-sandbox')) { return 'Pebble Workbench does not run as root. Run pew without sudo.'; }
    return process.env.DISPLAY || process.env.WAYLAND_DISPLAY ? undefined : 'there is no graphical display in this terminal.';
}

function main() {
    const { ELECTRON_RUN_AS_NODE: _node, PEW_COMMAND_LINE: commandLine, ...env } = process.env;
    const { text, error, args } = plan(readArguments(process.argv.slice(2), commandLine), require('../package.json').version);
    if (text) { process.stdout.write(text); return; }
    const fail = message => { process.stderr.write(`pew: ${message}\n`); process.exitCode = 1; };
    const problem = error ?? cannotStart(args);
    if (problem) { fail(problem); return; }
    // Not in the terminal's folder: on Windows, that folder could not be renamed or deleted while the app runs.
    const app = spawn(process.execPath, args, { cwd: path.dirname(process.execPath), detached: true, stdio: 'ignore', env });
    app.on('error', e => fail(`Pebble Workbench did not start (${e.message}).`));
    app.unref();
}

if (require.main === module) { main(); }
module.exports = { readArguments, plan };
