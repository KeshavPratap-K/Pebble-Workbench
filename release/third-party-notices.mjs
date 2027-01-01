// Generates THIRD-PARTY-NOTICES.txt and a JSON summary for the desktop app's production npm
// dependencies (bundled into the installer by esbuild) and the pinned VS Code extensions.
// Facts for the license review, not a legal conclusion.
// Usage: node release/third-party-notices.mjs <outDir>
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.resolve(process.argv[2] ?? path.join(repo, 'dist', 'notices'));
fs.mkdirSync(outDir, { recursive: true });

// Production closure of apps/desktop from package-lock.json, resolved like Node does (nearest
// node_modules first, then parents; workspace links followed). Dev dependencies are not followed.
const lock = JSON.parse(fs.readFileSync(path.join(repo, 'package-lock.json'), 'utf8')).packages;
const resolveDep = (from, name) => {
    for (let dir = from; ; dir = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/node_modules/') >= 0 ? dir.lastIndexOf('/node_modules/') : dir.lastIndexOf('/')) : '') {
        const key = dir ? `${dir}/node_modules/${name}` : `node_modules/${name}`;
        if (lock[key]) { return lock[key].link ? lock[key].resolved : key; }
        if (!dir) { return undefined; }
    }
};
const packages = new Map();
const missing = [];
(function walk(key) {
    const entry = lock[key];
    for (const name of Object.keys({ ...entry.dependencies, ...entry.optionalDependencies })) {
        const dep = resolveDep(key, name);
        if (!dep) { if (!entry.optionalDependencies?.[name]) { missing.push(`${name} (from ${key})`); } continue; }
        if (packages.has(dep) || !fs.existsSync(path.join(repo, dep, 'package.json'))) { continue; }
        packages.set(dep, true);
        walk(dep);
    }
})('apps/desktop');
if (missing.length) { console.warn('unresolved:', missing.join(', ')); }

const LICENSE_FILE = /^(licen[cs]e|copying|notice)([.-].*)?$/i;
// package.json says nothing, the shipped license file is MIT (Fabio Spampinato).
const LICENSE_OVERRIDES = { 'khroma@2.1.0': 'MIT (license file; no license field in package.json)' };
const licenseOf = pkg => {
    if (LICENSE_OVERRIDES[`${pkg.name}@${pkg.version}`]) { return LICENSE_OVERRIDES[`${pkg.name}@${pkg.version}`]; }
    const l = pkg.license ?? pkg.licenses;
    if (typeof l === 'string') { return l; }
    if (Array.isArray(l)) { return l.map(x => x.type ?? x).join(' OR '); }
    if (l && typeof l === 'object') { return l.type ?? 'UNKNOWN'; }
    return 'UNKNOWN';
};
// Texts added for packages whose tarball has no license file (third-party/licenses/<name>@<version>/, origin in
// sources.json), and Theia's own text, which covers the @theia/* packages.
const supplementDir = path.join(repo, 'third-party', 'licenses');
const sourceNotes = Object.fromEntries(JSON.parse(fs.readFileSync(path.join(supplementDir, 'sources.json'), 'utf8')).filter(r => r.note?.startsWith('standard text')).map(r => [r.package, r.note]));
const supplementOf = (name, version) => {
    const dir = path.join(supplementDir, `${name.replace('/', '__')}@${version}`);
    return fs.existsSync(dir) ? fs.readdirSync(dir).map(f => path.join(dir, f)) : [];
};
const readmeOf = dir => fs.readdirSync(dir).find(f => /^readme(\.md|\.markdown|\.txt)?$/i.test(f));
// The MIT text some authors put in their README instead of a LICENSE file: from the copyright line through
// the end of the warranty paragraph. Nothing is written for a README without it.
const licenseFromReadme = file => {
    const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
    const m = /^(\(The MIT License\)\n\n)?Copyright \(c\)[^\n]*\n\nPermission is hereby granted[\s\S]*?OTHER DEALINGS IN\s+THE SOFTWARE\.?/m.exec(text);
    return m ? m[0] : undefined;
};
const theiaDir = path.join(repo, 'third-party', 'theia');
const entries = [];
for (const rel of packages.keys()) {
    const dir = path.join(repo, rel);
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const files = fs.readdirSync(dir).filter(f => LICENSE_FILE.test(f) && fs.statSync(path.join(dir, f)).isFile());
    entries.push({ rel, name: pkg.name, version: pkg.version, license: licenseOf(pkg), files: files.map(f => path.join(dir, f)), repository: typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url, readme: readmeOf(dir) });
}
// Pinned VS Code extensions (apps/desktop/plugins, downloaded by `npm run download:plugins`).
const pluginsDir = path.join(repo, 'apps', 'desktop', 'plugins');
if (fs.existsSync(pluginsDir)) {
    for (const id of fs.readdirSync(pluginsDir)) {
        const ext = path.join(pluginsDir, id, 'extension');
        const pkg = JSON.parse(fs.readFileSync(path.join(ext, 'package.json'), 'utf8'));
        const files = fs.readdirSync(ext).filter(f => LICENSE_FILE.test(f) || /^LICENSE-vscode/i.test(f) || /^THIRDPARTY/i.test(f));
        // Bundled packages that carry their own license (prettier-vscode ships Prettier).
        const modules = path.join(ext, 'node_modules');
        for (const m of fs.existsSync(modules) ? fs.readdirSync(modules) : []) {
            const dir = path.join(modules, m);
            if (fs.statSync(dir).isDirectory() && !m.startsWith('@')) {
                for (const f of fs.readdirSync(dir).filter(f => LICENSE_FILE.test(f) || /^THIRD-PARTY-NOTICES/i.test(f))) { files.push(path.join('node_modules', m, f)); }
            }
        }
        const license = /SEE LICENSE IN/i.test(licenseOf(pkg)) ? 'MIT (LICENSE-vscode.txt)' : licenseOf(pkg);
        entries.push({ name: `${id} (VS Code extension)`, version: pkg.version, license, files: files.map(f => path.join(ext, f)), repository: pkg.repository?.url ?? pkg.repository });
    }
}
for (const e of entries) {
    if (e.files.length || e.texts) { continue; }
    if (e.name.startsWith('@theia/')) { e.theia = true; continue; }
    const added = supplementOf(e.name, e.version);
    if (added.length) { e.files = added; e.supplemental = true; continue; }
    const readme = e.readme && licenseFromReadme(path.join(repo, e.rel, e.readme));
    if (readme) { e.texts = [{ label: `${e.readme} (license section)`, body: readme }]; }
}
entries.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));

