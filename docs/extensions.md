# Extensions

Pebble Workbench runs many VS Code compatible extensions through Eclipse Theia's plugin support.

## Find and install

Open **Extensions** in the activity bar (or **Show Extensions** in the command palette). Search
[Open VSX](https://open-vsx.org), then choose **Install**. The filter button beside the search box picks
the source and what to show: popular, recently updated, a category, installed, enabled, disabled,
updates or built-in. An active filter is named below the box; click it to clear it. A new installation
is active at once. Replacing a version, removing or disabling needs a window reload, which the IDE offers.

Available updates are one line with **Update all**. Click the line to see and install single updates.

The "..." menu of the view has:

- **Install from VSIX...** and **Install Extension from URL...**. The package is checked and shown
  (name, publisher, version, size, SHA-256, origin) before you confirm. These get no update checks.
- **Check for Extension Updates**.
- **Manage Extension Sources...**.

The settings `extensions.autoCheckUpdates` (on) and `extensions.autoUpdate` (off) count only as
your own user settings; a project cannot change them.

## Sources

Only official Open VSX is configured at first. You can add other registries that offer the Open VSX
HTTP API, without sign-in. In **Manage Extension Sources...** each source has a switch and a menu to
test, edit, move or remove it and to make it the default. The list is kept in `extension-sources.json` in the Theia configuration
folder (`%USERPROFILE%\.theia`), never in a project. If that file is damaged, no source is used and
the view says why; **Reset Extension Sources** restores the default.

With several sources, a search asks all enabled ones; the same identifier is listed once, from the
first source in order. An installed extension is updated only from the source it came from.

## Trust

Extensions are programs and run with your Windows user's rights. Install only what you trust, and
add only sources you trust. A "verified" mark on a registry you added is that registry's own claim.
Package signatures are not verified.

## Limits

- Only extensions that fit the supported VS Code API version and run on Windows x64 are offered.
  Theia implements part of the API, so an extension can install and still not work fully.
- Microsoft's Visual Studio Marketplace and registries that need sign-in are not supported.
- Downloads from a URL ignore the IDE's proxy settings.
- Extensions are stored in `%USERPROFILE%\.theia`, which other Theia applications share.
  Uninstalling Pebble Workbench leaves that folder.
