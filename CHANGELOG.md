# Changelog

## 0.3.9-alpha

- **Simpler emulator controls**: try a situation with one click, such as rain, a paused song, a busy day or a watch in
  Tokyo. "More" shows the exact values of each group.
- **More of Pebble's newer features**: compass states, timeline pins that open your app, artwork patterns for the song that
  is playing, more weather values, all units and every time zone.
- **Closer to a real watch and phone**: the phone has one connection at a time, and the text sizes are those that the watch
  model has. The panel shows the text size that the watch really starts with.
- **Settings icon**: the side bar has Pebble's own icon for Settings.

## 0.3.8-alpha

- **One look for all popups**: deleting a file, New File, Rename and Install on Watch have the same icons, buttons and
  spacing as the rest of the app, and every one can be cancelled.
- **More reliable emulator start**: if another program takes the emulator's network port, the emulator starts once more by
  itself. Before, the start could fail or wait for minutes.
- **Tidier panels and menus**: panel titles look the same on both sides, menu rows have one height, and Extensions is
  listed once in the View menu.
- **Extensions**: the panel keeps its minimize button while you search, and empty sections say that they are empty.
- **Small windows**: the Welcome page, the emulator controls and the settings search stay readable.

## 0.3.7-alpha

- **Calmer Pebble Red**: selected tabs and side bar buttons and the status bar have the grays of the E-paper theme, in the
  dark and the light theme. The selected file stays red.
- **Simpler tabs**: editor and bottom panel tabs are flat and square, with a thin line at the selected one, in every theme.
- **Only our own colour themes**: Pebble Red, Oxford and E-paper, each dark and light. The four general themes of the
  editor framework, two of them high contrast, are gone; if you used one, you get Pebble Red. Themes from extensions still work.

## 0.3.6-alpha

- **New app icon**: a toolbox with a code prompt, in the style of Pebble's own icons. It is in the window, the taskbar, the
  installers, the Welcome page, About and Runtime Setup. Small sizes have a simpler drawing.
- **Pebble Red has the red of the new icon**, in the dark and the light theme.
- **Bolder selections**: the selected panel, tab, row and choice have a solid colour instead of a faint tint,
  and the side bars have filled icons in Pebble's style.
- **Pebble style icons in the toolbar and in popups**: filled icons with a black line, on a tile of the theme's colour in dialogs,
  notifications and the Pebble panel.
- **Side bar labels have a margin**: a long name such as "Extensions" no longer touches the edge of its button.
- **New splash screen** in the look of the website: a terminal that lists what is being loaded.

## 0.3.5-alpha

- **New: three colour themes**, each dark and light: Pebble Red (the default), Oxford and E-paper. Code has its own colours in
  every theme, and the names of the Pebble SDK stand out in C code. Choose one with **Preferences: Color Theme**.

## 0.3.4-alpha

- **New: an install script for Linux**, `install-linux.sh`, now the recommended way. It checks the Ubuntu version, processor,
  disk space and internet connection first and shows every result, then downloads, checks and installs the package. Installing
  the `.deb` yourself still works, and on an older Ubuntu `apt` now names `this-needs-ubuntu-24.04-or-newer`.
- **The Windows installer checks the computer first.** With an older Windows than 10 version 2004, 32-bit Windows or too little
  disk space, it says what is wrong and what is needed, and changes nothing.
- **Runtime Setup says at the start when virtualization is turned off** or WSL 2 cannot run, not only after the download.

## 0.3.3-alpha

- `pew --help` is clearer: it groups what `pew` can do and shows examples. `pew -help` and `pew help` show it too.
- Fixed: `pew -help`, or any other unknown option with one dash, opened Pebble Workbench. An unknown option now gives a short
  message.

## 0.3.2-alpha

- **New: `pew pebble ...`** runs the real Pebble tool in your terminal, in the current folder: `pew pebble build` in
  PowerShell, Command Prompt or Git Bash saves opening a WSL shell. Everything after `pebble` goes to the tool, Windows paths
  are translated, and output, Ctrl+C and exit code are the tool's own. It uses the environment chosen in Runtime Setup and
  opens no window. `docs/setup.md` has the details.
