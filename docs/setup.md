# Setting up Pebble Workbench (public alpha)

Pebble Workbench is a local Windows IDE for Pebble watchfaces and watchapps. It has two separate
downloads:

1. **The IDE installer** (`Pebble-Workbench-Setup-<version>.exe`), about 150-250 MB.
2. **The runtime archive** (`pebble-dev-runtime-<version>.tar.xz`), about 470 MB, plus its SHA-256. It holds
   the official Pebble SDK and toolchain, the emulator and clangd in a dedicated WSL 2 distribution
   called `Pebble-Dev`.

Local development needs no account and no cloud service, and there is no telemetry. A Pebble account is needed
only to install on a watch through CloudPebble (step 5). Your projects stay ordinary folders on your Windows drive.

## Requirements

- Windows 10 or 11, 64-bit, with hardware virtualization enabled in the firmware.
- **WSL 2.** If `wsl --status` fails, install it yourself from an administrator terminal with
  `wsl --install --no-distribution`, then restart Windows. Pebble Workbench never enables Windows
  features, never needs administrator rights and never changes your other WSL distributions or
  your `.wslconfig`.
- About 4 GB of free disk space for the runtime (the setup script asks for 10 GB of headroom).
- Optional: [Git for Windows](https://git-scm.com/download/win) for the Source Control view. The IDE uses your
  installed Git, its configuration and its credential manager; it never installs or configures Git.

## 1. Install the IDE

Run the installer. It asks no questions: a small progress window appears and then Pebble Workbench starts.
It installs for your user only (no administrator prompt) into `%LOCALAPPDATA%\Programs\Pebble Workbench`;
an existing installation keeps its folder. The alpha is **not code-signed**, so Windows SmartScreen may warn that the publisher is unknown; check the installer's
SHA-256 against the published value before you choose "Run anyway".

**Updates.** An installed copy asks GitHub for a newer release about 30 seconds after it starts and every four
hours, and downloads it; the toolbar then offers **Restart to Update**. Nothing about you is sent. **Help > Check
for Updates...** checks at once. The setting `pebble.update.mode` is `default`, `manual` (check only when asked)
or `none` (never).

Running the installer again repairs or updates the installation without asking. It replaces the program files
and shortcuts; files you added to the install folder are removed. Your projects, settings and `Pebble-Dev` are
not changed. Close the IDE first.

### Runtime Setup

While the runtime is not ready, Pebble Workbench opens **Pebble Workbench Setup** at start; you can open it any
time with **Pebble > Runtime Setup**. **Set up later** closes it.

- **Pebble Workbench runtime** (recommended): uses `Pebble-Dev`. If it is missing, the page shows the command of
  step 2; run it, then choose **Refresh**.
- **Advanced: my own WSL distribution**: choose a WSL 2 distribution and enter the Linux user under which you
  installed the Pebble SDK (not `root`; no password is asked for). The check page lists each requirement. For
  what is missing, **Install instructions** opens the official page, <https://developer.repebble.com/sdk/>, in your
  browser. Install it yourself, then choose **Refresh**. **Use this distribution** saves the choice and reloads
  the window.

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
| Git for Windows (on Windows, not in the distribution) | optional; Source Control needs it |

Setup and its checks only read; they start the distribution if it is stopped. They never install, configure,
stop or remove anything in it. Using it afterwards is different, because the IDE works there as your user:

- Builds run your project's code with that user's rights.
- **Reset Emulator** deletes that user's emulator apps and settings, also those you made outside the IDE.
- **Stop** can end an emulator of that user that you started yourself.
- The sign-in for watch installation is stored in that user's home.

Only `Pebble-Dev` is tested. The choice is kept in `%USERPROFILE%\.pebble-workbench\ide\runtime.json`.

### Development environment

The **Pebble** panel on the right and the **Welcome** page (shown while no folder is open, also **Help > Welcome**)
show the same checks for the runtime in use. Welcome lists all of them. The panel lists only what is missing or has a
warning; **Show all 13 checks** lists the rest.

- The checks run when one of the two is first shown, and both show that result. **Refresh** runs them again. Like Runtime Setup, they only read, and they start the distribution if it is stopped.
- Under each missing item or warning there are the commands to fix it, with a copy button, and links that open in your
  browser. The label before a command says where it runs: **WSL** or **PowerShell**. Nothing is run for you.
- **Open WSL Terminal** opens a shell in the distribution as its configured user. It works once the **Distribution** and
  **Linux user** checks pass, even while other items are missing.
- **Change environment** opens Pebble Workbench Setup, where you choose `Pebble-Dev` or your own distribution.

`Pebble-Dev` has no `sudo`. To repair it, run the PowerShell command that the page shows: the setup script of step 2
without the two archive arguments. It checks that the distribution is its own, installs what is missing from the
internet and restarts `Pebble-Dev`, so stop the emulator first. This repair has not been tested on a distribution
imported from the runtime archive.

## 2. Install the runtime

1. Download the runtime archive and note its SHA-256 from the same release page.
2. Open PowerShell and run (replace the path and the hash):

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\Programs\Pebble Workbench\resources\runtime\scripts\create-runtime.ps1" -RuntimeArchive "C:\Downloads\pebble-dev-runtime-<version>.tar.xz" -RuntimeArchiveSha256 <sha256>
   ```

   If you installed the IDE elsewhere, use `<install folder>\resources\runtime\scripts\create-runtime.ps1`.
   The IDE shows this exact command, with its own path, when the runtime is missing.

What the script does:

- It checks the archive's SHA-256 and refuses to continue if it differs.
- It imports the archive as the WSL 2 distribution `Pebble-Dev` under `%USERPROFILE%\.pebble-workbench\runtime\wsl\Pebble-Dev`.
- It writes an ownership marker inside the distro and a record in `%USERPROFILE%\.pebble-workbench\runtime\state`.
- It checks the tool versions in the archive. It downloads nothing, and it takes a few minutes.
- It refuses to touch a distribution called `Pebble-Dev` that it did not create.
- It never changes your default distribution, your other distributions or `.wslconfig`, and never runs `wsl --shutdown`.

## 3. First project

1. Start **Pebble Workbench**. The **Pebble** panel on the right should say
   "All checks passed", with the installed versions, such as "pebble-tool 5.3.3 · SDK 4.44". If something is
   missing, it also says what to do.
2. Choose **Pebble > New Project...**, enter a name and pick a parent folder. The new project opens.
3. Click **Build**, then **Run** on the toolbar. The emulator (Pebble Time 2, `emery`) appears in the
   **Emulator** panel, and the app's logs appear in the **Pebble Logs** output.
4. Try the watch buttons, time, battery and weather controls in the Emulator panel, and edit
   `src/c/<name>.c`. clangd shows errors as you type, and **Build** errors appear in the Problems view.
   Files changed by other programs reload by themselves; if you have unsaved edits, you choose what to keep.
5. If your app has a settings page (Clay or your own), open the three-dot menu in the Emulator panel's header and
   choose **App / Watchface Settings...**. The page opens in its own window, as on the phone, and Save sends the settings to the running app.
6. **Source Control** shows the project's Git changes. It starts once you trust the folder.
7. **Terminal:** `+` opens the default terminal, and the arrow beside it lists all profiles (Pebble-Dev, PowerShell,
   Command Prompt, and PowerShell 7 if installed) and sets the default. Both kinds start in the project folder.
   `pebble` is in Pebble-Dev; your Windows tools are in the Windows terminals.
8. The minus in a panel's header hides the panel; its activity bar icon brings it back. The bottom panel can also be
   maximized. Hiding a panel stops nothing that runs in it.
9. The status bar shows the open app, the language server and, if there are any, the numbers of errors and warnings.
   Line endings, language status, Prettier and the bottom panel button are hidden. To show them, search
   the settings for `pebble.statusBar.hidden`; an empty list shows everything. The commands work either way:
   **Change End of Line Sequence**, **Format Document**, **View > Appearance > Toggle Bottom Panel**.

Building runs your project's own code (its `wscript`). Pebble Workbench asks you to trust a folder
before it builds it; only open projects you trust.

## 4. Export the app as a PBW file

**Export PBW** (toolbar, **Pebble** menu or Command Palette) saves a copy of the file that the Pebble SDK built,
in a folder that you choose. If there is no build, or if files changed since the last one, it asks first: you can
build and export, export the existing file anyway, or cancel. It does not upload anything.

Edits inside `node_modules` packages are not noticed. After such an edit, build before you export.

## 5. Install on a real watch

**Install on Watch** (same places) uses the Pebble tool's Developer Connection through the Pebble app on your phone.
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

**Logs of the watch:** tick **Stream the watch's logs afterwards**, or use **Pebble > Start Physical Watch Logs**. They are
in the **Physical Watch Logs** output, apart from the emulator's. **Stop Physical Watch Logs** ends only them.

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

| Message | What to do |
|---|---|
| "WSL is not installed." | Install WSL 2 as described under Requirements, restart, then install the runtime. |
| "The managed runtime "Pebble-Dev" is not installed." | Run step 2. |
| "The distribution "…" is not installed." | The distribution you selected is gone. Choose another with **Pebble > Runtime Setup**. |
| "…runtime.json is not valid" | Choose the runtime again with **Pebble > Runtime Setup**. |
| ""Pebble-Dev" exists but has no Pebble Workbench ownership marker" | A distro with that name was not created by Pebble Workbench. Rename or remove it yourself if it is yours to remove, then run step 2. |
| "A Pebble emulator from an earlier session is still running" | Click **Stop Emulator**. |
| "Git not found" in Source Control | Install Git for Windows, then restart the IDE. If Git is in an unusual folder, set `git.path` in the settings. |
| "CloudPebble is reachable, but the phone did not connect to it." | On the phone, check that the watch is connected, that Dev Connection is on, and that the Pebble account is the same as on the PC. |
| "Port 60000 ..." while signing in | Another program, or an earlier sign-in, uses the port that the Pebble tool needs for the answer of the sign-in page. Close it and sign in again. |
| The sign-in page ends with "cannot reach localhost" | The browser could not reach the Pebble tool in WSL. Run `pebble login --no-open-browser` in a Pebble-Dev terminal and tell us; this was tested only with WSL's mirrored networking. |
| A build fails | Read the first error in the notification or the Problems view; **Show Output** opens the full build log. |

## Uninstall

- IDE: **Settings > Apps > Installed apps > Pebble Workbench > Uninstall**.
- Runtime: when Runtime Setup created `Pebble-Dev` (a new environment or an imported archive), the uninstaller
  asks whether to remove it too. The answer is **No** unless you choose **Yes**; **Yes** deletes the
  distribution and every file in it. It is removed only when its host record, its install folder and the
  ownership marker inside it all show that Pebble Workbench made it. A distribution you chose as an existing
  one is never offered, and a silent uninstall (`/S`, which an upgrade runs) never removes anything.
- To remove it yourself (destructive; it deletes everything inside the distro): first check that
  `%USERPROFILE%\.pebble-workbench\runtime\state\Pebble-Dev.json` exists. Then run
  `wsl --unregister Pebble-Dev` and delete `%USERPROFILE%\.pebble-workbench`.

## Known limitations of the alpha

- One emulator per platform, at most four at once, and one IDE window at a time should use the emulator.
  `emery` is the most tested platform.
- The emulator is not a full watch: after **Phone > Disconnected**, apps hear of it after about 25 seconds, as
  on a watch, but on `emery`, `flint` and `gabbro` AppMessage keeps working. These three also deliver no
  compass readings. Health data has no controls.
- C code intelligence follows the platform selected for Run, one at a time. A header is checked with
  `<pebble.h>` included first; one that relies on more from the file including it still shows errors. An open
  Pebble SDK header (read-only) can show a few errors of its own.
- The panel's display connection stays on loopback, but other emulator listeners (pypkjs and QEMU's own
  ports) bind all interfaces, as pebble-tool starts them; Windows' WSL firewall blocks inbound connections by
  default.
- Clay settings pages need an internet connection: in the emulator, Clay loads them through its own
  plain-HTTP web page. Settings pages cannot use location, camera or other permissions.
- Installing on a real watch, the sign-in with a real account and the watch's logs have not been tested with real
  devices yet. USB (`--adb`) and Bluetooth serial connections of the Pebble tool are not offered.
- Watch logs show no source lines for a crash, and the IDE cannot tell whether the stream is connected before its first line.
- Markdown has highlighting but no preview; HTML, CSS and TypeScript have highlighting but no language server.
- Only the editor area and the bottom panel can be maximized, not the side panels.
- Not code-signed.
- Using the Pebble SDK means accepting the Pebble Terms of Use and Developer License that
  `pebble sdk install` shows.

Third-party notices are in `<install folder>\resources\THIRD-PARTY-NOTICES.txt`.
