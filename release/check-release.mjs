// Fails unless the files of a release belong together: the names, the version, the checksums, the update feeds that
// installed apps read (latest.yml on Windows, latest-linux.yml on Linux, for both update channels), and the Linux
// install script, which must be the one of this checkout.
//
//   node release/check-release.mjs <folder> <version> [windows|linux]
//
// With a system, that system's files are checked in its build folder (dist/desktop) and other files are ignored.
// Without one, the folder must hold the files of every system and nothing else. The release workflow does both.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

const [folder, version, system] = process.argv.slice(2);
if (!folder || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version ?? '') || ![undefined, 'windows', 'linux'].includes(system)) {
    console.error('Usage: node release/check-release.mjs <folder> <version> [windows|linux]');
    process.exit(2);
}
const problems = [], SCRIPT = 'install-linux.sh';
/** The file's content; undefined, and a problem, when it is missing or empty. */
const read = name => {
    const file = path.join(folder, name);
    const data = fs.existsSync(file) ? fs.readFileSync(file) : undefined;
    if (!data?.length) { problems.push(`${name} is ${data ? 'empty' : 'missing'}`); return undefined; }
    return data;
};
const text = name => read(name)?.toString('utf8').replaceAll('\r\n', '\n');

/** A package, its .sha256 file (`separator` as its build script writes it) and its update feed. */
function checkPackage(name, feed, separator) {
    const data = read(name), sum = text(`${name}.sha256`), yml = text(feed);
    if (!data) { return undefined; }
    const sha256 = createHash('sha256').update(data).digest('hex'), sha512 = createHash('sha512').update(data).digest('base64');
    if (sum && sum !== `${sha256}${separator}${name}\n`) { problems.push(`${name}.sha256 does not match ${name}`); }
    // The whole file, as electron-builder writes it, so that nothing unexpected gets into the feed.
    const expected = `version: ${version}\nfiles:\n  - url: ${name}\n    sha512: ${sha512}\n    size: ${data.length}\npath: ${name}\nsha512: ${sha512}\n`;
    const [found, date] = yml?.split(/^(?=releaseDate: )/m) ?? [];
    if (yml && found !== expected) {
        const lines = expected.split('\n'), other = found.split('\n');
        const at = Array.from({ length: Math.max(lines.length, other.length) }, (_, i) => i).find(i => lines[i] !== other[i]);
        problems.push(`${feed}, line ${at + 1}: expected "${lines[at] ?? ''}", found "${other[at] ?? ''}"`);
    }
    if (yml && !/^releaseDate: '\d{4}-\d\d-\d\dT[\d:.]+Z'\n$/.test(date ?? '')) { problems.push(`${feed} has no valid releaseDate as its last line`); }
    return data;
}

const setup = `Pebble-Workbench-Setup-${version}.exe`, deb = `pebble-workbench_${version}_amd64.deb`;
const systems = {
    windows: {
        files: [setup, `${setup}.sha256`, `${setup}.blockmap`, 'latest.yml'],
        check() {
            const data = checkPackage(setup, 'latest.yml', ' *'), blockmap = read(`${setup}.blockmap`);
            if (!data || !blockmap) { return; }
            // The sizes of the installer's blocks, for downloads of only what changed.
            let size;
            try { size = JSON.parse(gunzipSync(blockmap)).files[0].sizes.reduce((sum, n) => sum + n, 0); } catch { /* reported below */ }
            if (size !== data.length) { problems.push(`${setup}.blockmap does not match ${setup}`); }
        },
    },
    linux: {
        files: [deb, `${deb}.sha256`, 'latest-linux.yml', SCRIPT],
        check() {
            checkPackage(deb, 'latest-linux.yml', '  ');
            const script = read(SCRIPT);
            if (script && !script.equals(fs.readFileSync(new URL(SCRIPT, import.meta.url)))) { problems.push(`${SCRIPT} is not release/${SCRIPT}`); }
            if (script?.includes('\r')) { problems.push(`${SCRIPT} has CRLF line endings`); }
        },
    },
};
const chosen = system ? [systems[system]] : Object.values(systems), files = chosen.flatMap(s => s.files);
if (!system) {
    const extra = fs.existsSync(folder) ? fs.readdirSync(folder).filter(f => !files.includes(f)) : [];
    if (extra.length) { problems.push(`unexpected files: ${extra.join(', ')}`); }
}
chosen.forEach(s => { s.check(); });

if (problems.length) {
    console.error(`The release files in ${folder} are not right for ${version}:\n${problems.map(p => `- ${p}`).join('\n')}`);
    process.exit(1);
}
console.log(`Release files ok for ${version}:\n${files.map(f => `- ${f} (${fs.statSync(path.join(folder, f)).size} bytes)`).join('\n')}`);
