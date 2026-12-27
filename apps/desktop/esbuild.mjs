/**
 * This file can be edited to adjust the ESBuild build process.
 * To reset, delete this file and rerun theia build again.
 */
import { browserOptions, watch } from './gen-esbuild.browser.mjs';
import { nodeOptions } from './gen-esbuild.node.mjs';
import { electronOptions } from './gen-esbuild.electron.mjs';
import esbuild from 'esbuild';

// Pebble Workbench: @vscode/windows-ca-certs (optional dependency of @vscode/proxy-agent, used only to
// read Windows CA certificates for extension HTTPS through a proxy) needs the Visual Studio
// Spectre-mitigated libraries to build, which this toolchain does not require. Its install script is
// denied in the root package.json, so resolve it to a stub that fails clearly if it is ever used.
// The frontend config sets "http.systemCertificates": false so that code path is not reached.
const windowsCaCertsStub = {
    name: 'pebble-windows-ca-certs-stub',
    setup(build) {
        build.onResolve({ filter: /^@vscode\/windows-ca-certs$/ }, () => ({ path: 'windows-ca-certs', namespace: 'pebble-stub' }));
        build.onLoad({ filter: /.*/, namespace: 'pebble-stub' }, () => ({
            contents: "exports.Crypt32 = class { constructor() { throw new Error('@vscode/windows-ca-certs is not built in Pebble Workbench'); } };",
            loader: 'js',
        }));
    },
};
nodeOptions.plugins = [windowsCaCertsStub, ...(nodeOptions.plugins ?? [])];

// Lossless WebP bezels are inlined like Theia's other images (its loader table has no .webp).
browserOptions.loader = { ...browserOptions.loader, '.webp': 'dataurl' };

const browserContext = await esbuild.context(browserOptions);
const nodeContext = await esbuild.context(nodeOptions);
const electronContext = await esbuild.context(electronOptions);
// `pew pebble` (scripts/pew.js) needs the runtime rules of the backend, but not the whole backend.
const pewContext = await esbuild.context({
    entryPoints: ['../../packages/pebble-core/lib/pew-pebble.js'], outfile: 'lib/backend/pew-pebble.cjs',
    bundle: true, platform: 'node', format: 'cjs', target: 'node24', logLevel: 'warning',
});

if (watch) {
    await Promise.all([
        browserContext.watch(),
        nodeContext.watch(),
        electronContext.watch(),
        pewContext.watch(),
    ]);
} else {
    try {
        await browserContext.rebuild();
        await browserContext.dispose();
        await nodeContext.rebuild();
        await nodeContext.dispose();
        await electronContext.rebuild();
        await electronContext.dispose();
        await pewContext.rebuild();
        await pewContext.dispose();
    } catch {
        process.exit(1);
    }
}
