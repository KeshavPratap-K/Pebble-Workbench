---
name: pebble-workbench-runtime
description: Use before executing Pebble SDK build, installation, emulator, screenshot, log or diagnostic commands inside Pebble Workbench, and before using a Pebble API. Selects the configured WSL runtime and preserves Windows-hosted project and Git operations.
---

# Pebble Workbench runtime

Where to run Pebble commands. It does not cover writing Pebble apps; use your other skills for that.

## First, check the marker

Read the environment variable `PEBBLE_WORKBENCH`. If it is not `1`, you are not in Pebble Workbench: ignore this skill and use the user's normal Pebble setup.

If it is `1`, these describe the runtime. Read them; do not assume names or paths.

| Variable | Meaning |
| --- | --- |
| `PEBBLE_WORKBENCH_RUNTIME` | `wsl`, or `native`: see the last section |
| `PEBBLE_WSL_DISTRO` | WSL distribution |
| `PEBBLE_WSL_USER` | Linux user |
| `PEBBLE_WSL_PEBBLE_TOOL` | Linux path of the `pebble` command |
| `PEBBLE_WSL_PYTHON` | Linux path of the Python that `pebble` runs on |

If the runtime is not `native` and they are empty, or the distribution or the tool cannot be started, tell the user and suggest **Pebble > Runtime Setup** or **Pebble > Check Runtime**. Never use another distribution or the default one instead.

## SDK docs

Before using a Pebble API, read its `.md` page; <https://developer.repebble.com/llms.txt> lists them.

## What runs where

- Windows, as usual: reading and editing source files, Git, your own tools.
- The WSL runtime: `pebble` (build, install, emulator, screenshot, logs), diagnostics and scripts that need the SDK.

The project stays in its Windows folder; do not copy it into WSL. Without the user's explicit approval, do not create or import a distribution, install an SDK or packages, change anything else in the runtime, or run `pebble wipe`. If a dependency is missing, say which.

## The emulator

Pebble Workbench runs its emulators without a window, one per platform and several at once, and shows them in its Emulator panel. The user may be using them now.

- Do not add `--vnc`, also where another skill or document does. A `pebble` command with `--emulator <platform>` and without `--vnc` uses the panel's emulator of that platform. With `--vnc`, `pebble` replaces the panel's emulator of that platform.
- For a platform that has no emulator running, `pebble` starts one in a separate window beside the panel's ones. Use the platform the user works with, and ask before starting another.
- A script that calls `pebble` for each platform, such as one that makes preview GIFs, starts such windows for the platforms that are not running. Ask before running it.
- Without the user's explicit approval, do not run `pebble kill`: it ends every emulator, the panel's included.

## Run a command

In PowerShell, from the project folder:

```powershell
wsl.exe --distribution $env:PEBBLE_WSL_DISTRO --user $env:PEBBLE_WSL_USER --cd "$PWD" --exec $env:PEBBLE_WSL_PEBBLE_TOOL build
```

In Git Bash, where `MSYS_NO_PATHCONV=1` is required so that Linux paths are not rewritten:

```bash
MSYS_NO_PATHCONV=1 wsl.exe --distribution "$PEBBLE_WSL_DISTRO" --user "$PEBBLE_WSL_USER" --cd "$(cygpath -w "$PWD")" --exec "$PEBBLE_WSL_PEBBLE_TOOL" build
```

- Replace `build` with any `pebble` arguments, each as its own argument, for example `install --emulator basalt` or `screenshot --emulator basalt --no-open shot.png`.
- `--cd` takes the Windows path, spaces included, and maps it to the same folder in Linux. Inside the command, use relative paths with `/`. Translate another Windows path with `--exec /usr/bin/wslpath -a 'C:\path to\file'`.
- `--exec` starts the program without a shell or profile, so `pebble` is not on `PATH`. A script that calls `pebble` needs it added; run Python scripts with the runtime's Python:

```powershell
$bin = $env:PEBBLE_WSL_PEBBLE_TOOL -replace '/[^/]+$'
wsl.exe --distribution $env:PEBBLE_WSL_DISTRO --user $env:PEBBLE_WSL_USER --cd "$PWD" --exec /usr/bin/env "PATH=${bin}:/usr/local/bin:/usr/bin:/bin" $env:PEBBLE_WSL_PYTHON scripts/example.py
```

## Native runtime (Linux)

With `PEBBLE_WORKBENCH_RUNTIME=native` the tools run on this computer, without WSL: ignore the `PEBBLE_WSL_*` variables and every `wsl.exe` example. Run `"$HOME/.local/bin/pebble" build` in the project folder. The rules for the emulator and for asking first are the same.