- **New: Real Screen Colors** (**Zoom** menu of the Emulator panel, and Command Palette) shows the emulator in the softer
  colors of a real Pebble color screen, the same ones that **Take Screenshot** uses. GIF recordings follow it. It is off by
  default.
- **New: a + directly after the last tab of the bottom panel** opens a new terminal, whichever tab is selected. It lists the
  terminal profiles, with the default first: press Enter for that one. It replaces the + and arrow at the right of the panel.
- Fixed: after many installs (about 75 of a larger app), an `emery`, `flint` or `gabbro` emulator refused every app with
  only "App install failed.". The emulator never frees the space of replaced apps, so Pebble Workbench now does that
  before it starts one; your apps and settings stay. If the storage fills up while an emulator runs, the message says so
  and offers **Restart Emulator**.

## 0.3.1-alpha

- **New: Install PBW File** (toolbar, **Pebble** menu and Command Palette) installs any `.pbw` file on your watch, through
  CloudPebble or the local network. It needs no open project. The dialog shows the app and the watches it supports before
  you install it.
- **New: the terminal command `pew`** opens Pebble Workbench: `pew` for the last project, `pew .` or `pew <folder>` for a
  folder, `pew <file>` for a file with its folder. `pew --help` and `pew --version` print to the terminal. On Windows it
  works in PowerShell, Command Prompt and Git Bash; the installer adds it to the end of your user `PATH`, and the
  uninstaller removes it. Open a new terminal after the installation.
- `pebble-workbench` is the long name of the same command, now on Windows too. On Linux it no longer blocks the terminal
  or prints the app's log.

## 0.3.0-alpha

- **New: Pebble Workbench for Linux**, for Ubuntu 24.04 or newer (64-bit x86). Download the `.deb` from the release page and
  install it with `sudo apt install ./pebble-workbench_<version>_amd64.deb`; `docs/setup.md` has the details. It is new and
  has not been tested on many computers yet. The Pebble tools run directly on the computer, without WSL. While the emulator
  runs, one of its ports is open to your network: turn on a firewall on a network that you do not trust.
- Linux: **Pebble > Runtime Setup** checks the computer and installs what is
  missing: uv, pebble-tool and the latest Pebble SDK, in your home folder. It then builds an app and runs it in the
  emulator. Tools that are already installed are used as they are. For a missing system package it shows the command and
  never asks for administrator rights.
- Linux: `apt` installs the package with the system packages it needs; it adds a menu entry, the command `pebble-workbench`
  and **Open With** on folders. When there is a new version, the app says so and opens the release page; it does not update
  itself.
- Linux: the Pebble panel shows the same checks, and **Manage Versions** works there.
- Linux: Node.js from nvm and similar tools, `XDG_DATA_HOME` and the older `~/.pebble-sdk` folder are found.
- The emulator's own control ports (monitor, debugger and serial) now accept connections from this computer only. On
  Linux they were open to the local network. The port of its simulated phone still is, see `docs/setup.md`.
- Fixed: labels in the side bars could break in the middle of a word. They now wrap only between words; a word that is too
  long for its button ends in "…", and the tooltip has the full name. Names and texts in a narrow Pebble or AI panel keep
  their words whole too.
- Fixed: a notification about a problem stayed on screen after the problem was solved. It now closes by itself, for
  example when the next build starts, when the Pebble tools are found, when a project is open or when the emulator
  starts again. **Screenshot saved**, **Recording saved** and **Exported** close after 30 seconds. Problems that are not
  solved stay.
- Fixed: the message about an emulator from an earlier session also appeared when no emulator was running, only a
  leftover helper process.
- The license notices had no text for three of the packages in the app.

## 0.2.8-alpha

- Fixed: **Install on Watch** stayed at "Installing…" when Dev Connection stopped during the installation. It now ends
  and says that the connection was lost and whether the watch may have received the app. The watch logs say so too, the
  dialog shows when it still waits for the watch, and **Cancel** works at every step.
