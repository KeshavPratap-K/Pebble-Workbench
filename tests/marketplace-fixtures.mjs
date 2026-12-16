// Test packages and a small Open VSX compatible registry on localhost, for repeatable marketplace checks:
// several sources, failures, versions and broken packages. Not a registry for real use.
import http from 'node:http';
import zlib from 'node:zlib';

/** A ZIP file from { path: text or Buffer }. */
export function zip(files) {
    const locals = [], central = [];
    let offset = 0;
    for (const [name, content] of Object.entries(files)) {
        const data = Buffer.from(content), packed = zlib.deflateRawSync(data), file = Buffer.from(name), crc = zlib.crc32(data);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
        local.writeUInt32LE(crc, 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(file.length, 26);
        const entry = Buffer.alloc(46);
        entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt16LE(8, 10);
        entry.writeUInt32LE(crc, 16); entry.writeUInt32LE(packed.length, 20); entry.writeUInt32LE(data.length, 24); entry.writeUInt16LE(file.length, 28); entry.writeUInt32LE(offset, 42);
        locals.push(local, file, packed);
        central.push(entry, file);
        offset += 30 + file.length + packed.length;
    }
    const directory = Buffer.concat(central), end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10);
    end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, directory, end]);
}

export const README = '# Test extension\n\nA fixture.\n\n<script>window.pebblePwned = 1</script>\n<img src="x" onerror="window.pebblePwned = 2">\n<a href="command:workbench.action.reloadWindow">run</a>\n';

/**
 * A test extension `<publisher>.<name>` (publisher `pebble-test` unless given): a command that says its version,
 * and a colour theme. `manifest` overrides package.json; `files` adds or replaces files of the package.
 */
export function vsix(name = 'hello', version = '1.0.0', { manifest = {}, files = {}, target, preRelease = false, publisher = 'pebble-test' } = {}) {
    const title = `Pebble Test ${name}`;
    const packageJson = {
        name, publisher, version, displayName: title, description: `Fixture extension ${name} of Pebble Workbench.`, license: 'MIT',
        engines: { vscode: '^1.80.0' }, main: './extension.js', activationEvents: ['onStartupFinished'], categories: ['Themes'],
        capabilities: { untrustedWorkspaces: { supported: false } },
        contributes: {
            commands: [{ command: `pebbleTest.${name}`, title: `Pebble Test: Say ${name}` }],
            themes: [{ label: `Pebble Test ${name} Theme`, uiTheme: 'vs-dark', path: './theme.json' }],
        },
        ...manifest,
    };
    const vsixmanifest = `<?xml version="1.0" encoding="utf-8"?><PackageManifest><Metadata><Identity Id="${name}" Version="${version}" Publisher="${publisher}"${target ? ` TargetPlatform="${target}"` : ''}/>`
        + `<Properties>${preRelease ? '<Property Id="Microsoft.VisualStudio.Code.PreRelease" Value="true"/>' : ''}</Properties></Metadata></PackageManifest>`;
    return zip({
        'extension.vsixmanifest': vsixmanifest,
        'extension/package.json': JSON.stringify(packageJson),
        'extension/extension.js': `const vscode = require('vscode');\nexports.activate = context => { context.subscriptions.push(vscode.commands.registerCommand('pebbleTest.${name}', () => vscode.window.showInformationMessage('${title} ${version} is active'))); };\n`,
        'extension/theme.json': JSON.stringify({ name: title, type: 'dark', colors: { 'editor.background': '#102030' }, tokenColors: [] }),
        'extension/README.md': README,
        ...files,
    });
}

/**
 * Serves `extensions`: [{ name, version, namespace?, preRelease?, engine?, options? }], newest first per name.
 * `server.mode` can be set to 'down' (500), 'html', 'auth' or 'slow'.
 */
