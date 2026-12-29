#!/usr/bin/env bash
# Builds Pebble Workbench and creates its Linux package, on Ubuntu 24.04 x64 with Node.js 24:
#   bash build-deb.sh
# The version comes from the root package.json. The result is dist/desktop/pebble-workbench_<version>_amd64.deb plus a
# .sha256 file and the install script next to it. Nothing is signed, published or installed.
# With little memory, limit the bundler: GOGC=30 GOMEMLIMIT=1300MiB bash build-deb.sh
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
step() { printf '\n== %s\n' "$1"; }

[[ $(uname -sm) == 'Linux x86_64' ]] || { echo 'The package is built on Linux x64.' >&2; exit 1; }
version=$(node -p "require('./package.json').version")
desktop=$(node -p "require('./apps/desktop/package.json').version")
[[ $version == "$desktop" ]] || { echo "package.json has version $version, apps/desktop/package.json $desktop." >&2; exit 1; }

[[ -d node_modules ]] || { step 'Install dependencies (npm ci)'; npm ci; }
[[ -d apps/desktop/plugins ]] || { step 'Download the pinned extensions'; npm run download:plugins; }
step 'Compile'
npm run build -w @pebble-workbench/core -w @pebble-workbench/theia
step 'Third-party notices'
node release/third-party-notices.mjs dist/notices
step 'Bundle and package'
npm run package -w @pebble-workbench/desktop
step 'Check the package contents'
node release/check-package.mjs

cd dist/desktop
deb=pebble-workbench_${version}_amd64.deb
sha256sum "$deb" | tee "$deb.sha256"
cp ../../release/install-linux.sh .
