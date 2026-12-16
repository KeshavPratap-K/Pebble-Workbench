# Pebble Workbench

A local Windows IDE for Pebble watchfaces and watchapps. It is built on
[Eclipse Theia](https://theia-ide.org) and Electron. The official Pebble tools and the QEMU emulator
run in a dedicated WSL 2 distribution, so your projects stay ordinary folders on your Windows drive.

![Pebble Workbench with a project open and the emulator running](docs/screenshot.png)

> **Alpha.** Version 0.2.0-alpha is an early release for testing. Expect rough edges, and keep your
> projects in Git.

Pebble Workbench is an independent community project. It is not affiliated with or endorsed by
Core Devices, the Eclipse Foundation or Microsoft.

## What it does

- Create, build, run and export Pebble projects; compiler errors in the Problems view.
- Emulators for the Pebble platforms inside the IDE, several at once, with watch buttons, time,
  battery, sensor and phone-plugin controls, and app settings pages (Clay or your own).
- C code completion and diagnostics with clangd; Source Control with your installed Git; Windows
  and WSL terminals.
- Extensions from [Open VSX](https://open-vsx.org) or `.vsix` files ([guide](docs/extensions.md)).
- Optional AI agent: the official Claude Code or Codex extension, or GitHub Copilot, in one AI panel
  ([guide](docs/ai.md)).
- Install on a real watch through the Pebble app (not yet tested with a real phone and watch).

Local development needs no account and no cloud service, and Pebble Workbench has no telemetry.

## Install

You need Windows 10 or 11 (64-bit) with WSL 2, and about 4 GB of free disk space.

There are two downloads, published with their SHA-256 on the release page:

1. **The IDE installer**, `Pebble-Workbench-Setup-<version>.exe`. It installs for your user only.
   The alpha is not code-signed, so Windows SmartScreen may warn about an unknown publisher.
2. **The runtime archive**, `pebble-dev-runtime-<version>.tar.xz`.

The [setup guide](docs/setup.md) has the full steps, requirements, troubleshooting and removal.

## The WSL runtime

The runtime is a WSL 2 distribution called `Pebble-Dev`, with the Pebble SDK and toolchain, the
emulator and clangd. The setup script imports it under your user folder, checks the archive's
checksum, and does not change your other distributions, the default distribution or `.wslconfig`.
You can instead point the IDE at your own distribution (untested).

You can also build the runtime yourself from the pinned official sources; see
[runtime/README.md](runtime/README.md).

Building a project runs that project's own code. WSL is not a security sandbox: only open projects
you trust.

## Known limitations

- Windows only; only `Pebble-Dev` is tested as the runtime.
- Installing on a real watch, the account sign-in and watch logs are untested with real devices.
- The emulator is not a full watch, and the `emery` platform is the most tested.
- No code signing. An installed copy checks this repository's releases for updates and downloads them
  (setting `pebble.update.mode`; `none` turns it off).
- No AI agent has completed a real request through the IDE.

The [setup guide](docs/setup.md#known-limitations-of-the-alpha) lists the rest.

## Build from source

```powershell
npm ci
npm run download:plugins
npm run build
npm start
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for requirements and tests, and
[ARCHITECTURE.md](ARCHITECTURE.md) for how the parts fit together.

## License

Pebble Workbench's own code is licensed under the [Eclipse Public License 2.0](LICENSE).
It includes and depends on third-party software under other licenses; see [NOTICE.md](NOTICE.md).
Using the Pebble SDK means accepting the Pebble Terms of Use and Developer License.
