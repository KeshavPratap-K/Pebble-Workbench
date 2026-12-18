# Changelog

## 0.2.3-alpha

- Emulator panel: a panel 760 px or wider shows the watch on the left and its controls on the right, each
  scrolling on its own; a narrower panel stacks them as before. On first launch the panel opens at its
  earlier width (stacked); widen it to see them side by side. Its sidebar tab shows the same watch icon as
  its header.
- Emulator panel, Sensors tab: the X, Y and Z values of Tilt stay beside the pad unless the panel is too
  narrow for them.
- Runtime messages: when Pebble-Dev is missing or broken, the Pebble panel and the environment checks now
  say to create it with **Pebble > Runtime Setup...** (Create a new development environment) instead of
  asking for a runtime archive download that no release ships.

## 0.2.2-alpha

- Emulator panel: every tab is made of collapsible groups (Power, Time, Display, Health today; Motion,
  Heart rate, Compass, Phone location, Dictation, Microphone; Notification, Phone battery and network,
  Timeline, AppMessage, Data logging; Built-in and Third-party plugins). A group's header shows what the
  watch has now, so a closed group still tells it, and the groups open stay open with the layout. Values
  are sent with one Apply per group: Health's Apply sends only the totals that changed. A number and its
  unit are one field of one width. The battery level and heart rate are typed (no sliders), Charging is
  sent with the level, and the accelerometer's Z is typed only.

- Emulator panel, Sensors tab, new Voice section: answer the app's dictation with a text or an error
  (no connection, dictation disabled, no speech) until stopped; play a tone, white noise or a WAV file
  into the watch microphone (volume, duration, loop); and allow, deny or reset the running app's
  microphone permission. The microphone needs the emery, flint or gabbro emulator.
- Emulator panel, Phone tab: list the watch's data logging sessions and download one into
  `data-logging/` of the project.
- Pebble menu: Screenshots of Every Platform saves a screenshot of the built app on each platform it
  targets into `screenshots/`. It runs only while no emulator runs, because pebble-tool starts and
  stops an emulator of each platform itself.
- Emulator panel, new Phone tab: send a test notification (title, text, sender, up to three actions),
  set the phone's battery and network, insert timeline pins from a small form or a JSON file (with a
  notification on insert and up to three reminders) and delete them by id, and send an AppMessage to
  the running app by message key name or number.
- Emulator panel, Device tab: show or hide the timeline Quick View, set the watch's text size, and set
  today's distance, active and resting calories and active time next to steps and sleep. The number
  fields there are narrower, so each row fits on one line.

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
