#!/bin/sh
# The command pew (and pebble-workbench) on Linux, and in Git Bash on Windows. See scripts/pew.js.
app=$(dirname -- "$(dirname -- "$(realpath -- "$0")")")
exe=pebble-workbench
if [ -f "$app/Pebble Workbench.exe" ]; then
  # WSL puts the PATH of Windows after its own, so a WSL terminal finds this file too.
  if ! command -v cygpath >/dev/null 2>&1; then
    echo 'pew: not supported in a WSL terminal. Run pew in PowerShell, Command Prompt or Git Bash.' >&2
    exit 1
  fi
  app=$(cygpath -m -- "$app")
  exe='Pebble Workbench.exe'
fi
unset PEW_COMMAND_LINE
ELECTRON_RUN_AS_NODE=1 exec "$app/$exe" "$app/resources/app.asar/scripts/pew.js" "$@"
