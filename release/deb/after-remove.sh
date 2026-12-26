# shellcheck shell=bash
# The commands of after-install.sh. A pew that is not this package's stays.
bin='/opt/Pebble Workbench/bin'
if type update-alternatives >/dev/null 2>&1; then
    update-alternatives --remove pebble-workbench "$bin/pebble-workbench" || true
fi
if [ "$(readlink /usr/bin/pew)" = "$bin/pew" ]; then
    rm -f /usr/bin/pew
fi

