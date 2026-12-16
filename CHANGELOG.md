# Changelog

## 0.2.1-alpha

- Eclipse Theia 1.78.0 and Electron 45.4.1 (from 1.77.0 and 44.9.1). The Monaco editor moves to
  1.144.1, and the DOMPurify copy built into it from 3.2.7 to 3.4.16, which fixes most of the
  DOMPurify security advisories.

## 0.2.0-alpha

First public release. Changes since the 0.1.0 test builds:

- An installed copy checks the GitHub releases for updates, downloads them and offers Restart to Update.
- The AI panel offers the official Claude Code and Codex extensions or GitHub Copilot, and shows the
  chosen agent's own view in its place. The AI Setup and AI Providers dialogs, the provider checks
  and Ollama are removed.
- Choosing an agent adds Pebble Workbench's skill for it, which now also points to the Pebble SDK
  documentation. Core Devices' watchface skill can be added from the AI panel; it is downloaded at a
  pinned commit.
- The emulator panel has a button to show or hide the watch bezel. Hidden, the panel shows the screen alone, with the four watch buttons beside it where they are on the bezel, each showing the key that presses it. The bezel is shown by default.
- The Device tab sets today's steps and sleep on the Pebble Time 2, Pebble 2 Duo and Pebble Round 2 emulators.
- A watch button stays pressed for as long as it is held, on screen or on the keyboard, so menus keep scrolling.
- A click anywhere around the watch turns keyboard navigation on, shown by a line below the watch instead of an outline. App / Watchface Settings is a button there, no longer a toolbar icon.
- The panel's controls are spaced more evenly, the plugin forms included.
- The emulator shows new casings for the Pebble, Pebble Time, Pebble Time Round, Pebble Time 2 and Pebble Round 2.

## 0.1.0-alpha

Test builds, not published.

- Windows desktop IDE on Eclipse Theia 1.77.0 and Electron 44.9.1.
- Managed WSL 2 runtime `Pebble-Dev` (pebble-tool 5.3.0, Pebble SDK 4.44, clangd), Runtime Setup,
  environment checks, and the option to use your own distribution.
- New project, build, run, clean, export PBW; project targets and SDK / pebble-tool versions.
- Emulator panel: one emulator per platform, watch bezels and buttons, touch, time, battery, phone
  connection, sensors, phone plugins, app settings pages, screenshots and logs.
- C code intelligence with clangd, reload of externally changed files, Source Control, terminals.
- Extensions from Open VSX compatible registries, VSIX files and addresses.
- Optional AI features through Theia's AI integration, with two recommended Pebble skills.
- Installation on a watch through the Pebble app's Developer Connection (untested with real
  devices).
- Pebble light and dark themes.

Known limitations are listed in [docs/setup.md](docs/setup.md#known-limitations-of-the-alpha).
