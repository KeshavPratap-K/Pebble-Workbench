# shellcheck shell=bash
# The commands pew and pebble-workbench start the app through its launcher, which leaves the terminal free. The link
# that electron-builder adds below, to the program itself, has priority 100.
bin='/opt/Pebble Workbench/bin'
chmod 755 "$bin/pew" "$bin/pebble-workbench"
if type update-alternatives >/dev/null 2>&1; then
    update-alternatives --install /usr/bin/pebble-workbench pebble-workbench "$bin/pebble-workbench" 110 || true
fi
# Another program may have the short name.
if [ "$(readlink /usr/bin/pew)" = "$bin/pew" ] || ! { [ -e /usr/bin/pew ] || [ -L /usr/bin/pew ]; }; then
    ln -sf "$bin/pew" /usr/bin/pew
else
    echo 'The command pew belongs to another program and was not changed. Use pebble-workbench.'
fi

