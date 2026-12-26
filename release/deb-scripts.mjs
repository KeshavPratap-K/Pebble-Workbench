// Writes the Linux package's install and removal scripts to dist/deb: electron-builder's own scripts, unchanged, with
// the parts in release/deb/ in front. `npm run package` runs it, and electron-builder.yml names the results.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const builder = createRequire(path.join(ROOT, 'apps', 'desktop', 'package.json')).resolve('electron-builder');
const templates = path.join(path.dirname(createRequire(builder).resolve('app-builder-lib/package.json')), 'templates', 'linux');
const out = path.join(ROOT, 'dist', 'deb');
const SHEBANG = '#!/bin/bash\n';

fs.mkdirSync(out, { recursive: true });
for (const name of ['after-install', 'after-remove']) {
    const text = file => fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
    const template = text(path.join(templates, `${name}.tpl`));
    if (!template.startsWith(SHEBANG)) { throw new Error(`electron-builder's ${name}.tpl does not start with ${SHEBANG.trim()}`); }
    // In front: the exit code of electron-builder's script stays the result.
    fs.writeFileSync(path.join(out, `${name}.sh`), SHEBANG + text(path.join(ROOT, 'release', 'deb', `${name}.sh`)) + template.slice(SHEBANG.length));
}
