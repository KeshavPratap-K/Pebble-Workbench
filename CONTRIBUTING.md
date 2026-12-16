# Contributing

Thanks for helping. This is an alpha, so small, focused changes and clear bug reports are the most
useful.

## Reporting problems

Open an issue with one of the [issue forms](https://github.com/KeshavPratap-K/Pebble-Workbench/issues/new/choose):
bug report, installation or setup problem, feature request, documentation, or alpha feedback. Do not paste
tokens, account details or private project code. For security problems, see [SECURITY.md](SECURITY.md).

## Requirements

- Windows 10 or 11, 64-bit.
- Node.js 24 or newer, with the npm that comes with it.
- The native build tools that Theia needs on Windows (Visual Studio Build Tools with the C++
  workload, and Python).
- To run the app against a real toolchain: WSL 2 and the `Pebble-Dev` runtime
  ([docs/setup.md](docs/setup.md)).

## Build and run

```powershell
npm ci
npm run download:plugins
npm run build
npm start
```

Close an installed Pebble Workbench first.

## Tests

**Unit tests** need no WSL and no runtime. Run them for every change:

```powershell
npm test
```

**Desktop smoke test (needs `Pebble-Dev`).** It starts the development app on a temporary profile
and checks a new project's build and run, the emulator, the panels and the Extensions view against
a registry on your own computer. Run `npm run build` first, then:

```powershell
npm run smoke
```

It refuses to start while an emulator is running. It installs a test app into the emulator of
`Pebble-Dev`, so the emulator's apps and settings change.

**Lint.** `npm run lint` runs ESLint, Stylelint and markdownlint; `npm run lint:fix` fixes what can be
fixed automatically. `npm run lint:sh` (ShellCheck) and `npm run lint:ps` (PSScriptAnalyzer, Windows
PowerShell) need those tools installed; CI runs both. `reuse lint` checks the license headers.

## Pull requests

- Anything beyond a small fix needs an issue first, so we can agree on the approach.
- Branch from `main` and keep one change per pull request. Fill in the pull request template.
- Pull requests are **squash-merged**: the title becomes the single commit on `main`. It follows a
  [Conventional Commits](https://www.conventionalcommits.org/) style, and the "PR title" check enforces it:

  ```text
  Type(scope): Summary in the imperative, starting with a capital letter, no trailing period
  ```

  Types: `Feat`, `Fix`, `Docs`, `Style`, `Refactor`, `Perf`, `Test`, `Build`, `CI`, `Chore`, `Revert`.
  The scope is optional and lower case, for example `emulator`, `runtime`, `wizard`, `installer`. Add `!` after the
  type or scope for a breaking change. At most 72 characters. For example:
  `Fix(emulator): Release held buttons when the window closes`.
- `main` is protected: the CI checks must pass before merging.

## Changes

- Keep changes small and reviewable. Prefer existing Theia functionality and supported Pebble
  tooling over new code. Do not patch Theia or edit `node_modules`.
- Add a test for each bug fix where one is practical.
- Say in the pull request what you ran and what you did not.
- `pebble-core` must not import `vscode` or `@theia/*`.
- Line endings: `*.sh` files are LF, `*.ps1` files are CRLF.

By contributing, you agree that your contribution is licensed under the
[Eclipse Public License 2.0](LICENSE), and that you have the right to submit it.
