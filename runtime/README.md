# Pebble-Dev runtime

A WSL 2 distribution that builds Pebble apps with the official toolchain: Ubuntu Base 24.04 (AMD64),
the latest `pebble-tool` (with pypkjs) and Pebble SDK (ARM GCC, GDB, `qemu-pebble`), Python 3.12, uv,
Node.js and npm, and clangd. No desktop, systemd, Docker or sudo. The default user is `pebble`.

Pins and provenance are in [`runtime-manifest.json`](runtime-manifest.json).

## Files

| Path | Purpose |
|---|---|
| `scripts/create-runtime.ps1` | Preflight, verified download or archive check, `wsl --import`, provisioning |
| `scripts/provision.sh` | Runs as root inside that distribution: ownership marker, packages, user, tools and SDK |
| `scripts/common.ps1` | Shared helpers and the ownership check |
| `scripts/export-runtime.ps1`, `scripts/sanitize.sh` | Export a dedicated build distribution as archives |

## Build it from the official sources

Needs the Store version of WSL (`wsl --version` works), virtualization and about 10 GB free. No
administrator rights are needed, and the scripts never enable Windows features.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File runtime\scripts\create-runtime.ps1
```

The scripts refuse to touch a distribution that they did not create. They do not change the default
distribution, other distributions or `.wslconfig`.

Using the Pebble SDK means accepting the Pebble Terms of Use and Developer License. Do not
redistribute an exported archive before you have met the licenses of everything in it.

## How the IDE calls it

`wsl.exe --distribution Pebble-Dev --user pebble --exec <absolute program> <args...>`, without
relying on shell startup files. Arguments that contain a double quote are refused.
