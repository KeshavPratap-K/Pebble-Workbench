// Fails when source maps, which the installed app does not need, are in the package. build-setup.ps1 runs it
// after packaging, so the release workflow does too; build-deb.sh runs it for the Linux package.
//
//   node release/check-package.mjs [unpacked app folder, default dist/desktop/win-unpacked, on Linux linux-unpacked]
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = path.resolve(process.argv[2] ?? path.join(ROOT, 'dist', 'desktop', process.platform === 'linux' ? 'linux-unpacked' : 'win-unpacked'));
// electron-builder's own archive reader.
const asar = createRequire(createRequire(path.join(ROOT, 'apps', 'desktop', 'package.json')).resolve('electron-builder'))('@electron/asar');

const archive = path.join(app, 'resources', 'app.asar');
const packed = asar.listPackage(archive).map(f => f.replaceAll('\\', '/'));
const loose = fs.readdirSync(app, { recursive: true }).map(f => f.replaceAll('\\', '/'));

const problems = [];
// Proves that the archive was read, so an empty list cannot pass.
if (!packed.includes('/lib/backend/main.js')) { problems.push('app.asar has no lib/backend/main.js'); }
const maps = [...packed.map(f => `app.asar${f}`), ...loose].filter(f => f.endsWith('.map'));
if (maps.length) { problems.push(`${maps.length} source maps: ${maps.slice(0, 5).join(', ')}${maps.length > 5 ? ', ...' : ''}`); }
// The command pew. A checkout with CRLF line endings would break the shell scripts.
for (const f of ['bin/pew', 'bin/pebble-workbench', ...(process.platform === 'win32' ? ['bin/pew.cmd', 'bin/pebble-workbench.cmd', 'resources/user-path.ps1'] : [])]) {
    if (!loose.includes(f)) { problems.push(`${f} is missing`); } else if (!path.extname(f) && fs.readFileSync(path.join(app, f)).includes('\r')) { problems.push(`${f} has CRLF line endings`); }
}
for (const f of ['/scripts/pew.js', '/lib/backend/pew-pebble.cjs']) { if (!packed.includes(f)) { problems.push(`app.asar has no ${f.slice(1)}`); } }
// Without the profile, Ubuntu 24.04 does not let the app start its sandbox.
if (process.platform === 'linux') {
    for (const f of ['chrome-sandbox', 'resources/apparmor-profile']) { if (!loose.includes(f)) { problems.push(`${f} is missing`); } }
}

if (problems.length) {
    console.error(`Unexpected package contents in ${app}:\n${problems.map(p => `- ${p}`).join('\n')}`);
    process.exit(1);
}
const size = loose.reduce((sum, f) => { const s = fs.statSync(path.join(app, f)); return s.isFile() ? sum + s.size : sum; }, 0);
console.log(`Package contents ok: no source maps, ${Math.round(size / 1e6)} MB unpacked.`);