- Fixed: **Shift+Delete** did nothing in the Explorer. It now deletes the selected files and folders permanently, without
  the Recycle Bin, after a question that names them. If one can't be deleted, for example because it is in use, a message
  says so.
- Fixed: **Delete** said nothing when a file could not be deleted without the Recycle Bin, and closed its editor with the
  unsaved text. It now shows a message and keeps the editor.

## 0.2.7-alpha

- JSON files: `settings.json` now suggests settings and their values, and mistakes in any JSON file are underlined.
  Nothing is downloaded for this; **json.schemaDownload.enable** in Settings allows online schemas for other files.
- Starting the app and opening a folder are a little faster: on our test PC the window can be used about 0.5 seconds
  sooner (4.8 instead of 5.3) and a folder about 0.3 seconds sooner. The environment check in the Pebble panel is done
  about 1.5 seconds earlier.
- The installer is smaller (152 MB instead of 193 MB), installs slightly faster and takes up 286 MB
  less disk space. Source maps, which the app never used, are no longer in the package.
- Fixed: Runtime Setup failed at the end of the import when the name of the Windows user folder has letters such as
  ë or ж, and the uninstaller did not offer to remove Pebble-Dev there.
- Fixed: **Stop**, **Cancel Build** and **Cancel** in the version window were ignored when pressed before the work had
  really begun, or just after the compiler ended. A stopped Run could then also stop the emulator of another window.
- Fixed: stopping the emulator, or closing the window, while a dictation was still connecting left it running.
- Fixed: a Run that failed switched to the logs and the emulator instead of leaving the build output in front.
- Fixed: a timeline pin whose ID starts with a dash could not be deleted.
- Fixed: Extension Sources: changing the address while the connection was tested left **Test** disabled.
- Fixed: watch logs did not accept a phone address with a space before or after it.
- Fixed: closing a window cancelled a Runtime Setup that another window had started. Now only the window that started
  it asks and cancels.
- Fixed: during a Runtime Setup the window that started it could not be closed, and nothing said why. It now asks, then
  stops the setup and removes what the setup had created.
- Fixed: in the narrowest Emulator panel the zoom button covered the dot that shows whether the watch is running.
- The version of pebble-tool that Pebble Workbench names as tested is now 5.4.0. Versions from 5.3.0 on still work
  without a warning.

## 0.2.6-alpha

- Images (PNG, JPG, GIF, WebP, BMP and ICO) open as a preview in an editor tab. Click to zoom in, Ctrl+click to zoom
  out, or choose a zoom level in the status bar, which also shows the dimensions and the file size. Small icons stay
  sharp when zoomed, and a damaged file says so.
- Pebble panel: after a build, **App size** shows how much memory and resource space the app takes on the watch
  selected for Run, against the limits of the active SDK. It opens to one row per watch, and warns when one is nearly
  full (from 85 %) or over a limit, also about a watch that is not selected.

## 0.2.5-alpha

- Pebble panel: the project is at the top, with its watch, its platforms and what is running. The development
  environment is one line below it. A failed check, its fix and available updates are always shown; the other
  checks, the version pickers and the runtime's details open on a click. The terminal, **Switch Runtime** and
  **Manage Versions** are in the three-dot menu.
- Welcome page: your recent projects come first, with **Open Folder** and **New Project** above them. The
  environment is one line with **Details**; a problem and its fix are shown at once.
- SDK and pebble-tool versions: updates are at the top, and **Update all** installs them one after another after
  one question. It stops at the first that fails and says what was not started. If a version could not be checked,
  the window says so.
- Fixed: pressing Enter after typing an SDK version also accepted the question about installing it.
- Confirmations and Open Folder: one simpler design. A coloured icon shows how serious the question is, the
  question is the heading, what happens is one short text, and the button is named after the action (red when data
  is removed). Longer facts, such as process numbers or a package's checksum, are behind **Details**. When data
  is removed, **Cancel** has the focus. Open Folder shows the folder and its path with **New window**,
  **This window** and **Always do this**.
