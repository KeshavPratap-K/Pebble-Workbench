<div align="center">

<img src="apps/desktop/resources/branding/icon-256.png" alt="Pebble Workbench logo" width="96">

# Pebble Workbench

**An IDE for Pebble watchfaces and watchapps, for Windows and (new) Linux.**

[![CI](https://github.com/KeshavPratap-K/Pebble-Workbench/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/KeshavPratap-K/Pebble-Workbench/actions/workflows/ci.yml)
[![CodeQL](https://github.com/KeshavPratap-K/Pebble-Workbench/actions/workflows/codeql.yml/badge.svg?branch=main)](https://github.com/KeshavPratap-K/Pebble-Workbench/actions/workflows/codeql.yml)
[![OpenSSF Scorecard](https://api.securityscorecards.dev/projects/github.com/KeshavPratap-K/Pebble-Workbench/badge)](https://securityscorecards.dev/viewer/?uri=github.com/KeshavPratap-K/Pebble-Workbench)
[![Latest release](https://img.shields.io/github/v/release/KeshavPratap-K/Pebble-Workbench?include_prereleases&label=release)](https://github.com/KeshavPratap-K/Pebble-Workbench/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/KeshavPratap-K/Pebble-Workbench/total)](https://github.com/KeshavPratap-K/Pebble-Workbench/releases)
[![License: EPL-2.0](https://img.shields.io/badge/license-EPL--2.0-blue)](LICENSE)
![Platform: Windows 10/11](https://img.shields.io/badge/platform-Windows%2010%20%7C%2011-0078D6)
![Platform: Ubuntu 24.04 or newer, alpha](https://img.shields.io/badge/platform-Ubuntu%2024.04%2B%20(alpha)-E95420)

[Download](https://github.com/KeshavPratap-K/Pebble-Workbench/releases/latest) ·
[Setup guide](docs/setup.md) ·
[Screenshots](docs/screenshots/README.md) ·
[Report a bug](https://github.com/KeshavPratap-K/Pebble-Workbench/issues/new/choose) ·
[Changelog](CHANGELOG.md)

</div>

Pebble Workbench is a local IDE for building Pebble apps on Windows. It is built on
[Eclipse Theia](https://theia-ide.org) and Electron. The official Pebble tools and the QEMU emulator run
in a dedicated WSL 2 distribution, so your projects stay ordinary folders on your Windows drive.
On [Linux](#linux), which is new, they run directly on the computer.

![Pebble Workbench with a project open and the emulator running](docs/screenshots/workbench.png)

More screenshots: the emulator controls, New Pebble Project, Runtime Setup and the Pebble panel are in
[docs/screenshots](docs/screenshots/README.md).

> [!WARNING]
> **Alpha.** Version 0.3.5-alpha is an early release for testing. Expect rough edges, and keep your
> projects in Git.

## Contents

- [Features](#features)
- [Requirements](#requirements)
- [Install](#install)
- [Getting started](#getting-started)
- [Updates](#updates)
- [Known limitations](#known-limitations)
- [Build from source](#build-from-source)
- [Repository layout](#repository-layout)
- [Contributing](#contributing)
- [Security](#security)
- [License](#license)
- [Acknowledgements](#acknowledgements)

## Features

- **Projects:** new Pebble projects, packages and plugins from a guided wizard, with the target
  platforms chosen up front. Build, run, clean and export a PBW, with compiler errors in the Problems view.
- **Emulator in the IDE:** every Pebble platform, several at once, with the watch casing and its buttons,
  keyboard control, touch, time, battery, steps and sleep, sensors, phone connection, phone plugins,
  app settings pages (Clay or your own), screenshots, GIF recordings of the screen and logs.
- **Editing:** C code completion and diagnostics with clangd, Source Control with your installed Git, and
  Windows and WSL terminals.
- **SDK management:** the Pebble panel shows the SDK and pebble-tool versions and offers updates when a
  newer release is out.
- **Extensions** from [Open VSX](https://open-vsx.org) or `.vsix` files ([guide](docs/extensions.md)).
- **Optional AI agent:** the official Claude Code or Codex extension, or GitHub Copilot, in one AI panel
  ([guide](docs/ai.md)). Nothing is installed or signed in unless you choose it.
- **Install on a watch** through the Pebble app's Developer Connection: your project, or any `.pbw` file
  (not yet tested with a real phone and watch).
- **Explorer integration:** "Open in Pebble Workbench" on folders and files.

Local development needs no account and no cloud service, and Pebble Workbench has no telemetry.

## Requirements

For Windows; [Linux](#linux) has its own section.

- Windows 10 version 2004 (build 19041) or newer, or Windows 11, 64-bit, with hardware virtualization enabled.
- **WSL 2.** If `wsl --status` fails, install it from an administrator terminal with
  `wsl --install --no-distribution` and restart Windows. Pebble Workbench never enables Windows features
  and never asks for administrator rights.
- 1.3 GB of free disk space for the installer, about 4 GB for the runtime, and an internet connection during setup.
- Optional: [Git for Windows](https://git-scm.com/download/win) for the Source Control view.

## Install

1. Download `Pebble-Workbench-Setup-<version>.exe` from the
   [latest release](https://github.com/KeshavPratap-K/Pebble-Workbench/releases/latest).
2. Check its SHA-256 against the `.sha256` file published next to it:

   ```powershell
   Get-FileHash .\Pebble-Workbench-Setup-0.3.5-alpha.exe -Algorithm SHA256
   ```

3. Run it. It installs for your user only, into `%LOCALAPPDATA%\Programs\Pebble Workbench`. The alpha is
   **not code-signed**, so Windows SmartScreen may warn about an unknown publisher; choose
   **More info > Run anyway** once the hash matches.

On first start, **Pebble Workbench Setup** opens and offers three ways to get a Pebble environment:

| Option | What it does |
|---|---|
| **Create environment** (recommended) | Creates the WSL 2 distribution `Pebble-Dev` from Ubuntu Base 24.04, pinned and checked by SHA-256, and installs the latest Pebble SDK, pebble-tool, the emulator and clangd. It takes about 15–20 minutes and shows its progress. |
| **Import an archive** | Creates the distribution from a `.tar`, `.tar.gz` or `.tar.xz` root file system you already have. |
| **Use an existing distribution** | Checks a distribution where you installed the Pebble SDK yourself. Setup only reads it and changes nothing in it. |

Setup never changes your default distribution, your other distributions or `.wslconfig`, and never runs
`wsl --shutdown`. The [setup guide](docs/setup.md) covers troubleshooting and removal.

### Linux

**The Linux version is new and has not been tested on many computers yet.** It needs Ubuntu 24.04 or newer, 64-bit x86.
The Pebble tools run directly on the computer, without WSL.

1. Download [`install-linux.sh`](https://github.com/KeshavPratap-K/Pebble-Workbench/releases/latest/download/install-linux.sh)
   from the latest release, and read it if you like.
2. In the download folder, run it:

   ```bash
   bash install-linux.sh
   ```

It first checks your computer and says what is missing, before it downloads or changes anything (`--check` stops there).
Then it downloads the package, checks its SHA-256 and installs it with `sudo apt install`, which asks for your password. You
can also [install the package yourself](docs/setup.md#install-the-package-yourself).

On first start, Runtime Setup installs what is missing of uv, pebble-tool and the Pebble SDK in your home folder. While the
emulator runs, one of its ports accepts connections from your network, so turn on a firewall on a network that you do not
trust. The [setup guide](docs/setup.md#linux) has the details, updates and removal.

> [!NOTE]
> Building a project runs that project's own code, and WSL is not a security sandbox. Only open projects
> you trust.

## Getting started

1. **File > New Pebble Project...**, choose what to make, then give it a name and a folder.
2. Pick a platform in the toolbar and choose **Run**. The project builds and opens in the emulator panel.
3. Press the watch buttons, or click around the watch and use the arrow keys.
4. **Export PBW** writes the app file you can share or install.

In a terminal, `pew .` opens the current folder in Pebble Workbench ([all commands](docs/setup.md#the-command-pew)).

## Updates

An installed copy checks this repository's releases about 30 seconds after it starts and every four hours,
downloads a newer version in the background, and shows a button in the toolbar. The button opens a small popup with
what is new, **Later** and **Restart**. Nothing about you is sent. **Help > Check for Updates...** checks at
once, and the setting `pebble.update.mode` (`default`, `manual` or `none`) controls it. Running a newer installer
over an existing installation updates it and keeps your settings, projects and `Pebble-Dev`.

On Linux the app only says that there is a new version and opens the release page. Run `install-linux.sh` again, or install
the new package yourself.

## Known limitations

- Linux is new and little tested, and has a package for Ubuntu only. On Windows, only `Pebble-Dev` is tested as the runtime.
- Installing on a real watch, the account sign-in and watch logs are untested with real devices.
- The emulator is not a full watch, and the `emery` platform is the most tested.
- The installer and the Linux package are not code-signed.
- No AI agent has completed a real request through the IDE yet.

The [setup guide](docs/setup.md#known-limitations-of-the-alpha) lists the rest.

## Build from source

You need Windows 10 or 11, Node.js 24 or newer, and the Visual Studio Build Tools with the C++ workload.

```powershell
npm ci
npm run download:plugins
npm run build
npm start
```

`npm test` runs the unit tests, and `npm run lint` the linters. `.\build-setup.ps1` builds the installer into
`dist\desktop`. On Ubuntu 24.04, `bash build-deb.sh` builds the Linux package ([how](docs/setup.md#build-the-package-yourself)).
[CONTRIBUTING.md](CONTRIBUTING.md) has the details.

## Repository layout

| Path | Contents |
|---|---|
| `apps/desktop` | The Electron application, installer configuration and branding |
| `packages/pebble-core` | Pebble logic without UI: runtime, projects, emulator, updates (no Theia imports) |
| `packages/pebble-theia` | The Theia extension: panels, emulator view, wizards, Runtime Setup |
| `runtime/scripts` | PowerShell and shell scripts that create and check `Pebble-Dev` |
| `release` | Build helpers: third-party notices, linters, checks of the packages |
| `third-party` | Licenses and notices of bundled software |
| `docs` | User guides |

## Contributing

Bug reports, feature requests and pull requests are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md)
first, and use the [issue forms](https://github.com/KeshavPratap-K/Pebble-Workbench/issues/new/choose).
Pull requests are squash-merged, so their titles follow [Conventional Commits](https://www.conventionalcommits.org/).

## Security

Please report security problems privately through
[Security > Report a vulnerability](https://github.com/KeshavPratap-K/Pebble-Workbench/security/advisories/new),
never in a public issue. See [SECURITY.md](SECURITY.md).

## License

Pebble Workbench's own code is licensed under the [Eclipse Public License 2.0](LICENSE). It includes and
depends on third-party software under other licenses; see [NOTICE.md](NOTICE.md). Using the Pebble SDK means
accepting the Pebble Terms of Use and Developer License.

## Acknowledgements

- [Eclipse Theia](https://theia-ide.org), the IDE framework this is built on.
- [Core Devices](https://repebble.com) and the [Rebble](https://rebble.io) community, who keep the Pebble
  SDK and tools alive.
- [noVNC](https://novnc.com), which shows the emulator's screen.

Pebble Workbench is an independent community project. It is not affiliated with or endorsed by Core Devices,
the Eclipse Foundation or Microsoft.
