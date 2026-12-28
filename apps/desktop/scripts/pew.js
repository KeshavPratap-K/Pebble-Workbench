// The terminal command `pew` (long name: `pebble-workbench`). The launchers in the app's bin folder run this file with
// the app's own executable as Node.js (ELECTRON_RUN_AS_NODE). It answers --help and --version, checks the path, and
// starts the app on its own, so that the terminal is free at once. The app itself decides about the window.
// For `pew pebble` a launcher sets PEW_RESOLVE; the answer is then the command that the launcher runs (pew-pebble.ts).
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const WINDOWS = process.platform === 'win32';
const help = version => `Pebble Workbench ${version}
pew! pew! pew!..

Usage: pew [file or folder]
       pew pebble <command>

Open Pebble Workbench:
  pew                    Open the last project, or a new window if it is running
  pew .                  Open the current folder
  pew <folder>           Open a folder
  pew <file>             Open a file, with its folder as the project

Run the Pebble tool in this terminal:
  pew pebble <command>   Run any Pebble command in the current folder
  pew pebble --help      List all Pebble commands

Options:
  -h, --help             Show this help
  -v, --version          Show the version

Examples:
  pew .
  pew pebble build
  pew pebble install --emulator emery

pebble-workbench is the long name of this command.
`;

/** The arguments in PEW_COMMAND_LINE as they were typed. */
const typed = commandLine => commandLine.replace(/^"?[^"]*"/, '').replace(/"\s*$/, '');

/**
 * The arguments as file names and options. pew.cmd passes them in PEW_COMMAND_LINE, as `"<path>\pew.cmd" <arguments>"`:
 * PowerShell starts it through cmd.exe without quoting `&` or `%`, and this is the text after `cmd.exe /c "`.
 * No Windows file name has a quote, so quotes there only group. For `pew pebble` they count: splitWindowsArguments.
 */
function readArguments(argv, commandLine) {
    if (commandLine !== undefined) {
        return (typed(commandLine).match(/(?:[^\s"]|"[^"]*(?:"|$))+/g) ?? []).map(a => a.replaceAll('"', ''));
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
    // The word help is a file name when there is such a file, and always after -- or as ./help.
    const word = files.length === 1 && files[0] === 'help' && end === args.length && !fs.existsSync('help');
    if (word || options.some(o => ['-h', '-help', '--help'].includes(o))) { return { text: help(version) }; }
    if (options.some(o => ['-v', '-version', '--version'].includes(o))) { return { text: `Pebble Workbench ${version}\n` }; }
    const unknown = options.find(o => !o.startsWith('--'));
    if (unknown !== undefined) { return { error: `unknown option "${unknown}".\nRun "pew --help" to see what you can use.` }; }
    if (files.length > 1) { return { error: 'only one file or folder can be opened at a time. Put quotes around a path with spaces.' }; }
    if (files.length && !fs.existsSync(files[0])) { return { error: `there is no file or folder "${files[0]}".` }; }
    // Options with two dashes (--name=value) are for Electron. The path is absolute and first, so none of them can take it as a value.
    return { args: [...files.map(f => path.resolve(f)), ...options] };
}

/** Why the app could not show a window; it could only say so in a log that nobody sees. */
function cannotStart(options) {
    if (process.platform !== 'linux') { return undefined; }
    if (process.getuid() === 0 && !options.includes('--no-sandbox')) { return 'Pebble Workbench does not run as root. Run pew without sudo.'; }
    return process.env.DISPLAY || process.env.WAYLAND_DISPLAY ? undefined : 'there is no graphical display in this terminal.';
}

/** Prints one line for the launcher: `run <command>`, `fail <message>`, or `open` when this is not `pew pebble`. */
async function resolve(shell, argv, commandLine) {
    if (readArguments(argv, commandLine)[0] !== 'pebble') { return 'open'; }
    try {
        const { pewPebble, splitWindowsArguments } = require('../lib/backend/pew-pebble.cjs');
        const [, ...args] = commandLine === undefined ? argv : splitWindowsArguments(typed(commandLine));
        return `run ${await pewPebble({ args, shell, cwd: process.cwd() })}`;
    } catch (e) {
        return `fail pew: ${e.message.split('\n')[0]}`;
    }
}

function main() {
    const { ELECTRON_RUN_AS_NODE: _node, PEW_COMMAND_LINE: commandLine, PEW_RESOLVE: shell, ...env } = process.env;
    if (shell) { void resolve(shell, process.argv.slice(2), commandLine).then(line => process.stdout.write(`${line}\n`)); return; }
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