- Emulator panel: a simpler design. The header has one list for all emulators (switch, stop, start another, run
  target), a zoom menu, record, screenshot and **More**. The controls are plain groups under headings; the less common
  ones are one line that shows the current value until you open them.
- Emulator controls apply at once, without **Apply** or **Set**: battery, charging, phone connection, 12h/24h,
  Quick View, text size, health values, heart rate, compass, location, microphone permission, and the phone and
  units plugin data. A slider is sent when you let go, a field with Enter or when you leave it, and never when it is
  invalid or unchanged. If the emulator refuses a change, the control goes back and a message says why. Actions such as
  sending a notification, inserting a pin or setting the watch time keep their button.
- Runtime Setup: a simpler design. The first page has one button, **Create environment**, and links for an existing
  distribution and for an archive. While setup runs, the step it is at and the time left are at the top, and every
  step below has its own state and progress bar. A percentage or a time left is shown only when the step reports one.
  The result shows the versions and any warning; the checks that passed open on a click. After a failure you can see
  at which step it stopped.
- New Pebble Project: two short steps. First choose what to make, then give it a name and a folder. Less common
  options and the target platforms are folded away with a summary of what is chosen, and so is the exact command.
  **Back** keeps what you typed, and Enter goes on or creates the project. **New Pebble Package** and **New Pebble
  Plugin** start at the second step.
- App updates: no more notifications. The toolbar button (**Update available**, **Downloading**, **Restart to
  update**) opens a small popup with the version, the download size, the first points of the release notes and one
  next step. While a build or another task runs, it gives the reason and offers **Restart when finished**, which you
  can take back. A download that failed says so and can be tried again.
- Fixed: restarting to update also waits for builds, watch installs and other work in your other windows.
- About: a simpler window with the version and the update state. **Details** and **Built-in extensions** open on a
  click, **Licenses** opens the license texts, and **Copy details** copies the versions for a bug report.
- Extensions: one filter button beside the search field holds the source, every view and the categories. An active
  filter is named below the field, and one click clears it. Updates are one line with **Update all**, which opens to
  the single updates. An extension's page shows its state, source and versions first; the required API, the homepage
  and the full checksum are under **More details**.
- Extension Sources: a switch and a menu for each source (test, edit, make default, move up or down, remove). The
  result of a test is shown in the source's row. **Add source** and **Edit** open a short form; Escape goes back to
  the list.
- AI panel: the agent you use is at the top with one button, then its skills, then **Switch to another agent**. Before
  you choose an agent, the panel lists them. What an agent can do and what it shares is one line that opens.

## 0.2.4-alpha

- Emulator panel: **Record** (next to the screenshot button, also **Record Screen as GIF** in the menus) records
  the watch screen for up to one minute and saves a looping GIF in the project's `screenshots` folder, at the
  watch's own size and with its exact colours, also while the watch's backlight is off. The button shows the time and becomes Stop. If the emulator stops,
  the panel closes or the window reloads, what was recorded so far is saved.
- Install on Watch: a simpler dialog. The app, its version and the build state are at the top (the .pbw file,
  build time and size are in the tooltip), the account is one line with **Switch account**, and the phone steps
  are behind **How to connect your watch**, which opens by itself while the IDE waits for the phone and after a
  failed connection. **View logs only** is a link in the footer. Enter on a button now presses that button
  instead of starting the installation.
- Several windows: builds, runs, emulators, logs, **Stop** and watch installs now belong to the window that started
  them. Two windows can work on different projects with different emulators at the same time, and closing or
  reloading one leaves the other alone. When another window uses the emulator or the project folder you want, the
  IDE says so, and it stops the other window's emulator only if you agree. SDK changes, Runtime Setup, **Reset
  Emulator** and screenshots of every platform wait until the other windows are idle and name what is busy.
- App crashes: when a C app or its background worker crashes in the emulator, **Pebble Logs** shows the function,
  file and line, and the line that called it when that is known. Ctrl+click a path to open that line; a
  notification offers **Open Line**. When the line cannot be known (for example, the project was built again after
  the app was installed), the log shows the addresses and says why.
- Messages show Windows paths and pebble-tool's error reasons correctly.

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
