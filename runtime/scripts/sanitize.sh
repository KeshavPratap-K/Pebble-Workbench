#!/usr/bin/env bash
# Prepare a project-owned runtime distribution for export. Runs as root INSIDE that
# distribution; started by export-runtime.ps1 after the host-side ownership check.
# Removes only per-install, host-specific and temporary state: ownership marker, provisioning
# logs, emulator state, caches, shell histories, temp files, log contents and the files WSL
# regenerates at every start (/etc/hosts, /etc/resolv.conf). Keeps the toolchain, the dpkg
# database and APT lists. Idempotent; prints everything it removes.
set -Eeuo pipefail
umask 022
cd /
die() { echo "sanitize: ERROR: $*" >&2; exit 1; }
step() { echo "==> $*"; }

[[ $(id -u) -eq 0 ]] || die "must run as root"
[[ ${PW_INSTALL_ID:-} =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || die "PW_INSTALL_ID required"
MARKER=/etc/pebble-workbench/owner.json
if [[ -f $MARKER ]]; then
  grep -q "\"installId\": \"$PW_INSTALL_ID\"" "$MARKER" || die "ownership marker does not match; refusing"
elif [[ ! -f /etc/pebble-workbench/provisioned.json ]]; then
  die "no ownership marker and no provisioning stamp; not a Pebble Workbench runtime"
fi
if pgrep -u pebble >/dev/null; then
  die "processes of user 'pebble' are running (emulator?); stop them first"
fi

remove() {
  local p
  for p in "$@"; do
    if [[ -e $p || -L $p ]]; then
      # Never into a file system mounted below $p (WSL mounts some folders under /tmp).
      rm -rf --one-file-system -- "$p"
      echo "    removed $p"
    fi
  done
}

step "Provisioning logs"
remove /etc/pebble-workbench/.provision.lock /var/log/pebble-workbench

step "Emulator state (everything in the pebble-tool data directory except installed SDKs)"
data=/home/pebble/.local/share/pebble-sdk
for entry in "$data"/* "$data"/.[!.]*; do
  if [[ -e $entry && $(basename "$entry") != SDKs ]]; then
    remove "$entry"
  fi
done

step "Caches, histories and temporary files"
apt-get clean
remove /root/.cache /home/pebble/.cache /root/.npm /home/pebble/.npm
for home in /root /home/pebble; do
  remove "$home/.bash_history" "$home/.python_history" "$home/.lesshst" "$home/.wget-hsts" "$home/.viminfo"
done
for entry in /tmp/* /tmp/.[!.]* /var/tmp/* /var/tmp/.[!.]*; do
  if mountpoint -q "$entry"; then
    echo "    kept $entry (mounted by WSL)"
  elif [[ -e $entry || -L $entry ]]; then
    remove "$entry"
  fi
done

step "Log file contents (files kept, truncated)"
find /var/log -type f -size +0 -print -exec truncate -s 0 {} + | sed 's/^/    truncated /'

step "Host-specific files that WSL regenerates at the next start"
remove /etc/hosts /etc/resolv.conf
if [[ -s /etc/machine-id ]]; then
  : >/etc/machine-id
  echo "    emptied /etc/machine-id"
fi

step "Remaining entries in home directories (review)"
for home in /root /home/pebble; do
  echo "    $home: $(find "$home" -mindepth 1 -maxdepth 1 -printf '%f ')"
done

# Last, so an interrupted run can be repeated: the marker identifies this installation.
step "Ownership marker"
remove "$MARKER"
step "Sanitized"
