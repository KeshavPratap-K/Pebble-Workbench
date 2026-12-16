/**
 * What clangd needs from a Pebble project: compile_commands.json, written by the official
 * `pebble compile-commands` for one platform. Here only: when to run it again, and entries for headers.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface CppContext {
    /** The platform whose flags are wanted. */
    platform: string;
    /** The active SDK, when known. */
    sdk?: string;
    /** HOME of the runtime user, where the SDK and its compiler are. */
    home?: string;
}

interface Entry { directory: string; file: string; arguments: string[]; output?: string }

/** The path of a Windows drive path inside WSL. */
const linux = (file: string): string => file.replace(/^([A-Za-z]):/, (_, d: string) => `/mnt/${d.toLowerCase()}`).replace(/\\/g, '/');

function readDatabase(projectDir: string): Entry[] | undefined {
    try {
        const db = JSON.parse(fs.readFileSync(path.win32.join(projectDir, 'compile_commands.json'), 'utf8')) as Entry[];
        return Array.isArray(db) && db.every(e => typeof e?.file === 'string') ? db : undefined;
    } catch { return undefined; }
}

/** Files below the project's src folder with this extension, relative to the project, with "/". */
export function sourceFiles(projectDir: string, extension: '.c' | '.h'): string[] {
    try {
        return (fs.readdirSync(path.win32.join(projectDir, 'src'), { recursive: true }) as string[])
            .map(f => `src/${f.replace(/\\/g, '/')}`).filter(f => f.endsWith(extension) && !f.includes('/node_modules/')).sort();
    } catch { return []; }
}

/** Why compile_commands.json has to be written again, or undefined when it still fits. */
export function compileCommandsStale(projectDir: string, context: CppContext): string | undefined {
    const file = path.win32.join(projectDir, 'compile_commands.json');
    if (!fs.existsSync(file)) { return 'there is none yet'; }
    const db = readDatabase(projectDir);
    if (!db) { return 'it cannot be read'; }
    const compiler = db.find(e => e.arguments?.[0]?.includes('arm-none-eabi'))?.arguments[0];
    // Not written for a Pebble toolchain: the user's own database stays.
    if (!compiler) { return undefined; }
    const mtime = (f: string) => fs.existsSync(f) ? fs.statSync(f).mtimeMs : 0;
    const changed = ['package.json', 'wscript'].find(f => mtime(path.win32.join(projectDir, f)) > mtime(file));
    if (changed) { return `${changed} changed`; }
    const build = `${linux(projectDir)}/build`;
    if (db[0].directory.toLowerCase() !== build.toLowerCase()) { return 'it was written for another folder'; }
    if (!db[0].arguments.includes(`-DPBL_PLATFORM_${context.platform.toUpperCase()}`)) { return `the target is now ${context.platform}`; }
    if (context.sdk && !compiler.includes(`/SDKs/${context.sdk}/`)) { return `the active SDK is now ${context.sdk}`; }
    if (context.home && !compiler.startsWith(`${context.home}/`)) { return 'the runtime changed'; }
    // pebble.h includes this generated header; `pebble clean` removes it.
    if (!fs.existsSync(path.win32.join(projectDir, 'build', context.platform, 'src', 'resource_ids.auto.h'))) { return 'the generated headers are missing'; }
    const listed = new Set(db.map(e => e.file.toLowerCase()));
    return sourceFiles(projectDir, '.c').some(f => !listed.has(`${linux(projectDir)}/${f}`.toLowerCase())) ? 'there are new source files' : undefined;
}

/** Warnings that only mean that a header is looked at without the file that includes it. */
const HEADER_FLAGS = ['-include', 'pebble.h', '-Wno-unused-function', '-Wno-unused-const-variable', '-Wno-unused-variable'];

/**
 * clangd analyses an open header on its own, while the build only compiles it inside a source file that
 * has already included pebble.h. This gives every header under src/ its own entry that includes it
 * first. A header that needs more from its includer still shows errors. Returns whether the file changed.
 */
export function addHeaderEntries(projectDir: string): boolean {
    const db = readDatabase(projectDir);
    if (!db) { return false; }
    const root = linux(projectDir);
    const model = db.find(e => e.arguments?.[0]?.includes('arm-none-eabi') && e.file.toLowerCase().startsWith(`${root}/src/`.toLowerCase()) && e.file.endsWith('.c'));
    if (!model) { return false; }
    const flags = model.arguments.filter(a => a !== model.file && a !== '-c' && !a.startsWith('-o'));
    const headers = sourceFiles(projectDir, '.h').map(f => `${root}/${f}`).map(file => ({
        directory: model.directory, file, arguments: [...flags, ...HEADER_FLAGS, '-xc-header', file],
    }));
    const next = [...db.filter(e => !e.file.endsWith('.h')), ...headers];
    if (JSON.stringify(next) === JSON.stringify(db)) { return false; }
    fs.writeFileSync(path.win32.join(projectDir, 'compile_commands.json'), JSON.stringify(next, undefined, 2) + '\n');
    return true;
}