const byLicense = {};
for (const e of entries) { byLicense[e.license] = (byLicense[e.license] ?? 0) + 1; }
const copyleftOrSourceOffer = entries.filter(e => /GPL|EPL|MPL|CDDL|EUPL/i.test(e.license)).map(e => `${e.name}@${e.version} (${e.license})`);
const unknown = entries.filter(e => /UNKNOWN|UNLICENSED|SEE LICENSE/i.test(e.license)).map(e => `${e.name}@${e.version} (${e.license})`);
const noText = entries.filter(e => e.files.length === 0 && !e.texts && !e.theia && !e.name.startsWith('@pebble-workbench/')).map(e => `${e.name}@${e.version} (${e.license})${e.rel ? ` ${e.rel}` : ""}`);

let text = 'Pebble Workbench desktop - third-party notices\n' +
    'Generated by release/third-party-notices.mjs from the installed production dependencies.\n\n';
const section = (title, body) => `${'='.repeat(78)}\n${title}\n\n${body.trim()}\n\n`;
// NSIS is part of the Windows installer only.
const WINDOWS = process.platform === 'win32';
const notes = fs.readFileSync(path.join(repo, 'third-party', 'source-notes.txt'), 'utf8').replace(/\r\n/g, '\n').split(/\n\n(?=\S)/);
text += section('Source code, rebuild and election notes', notes.filter(n => WINDOWS || !n.startsWith('NSIS ')).join('\n\n'));
text += section('Eclipse Theia: Eclipse Public License 2.0 (LICENSE-EPL, tag v1.78.0)', fs.readFileSync(path.join(theiaDir, 'LICENSE-EPL'), 'utf8'));
text += section('Eclipse Theia: notices (NOTICE.md, tag v1.78.0)', fs.readFileSync(path.join(theiaDir, 'NOTICE.md'), 'utf8'));
if (WINDOWS) { text += section('NSIS: license (COPYING)', fs.readFileSync(path.join(repo, 'third-party', 'nsis', 'COPYING.txt'), 'utf8')); }
text += section('VS Code built-in extensions: third-party notices (ThirdPartyNotices.txt, tag 1.95.3)', fs.readFileSync(path.join(repo, 'third-party', 'vscode', 'ThirdPartyNotices.txt'), 'utf8'));
text += section('Pebble iconography (application icon): Apache License 2.0', fs.readFileSync(path.join(repo, 'LICENSES', 'Apache-2.0.txt'), 'utf8'));
text += section('Barlow Condensed (splash screen): SIL Open Font License 1.1', fs.readFileSync(path.join(repo, 'apps', 'desktop', 'resources', 'fonts', 'barlow-condensed-license.txt'), 'utf8'));
for (const e of entries) {
    text += `${'='.repeat(78)}\n${e.name} ${e.version}\nLicense: ${e.license}\n${e.repository ? `Source: ${e.repository}\n` : ''}`;
    for (const f of e.files) { text += `\n--- ${path.basename(f)} ---\n${fs.readFileSync(f, 'utf8').trim()}\n`; }
    for (const t of e.texts ?? []) { text += `\n--- ${t.label} ---\n${t.body}\n`; }
    if (e.theia) { text += '\nEclipse Theia package: licensed EPL-2.0 (elected); the license and notices are in the Eclipse Theia sections above.\n'; }
    else if (e.name.startsWith('@pebble-workbench/')) { text += '\nPebble Workbench code: EPL-2.0 (see LICENSE).\n'; }
    else if (e.files.length === 0 && !e.texts) { text += '(no license text available)\n'; }
    if (e.supplemental) { text += `(${sourceNotes[`${e.name}@${e.version}`] ?? 'the license text above was added from the package repository'}; see third-party/licenses/sources.json)\n`; }
    text += '\n';
}
fs.writeFileSync(path.join(outDir, 'THIRD-PARTY-NOTICES.txt'), text);
const summary = { generated: new Date().toISOString(), total: entries.length, byLicense, copyleftOrSourceOffer, unknown, noLicenseText: noText };
fs.writeFileSync(path.join(outDir, 'notices-summary.json'), JSON.stringify(summary, undefined, 2) + '\n');
console.log(JSON.stringify({ total: summary.total, licenses: Object.keys(byLicense).length, copyleftOrSourceOffer: copyleftOrSourceOffer.length, unknown: unknown.length, noLicenseText: noText.length, outDir }));
