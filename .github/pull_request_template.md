<!--
The title becomes the commit on main (pull requests are squash-merged), so it follows Conventional Commits:
  type(scope): summary in the imperative, lower case, no trailing period
  types: feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert
  for example: fix(emulator): release held buttons when the window closes
Anything beyond a small fix needs an issue first. Read CONTRIBUTING.md, "Pull requests".
-->

## What it changes and why

<!-- The problem, its cause, and what this does about it. -->

Fixes #

## Checklist

Tick what you did. An empty box with a reason is fine.

- [ ] One change, on a branch from `main`
- [ ] The title follows Conventional Commits
- [ ] `npm run build` passes
- [ ] `npm run lint` passes
- [ ] `npm test` passes
- [ ] A test for the change, where one is practical
- [ ] `CHANGELOG.md` updated, for a change users notice
- [ ] The matching guide in `docs/` updated
- [ ] No new dependency, or the reason for it is below
- [ ] No secrets, tokens, personal paths or private project code

## Tested by hand

- **What I tried, and what happened:**
- **Windows version and runtime** (`Pebble-Dev` or own distribution):
- **Screenshots** (for UI changes):

## Not tested

<!-- Be honest: this is what reviewers check first. -->
