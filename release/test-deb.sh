#!/usr/bin/env bash
# Installs a built Linux package, starts the app from it on a virtual display, and removes it again:
#   bash release/test-deb.sh dist/desktop/pebble-workbench_<version>_amd64.deb
# For a computer that may be changed, such as a CI runner: it uses sudo and leaves the installed system packages behind.
# It needs xvfb and the checkout's node_modules, no Pebble tools, and stops when Pebble Workbench is already installed.
set -euo pipefail
step() { printf '\n== %s\n' "$1"; }
fail() { echo "FAIL $1" >&2; exit 1; }

deb=$(realpath -- "${1:?Usage: bash release/test-deb.sh <file.deb>}")
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
version=$(node -p "require('./package.json').version")
app='/opt/Pebble Workbench'
profile=/etc/apparmor.d/pebble-workbench
menu=/usr/share/applications/pebble-workbench.desktop
status() { dpkg-query --show --showformat='${db:Status-Status}' pebble-workbench 2>/dev/null || true; }
[[ $(status) != installed && ! -e $app ]] || fail 'Pebble Workbench is already on this computer; nothing was changed.'

# Without the recommended packages (Node.js, npm, clangd, Git), which only the Pebble tools need.
step 'Install'
trap '[[ $(status) != installed ]] || sudo apt-get remove --yes --quiet pebble-workbench' EXIT
sudo apt-get install --yes --quiet --no-install-recommends "$deb"
[[ $(status) == installed ]] || fail 'dpkg does not list the package as installed'
installed=$(dpkg-query --show --showformat='${Version}' pebble-workbench)
# electron-builder writes 0.3.0-alpha as 0.3.0~alpha, which apt puts before 0.3.0.
[[ $installed == "${version//-/\~}" ]] || fail "the package has version $installed, not ${version//-/\~}"
[[ $(realpath "$(command -v pebble-workbench)") == "$app/pebble-workbench" ]] || fail 'the command pebble-workbench does not start the app'
for f in "$menu" "$app/resources/app-update.yml" "$app/resources/THIRD-PARTY-NOTICES.txt" "$app/resources/licenses/LICENSE-Pebble-Workbench.txt"; do
  [[ -s $f ]] || fail "$f is missing"
done
# Without its profile, Ubuntu blocks the sandbox of the app.
if [[ -e /sys/module/apparmor/parameters/enabled && $(</sys/module/apparmor/parameters/enabled) == Y ]]; then
  [[ -s $profile ]] || fail "$profile is missing"
  echo "AppArmor is on, and the profile is there. Restricted user namespaces: $(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null || echo unknown)"
else
  echo 'AppArmor is off here, so its profile is not tested.'
fi

step 'Start the app and use it'
xvfb-run --auto-servernum --server-args='-screen 0 1440x900x24' \
  node tests/smoke/smoke.mjs --packaged /usr/bin --only start,extensions,agents

step 'Remove'
sudo apt-get remove --yes --quiet pebble-workbench
trap - EXIT
for f in "$app" "$menu" "$profile"; do
  [[ ! -e $f ]] || fail "$f is still there"
done
[[ ! -e /usr/bin/pebble-workbench && ! -L /usr/bin/pebble-workbench ]] || fail 'the command pebble-workbench is still there'
[[ $(status) != installed ]] || fail 'the package is still installed'
printf '\nPackage test ok: %s\n' "${deb##*/}"