export async function registry(extensions, { port = 0 } = {}) {
    const ns = e => e.namespace ?? 'pebble-test';
    const packages = new Map(extensions.map(e => [`${ns(e)}.${e.name}-${e.version}`, vsix(e.name, e.version, { ...e.options, publisher: ns(e) })]));
    const state = { mode: 'ok', requests: [], extra: new Map() };
    const server = http.createServer((request, response) => {
        const url = new URL(request.url, 'http://localhost');
        state.requests.push(url.pathname + url.search);
        const base = `http://127.0.0.1:${server.address().port}`;
        const send = (status, body, type = 'application/json', headers = {}) => { response.writeHead(status, { 'content-type': type, ...headers }); response.end(body); };
        const extra = state.extra.get(url.pathname);
        if (extra) { return extra(response, base, send); }
        if (state.mode === 'down') { return send(500, 'down', 'text/plain'); }
        if (state.mode === 'html') { return send(200, '<html>Welcome</html>', 'text/html'); }
        if (state.mode === 'auth') { return send(401, '{}'); }
        if (state.mode === 'slow') { return; }
        const files = key => ({ download: `${base}/files/${key}.vsix`, readme: `${base}/files/README.md`, changelog: `${base}/files/CHANGELOG.md` });
        const raw = e => ({
            namespace: ns(e), name: e.name, version: e.version, targetPlatform: 'universal', engines: { vscode: e.engine ?? '^1.80.0' },
            preRelease: !!e.preRelease, displayName: `Pebble Test ${e.name}`, description: `Fixture extension ${e.name} of Pebble Workbench.`,
            files: files(`${ns(e)}.${e.name}-${e.version}`), timestamp: '2026-01-01T00:00:00Z', downloadCount: 7, namespaceAccess: 'public',
            publishedBy: { loginName: 'tester' }, verified: false, license: 'MIT',
        });
        if (url.pathname === '/api/-/search') {
            const text = (url.searchParams.get('query') ?? '').toLowerCase();
            const keys = [...new Set(extensions.map(e => `${ns(e)}.${e.name}`))].filter(k => `${k} pebble test ${k.split('.')[1]} fixture`.includes(text));
            const found = keys.map(k => {
                const all = extensions.filter(e => `${ns(e)}.${e.name}` === k);
                return { ...raw(all[0]), allVersions: all.map(e => ({ version: e.version, engines: raw(e).engines, url: '' })) };
            });
            const offset = Number(url.searchParams.get('offset') ?? 0);
            return send(200, JSON.stringify({ offset, totalSize: found.length, extensions: found.slice(offset, offset + Number(url.searchParams.get('size') ?? 18)) }));
        }
        if (url.pathname === '/api/v2/-/query') {
            const id = url.searchParams.get('extensionId')?.toLowerCase(), version = url.searchParams.get('extensionVersion'), target = url.searchParams.get('targetPlatform');
            const found = extensions.filter(e => (!id || id === `${ns(e)}.${e.name}`.toLowerCase()) && (!version || version === e.version) && (!target || target === 'universal')).map(raw);
            const offset = Number(url.searchParams.get('offset') ?? 0);
            return send(200, JSON.stringify({ offset, totalSize: found.length, extensions: found.slice(offset, offset + Number(url.searchParams.get('size') ?? 18)) }));
        }
        const file = /^\/files\/(.+)\.vsix$/.exec(url.pathname)?.[1];
        if (packages.has(file)) { return send(200, packages.get(file), 'application/octet-stream'); }
        if (url.pathname === '/files/README.md') { return send(200, README, 'text/markdown'); }
        if (url.pathname === '/files/CHANGELOG.md') { return send(200, '## 1.1.0\n- fixture change\n', 'text/markdown'); }
        send(404, '{}');
    });
    await new Promise(ok => server.listen(port, '127.0.0.1', ok));
    return Object.assign(state, {
        url: `http://127.0.0.1:${server.address().port}`,
        close: () => { server.closeAllConnections(); return new Promise(ok => server.close(ok)); },
    });
}
