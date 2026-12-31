# Architecture

```text
Windows
  Electron + Eclipse Theia desktop           apps/desktop
    Pebble views and commands (frontend)     packages/pebble-theia/src/browser
    Native window features                   packages/pebble-theia/src/electron-*
    Thin backend adapter (Theia RPC)         packages/pebble-theia/src/node
      Pebble logic, no Theia imports         packages/pebble-core
              |
        wsl.exe, and loopback connections
              |
WSL 2: Pebble-Dev (Ubuntu Base 24.04)        runtime/
  pebble-tool and Pebble SDK, ARM toolchain
  QEMU, pypkjs (phone simulator), websockify
  Node.js, clangd
```

## Principles

- Use Theia's own features and the official Pebble tools. Theia is not patched; behaviour is changed
  through its dependency injection.
- No server of our own and no new protocol where a supported interface exists.
- Projects stay ordinary Windows folders; the runtime sees them under `/mnt`. Nothing is copied or
  synchronised.

## Packages

- **`pebble-core`**: WSL process handling, the project and build workflow, PBW checks, emulator
  sessions and controls, phone plugins, watch installation, runtime checks, extension sources and
  VSIX checks, and the Pebble skills for agents (the bundled one, and a pinned download). It is testable without the IDE.
- **`pebble-theia`**: views, commands, toolbar, themes and stylesheets, and the backend that exposes
  `pebble-core` to the window. `common/` holds the RPC protocols and the platform table.
- **`apps/desktop`**: the application: Theia packages and bundled VS Code extensions (all pinned in
  its `package.json`), branding, splash, installer configuration and bundled skills.

## Running Linux programs

Every call is `wsl.exe --distribution <name> --user <user> --exec <program> <args...>` with an
argument array and no shell on the Windows side. Names and arguments are validated. Development
commands run as the non-root user.

The runtime is `Pebble-Dev` unless the user chooses another distribution in Runtime Setup; that
choice is stored in `%USERPROFILE%\.pebble-workbench\ide\runtime.json`. Setup only reads from a
user's own distribution.

## Emulator

There is one emulator per platform. pebble-tool's `--vnc` mode allows only one, so the IDE starts
pebble-tool without it and points `PEBBLE_QEMU_PATH` at a small wrapper that puts each QEMU display
on its own loopback VNC port, with a websockify per emulator. The panel shows it with noVNC. An
emulator is identified by its processes, never by a port. Controls use pebble-tool's `emu-*`
commands or pypkjs's WebSocket.

## C language support

clangd runs in the runtime and is started through `wsl.exe`. `compile_commands.json` comes from
`pebble compile-commands`, for the platform selected for Run.

## Extensions and AI

Extensions are Theia's own (`vsx-registry`, `plugin-ext`). The IDE adds source configuration and
package checks. A project's settings cannot add extension sources or turn on automatic updates.

The AI panel installs the official Claude Code or Codex extension through that same path and shows
the extension's own view in its place; GitHub Copilot uses Theia's AI Chat (`ai-*`). The IDE adds no
model, agent or chat of its own.

## User interface

Colours are defined in `packages/pebble-core/src/themes.ts`; sizes, radii and spacing in `style/pebble-tokens.css`.
The Pebble stylesheets must load after Theia's.
