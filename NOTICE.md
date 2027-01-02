# Notices

Pebble Workbench
Copyright (c) 2026 Pebble Workbench contributors

The source code of Pebble Workbench is made available under the terms of the Eclipse Public
License 2.0 ([LICENSE](LICENSE), SPDX `EPL-2.0`).

"Pebble" and related names and product designs belong to their owners. This project is not
affiliated with or endorsed by Core Devices, the Eclipse Foundation or Microsoft.

## Third-party software

Dependencies are not part of this repository; `npm ci` and `npm run download:plugins` fetch them.
Each keeps its own license. The main ones:

| Component | License |
|---|---|
| Eclipse Theia 1.78.0 (`@theia/*`) | EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0; used under EPL-2.0 (elected). Source: <https://github.com/eclipse-theia/theia>, tag `v1.78.0`. Theia's `LICENSE-EPL` and `NOTICE.md` from that tag are in [third-party/theia](third-party/theia) and are installed with the app |
| Electron 45.4.1 | MIT, with Chromium's third-party notices |
| noVNC 1.5.0 (`@novnc/novnc`) | MPL-2.0. Source: <https://github.com/novnc/noVNC>, tag `v1.5.0` |
| jschardet 2.3.0 | LGPL-2.1-or-later. Bundled unmodified into the frontend; [third-party/source-notes.txt](third-party/source-notes.txt) says how to rebuild with your own copy |
| NSIS (the installer's stub and uninstaller) | zlib/libpng, with bzip2 and Common Public License 1.0 parts. Text: [third-party/nsis](third-party/nsis/COPYING.txt) |
| VS Code built-in extensions, vscode-clangd, prettier-vscode | MIT |
| pebble-tool 5.4.0: only its table of real screen colors, copied into `packages/pebble-core/src/real-colors.ts` | MIT, Copyright (c) 2015 Pebble Technology. Text: [third-party/source-notes.txt](third-party/source-notes.txt) |
| Barlow Condensed (font of the splash screen and the website) and Space Grotesk (website only) | OFL-1.1. Texts: [website/fonts](website/fonts) |
| Pebble iconography: the application icon is a mix of its toolbox and console icons, changed by us; some icons of the main toolbar and the popups are its own, and the settings icon is its own, changed by us | Apache-2.0. Source: <https://github.com/pebble-dev/iconography>. Text: [LICENSES/Apache-2.0.txt](LICENSES/Apache-2.0.txt) |
| Pebble SDK and pebble-tool (in the runtime) | See the Pebble Terms of Use and Developer License, and each package's license |
| Ubuntu packages, QEMU and the ARM toolchain (in the runtime) | Their own licenses, many of them GPL or LGPL |

`node release/third-party-notices.mjs` writes the notices of the desktop app's npm dependencies
and bundled extensions to `dist/notices/THIRD-PARTY-NOTICES.txt`, which the installer puts in the
install folder. For packages that ship no license file, the text comes from the package's own
repository or README; where each came from is in
[third-party/licenses/sources.json](third-party/licenses/sources.json). Three packages
(`font-awesome` 4.7.0, `lazy-val`, `use-composed-ref`) have no license text anywhere upstream; the
notices carry the standard text of the license each `package.json` declares. GitHub Copilot, the Claude Code and Codex extensions and the Core
Devices `pebble-watchface` skill (no license file upstream) are not shipped; you install them
yourself.

## Artwork

The watch casing images in this repository are AI-generated artwork made for this project, and are released under
[CC0-1.0](LICENSES/CC0-1.0.txt) (see [REUSE.toml](REUSE.toml)). The casing images depict Pebble watch
designs; the Pebble names and designs stay with their owners.

## Binary releases

No binary release should be made from this source until the open license obligations of the
installer have been met.
