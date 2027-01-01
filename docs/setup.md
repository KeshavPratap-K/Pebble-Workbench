# Setting up Pebble Workbench (public alpha)

This guide is about Windows; [Linux](#linux) has its own section.

Pebble Workbench is a local IDE for Pebble watchfaces and watchapps. You download one installer. The
Pebble SDK, the emulator and the other tools run in WSL 2; the app's **Runtime Setup** installs them on your PC.

Local development needs no account and no cloud service, and there is no telemetry. A Pebble account is needed
only to install on a watch through CloudPebble (step 5). Your projects stay ordinary folders on your Windows drive.

## Requirements

- Windows 10 version 2004 (build 19041) or newer, or Windows 11, 64-bit, with hardware virtualization enabled in the
  firmware. On a computer with an Arm processor the app needs Windows 11, and the Pebble environment does not work there.
- **WSL 2.** If `wsl --status` fails, install it yourself from an administrator terminal with
  `wsl --install --no-distribution`, then restart Windows. Pebble Workbench never enables Windows
  features, never needs administrator rights and never changes your other WSL distributions or
  your `.wslconfig`.
- 1.3 GB of free disk space to install the app, which then takes about 0.5 GB.
- About 4 GB of disk space for the Pebble environment; setup wants 10 GB free while it runs.
- An internet connection during setup.
- Optional: [Git for Windows](https://git-scm.com/download/win) for the Source Control view. The IDE uses your
  installed Git, its configuration and its credential manager; it never installs or configures Git.

## 1. Install the app

1. Download `Pebble-Workbench-Setup-<version>.exe` and the `.sha256` file next to it from the latest
   release on GitHub (the [README](../README.md#install) links to it).
2. Check the hash in PowerShell, and compare it with the one in the `.sha256` file:

   ```powershell
   Get-FileHash .\Pebble-Workbench-Setup-<version>.exe -Algorithm SHA256
   ```

3. Run the installer. The alpha is **not code-signed**, so Windows SmartScreen may say the publisher is
   unknown; once the hash matches, choose **More info > Run anyway**.

The installer first checks the Windows version and the free disk space. If something does not fit, it says what is wrong
and what is needed, and changes nothing. It does not check virtualization or WSL: Runtime Setup does that in the app.

The installer asks no questions: a small progress window appears, then Pebble Workbench starts. It installs for
your user only (no administrator prompt) into `%LOCALAPPDATA%\Programs\Pebble Workbench`; an existing
installation keeps its folder.

## 2. Set up the Pebble environment

While no Pebble environment is ready, **Pebble Workbench Setup** opens when the app starts. You can open it any
time with **Pebble > Runtime Setup...**. **Set up later** closes it.

There are three ways to get an environment. The first page has one button for the recommended one and a link for
each of the others:

| Option | What it does |
|---|---|
| **Create environment** (recommended) | Creates a new WSL 2 distribution, `Pebble-Dev`, and installs everything in it. |
| **Import an archive** | Imports a `.tar`, `.tar.gz` or `.tar.xz` Linux root file system that you already have, for example one exported from Pebble Workbench, as a new distribution. |
| **Use an existing distribution** | Checks one of your own distributions where you installed the Pebble SDK yourself. Setup only reads it. |

**System requirements** then checks WSL, virtualization, the processor, the free disk space and whether the name
`Pebble-Dev` is free. If WSL is missing, it links to Microsoft's steps; install WSL, then choose **Check again**. A
problem is also shown on the first page.

If virtualization is turned off, WSL 2 cannot run and a new environment cannot be created. Turn it on in the BIOS/UEFI
settings of the PC (often called Intel VT-x, AMD-V or SVM), or turn on the Windows feature **Virtual Machine Platform**,
as the message says, and restart Windows. When setup cannot be sure, for example in a virtual machine or when you have
another WSL 2 distribution, it only warns. An existing distribution can always be chosen.

### Create a new environment

The next page lists what will happen; **Install** starts it. Setup:

- downloads Ubuntu Base 24.04 LTS (x64), a pinned version checked by its SHA-256, and imports it as `Pebble-Dev`;
- installs current Ubuntu packages, Node.js, clangd and the emulator libraries;
- creates the user `pebble` (not root, no password, no `sudo`), under which builds and the emulator run;
- installs the **latest** pebble-tool and Pebble SDK;
- checks the tools, a test build and the emulator.

A measured run took about 17 minutes; most of it is downloading, so a slow connection takes longer. While it runs,
the top of the window shows the step it is at (**Step 4 of 10**) and the time left in that step, when it can be
estimated. Below it, every step has its own state and its own progress bar. A bar that only moves, without a
percentage, belongs to a step that does not report how far it is. **Show log** shows the output.

**Cancel** stops the setup and removes what it created, after checking that
each item belongs to it.

If a distribution called `Pebble-Dev` already exists (for example one you kept when you uninstalled), setup does
not replace or change it. **System requirements** then offers **Use it as an existing distribution**.

### Import a local archive

**Browse...** picks the file. The page shows its size, format and SHA-256; compare the hash with the source you
got the file from, because Pebble Workbench cannot check who made it. Tick **I trust this archive**, then
**Import**. The file itself is only read. Setup then sets up and checks the new distribution as for a new
environment.

### Use an existing WSL distribution

Pick a WSL 2 distribution and, optionally, the Linux user under which you installed the Pebble SDK (not `root`;
when you leave it empty, setup picks one from the distribution). No password is asked for. If the
distribution is stopped, tick the box that allows setup to start it. **Check and use** checks the tools, a build
and the emulator.

Setup and its checks only read this distribution: they never install, configure, stop or remove anything in it.
If something is missing, the result page lists it with the commands to run yourself (labelled **WSL** or
**PowerShell**, with a copy button) and links to the official page, <https://developer.repebble.com/sdk/>.
Run them, then choose **Rescan**.

| Requirement in your own distribution | Needed |
|---|---|
| WSL 2, x86_64, your Windows system drive mounted under `/mnt` | yes |
| glibc 2.38 or newer (Ubuntu 24.04 or newer) | yes |
| Node.js and npm on the PATH without a login shell (a Node installed with nvm is not found) | yes |
| Emulator libraries (SDL2, glib, pixman, zlib, sndio, libpng, FreeType) | yes |
| pebble-tool, installed with `uv tool install pebble-tool` | yes; 5.3.0 or newer (an older one gets a warning) |
| An active Pebble SDK (`pebble sdk install latest`) | yes; 4.44 or newer (an older one gets a warning) |
| The SDK's ARM compiler and emulator (they come with `pebble sdk install`) | yes |
| `build-essential` (gcc, make), `clangd` | recommended; without clangd there is no C code completion |

Using the distribution afterwards is different, because the IDE then works there as your user:

- Builds run your project's code with that user's rights.
- **Reset Emulator** deletes that user's emulator apps and settings, also those you made outside the IDE.
- **Stop** can end an emulator of that user that you started yourself.
- The sign-in for watch installation is stored in that user's home.

Only `Pebble-Dev` is tested.

### Finish

The last page shows the installed pebble-tool and SDK versions and every warning; the checks that passed open on a
click. A warning does not block building or running. **Finish** reloads the window so that terminals, the language
server and the panels use the new environment. **Copy diagnostics** copies a redacted report for a bug report.

To switch to another environment later, open **Pebble > Runtime Setup...** again. The current one stays in use
until the new one has passed its checks.

### Development environment checks

The **Pebble** panel on the right and the **Welcome** page (shown while no folder is open, also **Help > Welcome**)
show the environment in use on one line. What is missing is shown under it; the panel also shows warnings. The
other checks open with **All checks passed** in the panel and **Details** on the Welcome page. **Revalidate** (the
refresh icon in the panel) runs them again. Like Runtime Setup, they only read.

- Under each missing item there are the commands to fix it, with a copy button. Nothing is run for you.
- **Open WSL Terminal** opens a shell in the distribution as its configured user. In the panel it is in the
  environment's three-dot menu.
- **Switch Runtime** (same place) opens Runtime Setup.
- The panel also offers newer pebble-tool and SDK versions when they are released.

`Pebble-Dev` has no `sudo`. To repair it, run the PowerShell command that the panel shows. It checks that the
distribution is Pebble Workbench's own, installs what is missing and restarts `Pebble-Dev`, so stop the emulator
first.

### Where your data is

| What | Where |
|---|---|
| The app | `%LOCALAPPDATA%\Programs\Pebble Workbench` |
| `Pebble-Dev` (its virtual disk), setup downloads, setup records | `%USERPROFILE%\.pebble-workbench\runtime` |
| The environment in use (`runtime.json`) | `%USERPROFILE%\.pebble-workbench\ide` |
| Settings and extensions | `%USERPROFILE%\.theia`, which other applications built on Theia use too |
| Your projects | wherever you create them on your Windows drive |

### The command `pew`

`pew` opens Pebble Workbench from a terminal: PowerShell, Command Prompt or Git Bash on Windows, any shell on Linux.
`pebble-workbench` is the long name of the same command.

| Command | What it does |
|---|---|
| `pew` | Opens the last project, or a new window if Pebble Workbench is running. |
| `pew .` | Opens the current folder. |
| `pew <folder>` | Opens that folder. |
| `pew <file>` | Opens the file, with its folder as the project. |
| `pew --version`, `pew --help` | Prints the version or the help. No window opens. `pew help` shows the help too, unless there is a file or folder with that name here. |
| `pew pebble ...` | Runs the Pebble tool in this terminal, for example `pew pebble build`. No window opens. |

- Put quotes around a path with spaces or characters such as `&`.
- Close terminals and editors that were open before the installation, and open them again: they do not know the command
  yet.
- `pew` does not work in a WSL terminal.
- On Windows, the installer adds `<install folder>\bin` to the end of your user `PATH`, and the uninstaller removes that
  entry. If another program has a command `pew`, that one is found first; use `pebble-workbench`.
- On Linux, the package adds `/usr/bin/pew`, unless another program already has that file.

#### Pebble commands with `pew pebble`

`pew pebble build` does what `pebble build` does in the environment chosen in Runtime Setup: on Windows in its WSL
distribution, on Linux on the computer itself. It works in the current folder, with the output, Ctrl+C and exit code of the
real tool. Everything after `pebble` goes to the tool, also `--help`; interactive commands such as `pew pebble repl` work too.
There is no extra question before commands such as `wipe` or `publish`. To open a folder named `pebble`, use `pew ./pebble`.

On Windows:

- An argument that is a Windows path as a whole is translated: `C:\apps\my.pbw`, `.\build\x.pbw`, `..\x`, and `build\x.pbw` if
  it exists; in Git Bash also `/c/apps/my.pbw`. Every other argument stays as it is, also one that only contains a path, such as
  `--key=C:\x`.
- The current folder must be on a Windows drive that WSL can reach. Network folders do not work.
- In Windows PowerShell and Command Prompt, write a quote inside an argument as `\"`, as for every Windows program:
  `'{\"a\": 1}'` in PowerShell, `"{\"a\": 1}"` in Command Prompt. In PowerShell, an argument without spaces cannot contain `<`,
  `>` or `|`.
- An emulator started this way does not belong to Pebble Workbench, and WSL may end it some time after the command ends. Use the
  Emulator panel for one that stays.

### Updates

An installed copy asks GitHub for a newer release about 30 seconds after it starts and every four hours, and
downloads it in the background; the toolbar then shows **Restart to update**. The button opens a small popup with
what is new, **Later** and **Restart**; while a build or another task runs, it offers **Restart when finished**.
No notification appears. Nothing about you is sent.
**Help > Check for Updates...** checks at once. The setting `pebble.update.mode` is `default`, `manual` (check
only when asked) or `none` (never).

Running a newer installer over an existing installation also updates it. It replaces the program files and
shortcuts; files you added to the install folder are removed. Your projects, settings and `Pebble-Dev` are not
changed. Close the IDE first.

App updates do not change pebble-tool or the SDK; the **Pebble** panel offers those.

## 3. First project

1. Start **Pebble Workbench**. The **Pebble** panel on the right should say
   "Ready" with the SDK's version, such as "Ready · SDK 4.44". If something is missing, it also says what to do.
2. Choose **Pebble > New Project...**, pick **Watchapp or watchface** and click **Next**. Enter a name, change the
   folder if you like, and click **Create**. The new project opens.
3. Click **Build**, then **Run** on the toolbar. The emulator (Pebble Time 2, `emery`) appears in the
   **Emulator** panel, and the app's logs appear in the **Pebble Logs** output. If the app crashes, lines that start
   with `[crash]` name the function, file and line; Ctrl+click the path, or choose **Open Line** in the notification.
4. Try the watch buttons, time, battery and weather controls in the Emulator panel, and edit
   `src/c/<name>.c`. clangd shows errors as you type, and **Build** errors appear in the Problems view.
   Files changed by other programs reload by themselves; if you have unsaved edits, you choose what to keep.
   The emulator's colors are much brighter than those of a watch. **Zoom > Real Screen Colors** in the Emulator panel
   shows the colors of a real Pebble color screen, in the panel and in GIF recordings; screenshots always have them.
   They are a close guide, not an exact match: your monitor, the light around you and the watch's backlight make a
   difference, and one color table serves all color watches.
5. If your app has a settings page (Clay or your own), open the **More** menu (…) in the Emulator panel and
   choose **App / Watchface Settings...**. The page opens in its own window, as on the phone, and Save sends the settings to the running app.
6. **Source Control** shows the project's Git changes. It starts once you trust the folder.
7. **Terminal:** the `+` after the last tab of the bottom panel lists all profiles (Pebble-Dev, PowerShell,
   Command Prompt, and PowerShell 7 if installed), the default first, and sets the default. With only one profile, `+`
   opens it directly. Terminals start in the project folder.
   `pebble` is in Pebble-Dev; your Windows tools are in the Windows terminals.
8. The minus in a panel's header hides the panel; its activity bar icon brings it back. The bottom panel can also be
   maximized. Hiding a panel stops nothing that runs in it.
9. The status bar shows the open app, the language server and, if there are any, the numbers of errors and warnings.
   Line endings, language status, Prettier and the bottom panel button are hidden. To show them, search
   the settings for `pebble.statusBar.hidden`; an empty list shows everything. The commands work either way:
   **Change End of Line Sequence**, **Format Document**, **View > Appearance > Toggle Bottom Panel**.
10. To change the colours, run **Preferences: Color Theme** from the Command Palette (F1), or search the settings for
    `workbench.colorTheme`. Pebble Red, Oxford and E-paper each have a dark and a light version.
    Extensions can add more themes.

Building runs your project's own code (its `wscript`). Pebble Workbench asks you to trust a folder
before it builds it; only open projects you trust.

## 4. Export the app as a PBW file

**Export PBW** (toolbar, **Pebble** menu or Command Palette) saves a copy of the file that the Pebble SDK built,
in a folder that you choose. If there is no build, or if files changed since the last one, it asks first: you can
build and export, export the existing file anyway, or cancel. It does not upload anything.

Edits inside `node_modules` packages are not noticed. After such an edit, build before you export.

## 5. Install on a real watch

**Install on Watch** (same places) uses the Pebble tool's Developer Connection through the Pebble app on your phone.
The dialog has the phone steps too, under **How to connect your watch**.
The watch's charging cable cannot be used for this. *This was tested only against a local stand-in, not yet with a
real account, phone or watch.*

**Through CloudPebble** (the phone and the PC can be in different networks):

1. Phone: in the Pebble app, **Settings > General > Sign In - Pebble Account**.
2. Phone: with the watch connected, open **Devices**, the three dots of the watch, and turn on **Dev Connection**.
   The menu then shows "Connected to CloudPebble".
3. PC: **Install on Watch > Sign In**. The page opens in your browser; use the same account. Your password never
   goes through the IDE. The Pebble tool keeps the sign-in inside `Pebble-Dev`.
4. **Build & Install**. The IDE reports success only when the phone has confirmed the installation.

**Through the local network** (no account):

1. Phone: **Settings > Phone > Connectivity > Use LAN developer connection**.
2. Phone: **Devices**, the three dots of the watch, turn **Dev Connection** off and on. Note the IPv4 address below it.
3. PC: **Install on Watch > Local network**, enter the address, then **Build & Install**.
   This connection has no sign-in: anyone in the same network can install apps while it is on. Turn it off afterwards.

**Any other app:** **Install PBW File** (next to **Install on Watch**) installs a `.pbw` file that you choose, for example
one from a friend or a release page. It needs no open project. The dialog shows the app, the file and the watches it
supports; **Change** picks another file. Everything else works as above, and it starts with CloudPebble each time. The file
may be on any drive and at most 16 MB in size. If the app crashes, the logs have no source lines, because its source code is
not known. Install only apps that you trust.

**Logs of the watch:** tick **Show logs after install**, choose **View logs only**, or use **Pebble > Start Physical Watch
Logs**. They are in the **Physical Watch Logs** output, apart from the emulator's. **Stop Physical Watch Logs** ends
only them.

To sign out, run `pebble logout` in a Pebble-Dev terminal. **Pebble > Open CloudPebble in Browser** only opens the
website; it does not transfer your project.

## Extensions

**Extensions** in the activity bar searches [Open VSX](https://open-vsx.org) and installs VS Code compatible
extensions; this needs an internet connection. Extensions are programs that run with your Windows rights:
install only what you trust.

- Install from a downloaded `.vsix` file with **Install from VSIX...**, or from an address with **Install Extension
  from URL...** (the "..." menu of the view). Such packages get no update checks.
- **Manage Extension Sources...** adds other Open VSX compatible registries. Registries that require sign-in and
  Microsoft's Visual Studio Marketplace are not supported.
- Extensions are kept in `%USERPROFILE%\.theia`, which other applications built on Theia use too. Uninstalling
  Pebble Workbench leaves that folder.
- Not every VS Code extension works. Replacing a version, removing or disabling needs a window reload.

## AI features

See [ai.md](ai.md).

## Troubleshooting

| Message or problem | What to do |
|---|---|
| "WSL is not installed." | Install WSL 2 as described under Requirements, restart Windows, then open **Pebble > Runtime Setup...**. |
| "Virtualization is turned off." | Turn it on in the BIOS/UEFI settings of the PC, then restart Windows; Microsoft [describes how](https://support.microsoft.com/windows/enable-virtualization-on-windows-c5578302-6e43-4b4b-a449-8ced115f58e1). |
| "The managed runtime "Pebble-Dev" is not installed." | Open **Pebble > Runtime Setup...** and create a new environment. |
| "The distribution "…" is not installed." | The distribution you selected is gone. Choose another with **Pebble > Runtime Setup...**. |
| "…runtime.json is not valid" | Choose the environment again with **Pebble > Runtime Setup...**. |
| ""Pebble-Dev" exists but has no Pebble Workbench ownership marker" | A distribution with that name was not created by Pebble Workbench and is not used. Use it with **Use an existing WSL distribution**, or rename or remove it yourself if it is yours to remove. |
| Setup failed | The result page names the failed step and offers **Retry**, **Clean up** or another way to get an environment. **Show log** shows the log; **Copy diagnostics** copies a redacted report for a bug report. |
| "A setup is already running" | Another Pebble Workbench window holds the setup. Wait for it to finish, then choose **Check again**. |
| An interrupted setup is reported at start | Setup does not resume. **Clean up** removes what that setup created, after checking that it belongs to it. |
| "A Pebble emulator from an earlier session is still running" | Click **Stop Emulator**. |
| "The app was not installed: the storage of the … emulator is full." | Click **Restart Emulator**. Pebble Workbench frees the space of replaced apps before it starts an emulator; your apps and settings stay. If the storage is still full, **Reset Emulator...** empties it, but it removes the apps and settings of all emulators. |
| "Git not found" in Source Control | Install Git for Windows, then restart the IDE. If Git is in an unusual folder, set `git.path` in the settings. |
| "CloudPebble is reachable, but the phone did not connect to it." | On the phone, check that the watch is connected, that Dev Connection is on, and that the Pebble account is the same as on the PC. |
| "Port 60000 ..." while signing in | Another program, or an earlier sign-in, uses the port that the Pebble tool needs for the answer of the sign-in page. Close it and sign in again. |
| The sign-in page ends with "cannot reach localhost" | The browser could not reach the Pebble tool in WSL. Run `pebble login --no-open-browser` in a Pebble-Dev terminal and tell us; this was tested only with WSL's mirrored networking. |
| A build fails | Read the first error in the notification or the Problems view; **Show Output** opens the full build log. |

## Uninstall

- **The app:** **Settings > Apps > Installed apps > Pebble Workbench > Uninstall**.
- **`Pebble-Dev`:** when Runtime Setup created it (a new environment or an imported archive), the uninstaller
  asks whether to remove it too. The answer is **No** unless you choose **Yes**; **Yes** deletes the
  distribution and every file in it. It is removed only when its setup record, its install folder and the
  ownership marker inside it all show that Pebble Workbench made it. A distribution you chose as an existing
  one is never offered, and a silent uninstall (`/S`, which an update runs) never removes anything.
- If you keep `Pebble-Dev`, a later installation can use it again: Runtime Setup offers it as an existing
  distribution.
- To remove it yourself (this deletes everything inside it): first check that
  `%USERPROFILE%\.pebble-workbench\runtime\state\Pebble-Dev.json` exists, so that it is the one Pebble
  Workbench made. Then run `wsl --unregister Pebble-Dev` and delete `%USERPROFILE%\.pebble-workbench`.
- Settings and extensions stay in `%USERPROFILE%\.theia`; delete that folder yourself if no other Theia-based
  application uses it.

## Known limitations of the alpha

- One emulator per platform and at most four at once, in all IDE windows together. The plugin data is shared by all windows.
  `emery` is the most tested platform.
- The emulator is not a full watch: after you turn **Phone connected** off, apps hear of it after about 25 seconds, as
  on a watch, but on `emery`, `flint` and `gabbro` AppMessage keeps working. These three also deliver no
  compass readings. Health data has no controls.
- A recording of the watch screen lasts at most one minute and is a GIF, not a video.
- C code intelligence follows the platform selected for Run, one at a time. A header is checked with
  `<pebble.h>` included first; one that relies on more from the file including it still shows errors. An open
  Pebble SDK header (read-only) can show a few errors of its own.
- The emulator and its display accept connections from this computer only, but the port of its simulated phone
  (pypkjs) binds all interfaces, as pebble-tool starts it; Windows' WSL firewall blocks inbound connections by
  default. An emulator that you start with `pebble` in a terminal opens all its ports that way.
- Clay settings pages need an internet connection: in the emulator, Clay loads them through its own
  plain-HTTP web page. Settings pages cannot use location, camera or other permissions.
- Installing on a real watch, the sign-in with a real account and the watch's logs have not been tested with real
  devices yet. USB (`--adb`) and Bluetooth serial connections of the Pebble tool are not offered.
- A crash on a real watch shows its source line only in the logs of **Show logs after install**, and only when the app
  is built for a single platform. Errors in PebbleKit JS are not mapped to source lines.
- The IDE cannot tell whether a watch's log stream is connected before its first line.
- Markdown has highlighting but no preview; HTML, CSS and TypeScript have highlighting but no language server.
- Only the editor area and the bottom panel can be maximized, not the side panels.
- Not code-signed.
- Using the Pebble SDK means accepting the Pebble Terms of Use and Developer License that
  `pebble sdk install` shows.

Third-party notices are in `<install folder>\resources\THIRD-PARTY-NOTICES.txt`.

## Linux

**The Linux version is new and has not been tested on many computers yet.** Please report what
does not work; the [README](../README.md#contributing) says where.

### What you need

- Ubuntu 24.04 or newer, 64-bit x86 (`amd64`). Other systems are not tested.
- 2.3 GB of free disk space for the app and the system packages that it needs. That is the most, on a system that has none
  of them; on an Ubuntu desktop it is less. The Pebble tools then take about 1 GB in your home folder, and setup wants 2 GB
  free for them.
- An internet connection.

Systems based on Ubuntu 24.04 or newer, such as Linux Mint 22, may work too, but they are not tested.

### Install with the script

Download [`install-linux.sh`](https://github.com/memorebble/Pebble-Workbench/releases/latest/download/install-linux.sh)
from the latest release on GitHub, read it if you like, and run it in the download folder as your own user, without `sudo`:

```bash
bash install-linux.sh
```

It first checks the system, the processor, the free disk space and the connection to GitHub, and shows every result. If
something does not fit, it stops there and nothing is downloaded or changed. On Ubuntu 22.04 it says:

```text
Pebble Workbench can't be installed on this computer.

  Ubuntu version   22.04         needs 24.04 or newer
  Processor        64-bit x86    ok
  Disk space       35 GB free    ok
  GitHub           reachable     ok

Nothing was downloaded or changed. Upgrade Ubuntu to 24.04 or newer, then run this again.
```

Otherwise it downloads the package of the latest release into a temporary folder, compares it with its SHA-256 and runs
`sudo apt install` on it, which asks for your password. It sends nothing about you or your computer.

| Command | What it does |
|---|---|
| `bash install-linux.sh --check` | Only checks the computer |
| `bash install-linux.sh <file.deb>` | Checks the computer, then installs a package that you downloaded yourself |

### Install the package yourself

Download `pebble-workbench_<version>_amd64.deb` and the `.sha256` file next to it from the latest release on GitHub (the
[README](../README.md#linux) links to it). In the download folder, check the package, then install it. The `./` is needed:
without it, `apt` looks for a package of that name on Ubuntu's servers.

```bash
sha256sum -c pebble-workbench_<version>_amd64.deb.sha256
sudo apt install ./pebble-workbench_<version>_amd64.deb
```

If `apt` stops with "unmet dependencies" and names `this-needs-ubuntu-24.04-or-newer`, the system is too old.

`apt` also installs the system packages that the app, the emulator and the build need. `nodejs`, `npm`, `clangd` and
`git` are only recommended: add `--no-install-recommends` if you use Node.js from nvm or a similar tool. The environment
check then says what it does not find.

Start **Pebble Workbench** from the applications menu, or with [`pew`](#the-command-pew) in a terminal. In the file manager,
**Open With** on a folder offers it too. The app is in `/opt/Pebble Workbench`. The package also installs an AppArmor
profile, because Ubuntu 24.04 otherwise blocks the sandbox of the app's browser engine. The package is not signed.

### Set up the Pebble tools

On first start, Runtime Setup opens. It checks the computer and installs what is missing in your home folder: uv,
pebble-tool and the latest Pebble SDK (about 900 MB). Then it builds an app and runs it in the emulator. Tools that you
already have are used as they are. If a system package is missing, it shows the `apt` command. The app never asks for
administrator rights and never runs `sudo`.

While the emulator runs, one port still accepts connections from your network: the one of its simulated phone (pypkjs),
through which apps can be installed on the emulator and its buttons pressed. `pebble-tool` starts it that way. The
emulator itself accepts connections from this computer only, unless you start it with `pebble` in a terminal: then all
its ports are open to the network. On a network that you do not trust, turn on a firewall first, for example with
`sudo ufw enable`, or do not start the emulator.

### Updates and removal

The app does not update itself on Linux. When there is a new version, the toolbar shows **Update available**, with a link
to the release page; run `install-linux.sh` again, or download the new package and install it as above. Your settings stay. The setting `pebble.update.mode`
is `default` (check by itself), `manual` (only with **Help > Check for Updates...**) or `none`.

`sudo apt remove pebble-workbench` removes the app. Your home folder is not touched. These are yours to keep or delete:

| What | Where |
|---|---|
| Settings and extensions | `~/.theia`, which other applications built on Theia use too |
| Window state and caches | `~/.config/Pebble Workbench` |
| Pebble Workbench's own data | `~/.pebble-workbench` |
| pebble-tool and the SDK, also used outside the app | `~/.local/share/uv`, `~/.local/share/pebble-sdk` |

### Build the package yourself

With Node.js 24, Git and the packages `build-essential pkg-config libx11-dev libxkbfile-dev libsecret-1-dev`, run
`bash build-deb.sh` in a checkout. It writes the package to `dist/desktop`.
