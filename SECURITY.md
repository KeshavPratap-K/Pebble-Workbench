# Security

## Reporting a vulnerability

Please report security problems privately, through **Security > Report a vulnerability** on the
GitHub repository. Do not open a public issue. Include the version, the steps to reproduce and the
effect you expect an attacker to have.

This is a small project in alpha; there is no guaranteed response time. Only the latest release
receives fixes.

## What Pebble Workbench does not protect against

- **Projects are code.** Building a project runs its `wscript` and its dependencies, and running it
  runs its JavaScript. Only open and trust projects you trust.
- **WSL is not a sandbox.** Code in the runtime can reach your Windows drives.
- **Extensions** run with your Windows user's rights. Package checksums are recorded, not verified
  against a signature.
- **Emulator plugins** run in the emulator's phone simulator, which grants every permission.
- **Emulator ports.** The IDE's display connection stays on loopback, but some listeners that
  pebble-tool starts bind all interfaces. WSL's firewall blocks inbound connections by default.
- **Developer Connection on a local network** has no sign-in. Turn it off after use.
- **Installer** is not code-signed in the alpha. Check the published SHA-256.
