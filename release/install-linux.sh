#!/usr/bin/env bash
# Installs or updates Pebble Workbench on Ubuntu 24.04 or newer, 64-bit x86:
#
#   bash install-linux.sh                 check this computer, then download and install the latest release
#   bash install-linux.sh --check         only check
#   bash install-linux.sh <file.deb>      check, then install a package that you downloaded yourself
#
# It first checks the computer and shows every result; when something is missing, it stops there and changes nothing.
# Then it downloads the package from the GitHub release into a temporary folder, compares its SHA-256 and runs
# "sudo apt install" on it. Only that command runs as the administrator, and sudo asks for your password itself.
# It sends nothing about you or your computer.

# Everything is in functions that the last line starts, so a file that arrived only in part does nothing.
[ -n "${BASH_VERSION:-}" ] || { echo 'Run this script with bash: bash install-linux.sh' >&2; exit 1; }
set -euo pipefail

releases=https://github.com/KeshavPratap-K/Pebble-Workbench/releases
work='' # the temporary folder

# What the package needs at most, in MB: the app 410, apt's downloads 440, and 1370 for the system packages with the
# recommended ones on a system that has none of them. An update only replaces the app.
readonly need_new_mb=2300 need_update_mb=1000 need_temp_mb=300

fail() { printf '%s\n' "$1" >&2; exit 1; }

# at_least <version> <minimum>
at_least() { [[ -n $1 && $(printf '%s\n%s\n' "$1" "$2" | LC_ALL=C sort -V | head -n 1) == "$2" ]]; }

# MB as GB with one decimal, rounded down.
gigabytes() { printf '%d.%d GB' $(($1 / 1024)) $(($1 % 1024 * 10 / 1024)); }

# ---- The checks. Each takes the measured values and adds a row, and an advice when the computer does not pass.

labels=() values=() results=() advice=()
row() { labels+=("$1") values+=("$2") results+=("$3"); }

# check_system <ID> <ID_LIKE> <VERSION_ID> <NAME> <glibc version>
check_system() {
  local id=$1 like=$2 version=$3 name=$4 glibc=$5
  if [[ $id == ubuntu ]]; then
    if at_least "$version" 24.04 && at_least "$glibc" 2.38; then
      row 'Ubuntu version' "$version" ok
    else
      row 'Ubuntu version' "${version:-unknown}" 'needs 24.04 or newer'
      advice+=('Upgrade Ubuntu to 24.04 or newer, then run this again.')
    fi
  elif [[ " $like " == *' ubuntu '* ]]; then
    # Linux Mint, Pop!_OS and others have version numbers of their own; the C library shows which Ubuntu is below.
    if at_least "$glibc" 2.38; then
      row 'Linux system' "$name $version" 'ok (based on Ubuntu; not tested)'
    else
      row 'Linux system' "$name $version" 'needs a version based on Ubuntu 24.04 or newer'
      advice+=("Upgrade $name to a version based on Ubuntu 24.04 or newer, then run this again.")
    fi
  else
    row 'Linux system' "${name:-unknown} $version" 'needs Ubuntu 24.04 or newer'
    advice+=('The package is made for Ubuntu 24.04 or newer.')
  fi
}

# check_processor <uname -m> <dpkg architecture>
check_processor() {
  local shown=$1
  case $1 in
    x86_64) if [[ $2 == amd64 ]]; then shown='64-bit x86'; else shown='32-bit system'; fi ;;
    i?86) shown='32-bit x86' ;;
    aarch64) shown='64-bit Arm' ;;
    arm*) shown='32-bit Arm' ;;
  esac
  if [[ $shown == '64-bit x86' ]]; then
    row Processor "$shown" ok
  else
    row Processor "$shown" 'needs 64-bit x86'
    advice+=('Pebble Workbench only runs on 64-bit x86 computers (Intel or AMD).')
  fi
}

# check_space <label> <free MB, or empty when unknown> <needed MB>
check_space() {
  if [[ -z $2 ]]; then
    row "$1" unknown 'could not be checked'
  elif (($2 >= $3)); then
    row "$1" "$(if (($2 >= 10240)); then echo "$(($2 / 1024)) GB"; else gigabytes "$2"; fi) free" ok
  else
    row "$1" "$(gigabytes "$2") free" "needs $(gigabytes $(($3 + 102)))"
    advice+=('Free some disk space, then run this again.')
  fi
}

# check_github <yes|no|no-tool>
check_github() {
  if [[ $1 == yes ]]; then
    row GitHub reachable ok
  elif [[ $1 == no-tool ]]; then
    row 'Download tool' missing 'needs curl or wget'
    advice+=('Install curl with "sudo apt install curl", then run this again.')
  else
    row GitHub 'not reachable' 'needed for the download'
    advice+=('Check the internet connection, then run this again.')
  fi
}

show_rows() {
  local i width=13
  for i in "${values[@]}"; do ((${#i} <= width)) || width=${#i}; done
  for i in "${!labels[@]}"; do printf '  %-16s %-*s %s\n' "${labels[i]}" "$width" "${values[i]}" "${results[i]}"; done
}

# ---- What this computer has.

free_mb() { LC_ALL=C df -Pk -- "$1" 2>/dev/null | awk 'NR == 2 && $4 ~ /^[0-9]+$/ { print int($4 / 1024) }' || true; }

# fetch <address> [file]: downloads over HTTPS; without a file, only asks whether the address answers. Ubuntu's desktop
# has wget, but not always curl.
fetch() {
  if command -v curl >/dev/null; then
    if (($# == 1)); then
      curl --proto '=https' --fail --silent --head --location --connect-timeout 15 --max-time 30 --output /dev/null "$1"
    else
      curl --proto '=https' --fail --location --connect-timeout 15 --show-error --progress-bar --output "$2" "$1"
    fi
  elif (($# == 1)); then
    wget --https-only --quiet --spider --timeout=15 --tries=2 "$1"
  else
    wget --https-only --quiet --show-progress --timeout=30 --tries=3 --output-document="$2" "$1"
  fi
}

package_status() { dpkg-query --show --showformat="\${$1}" pebble-workbench 2>/dev/null || true; }

# check_computer <local package, or empty>
check_computer() {
  local file=${PEBBLE_WORKBENCH_OS_RELEASE:-/etc/os-release} system=() glibc need=$need_new_mb temp online=no
  # os-release is shell syntax by definition; read in a process of its own, without
  # variables of the same names from the environment (WSL sets NAME to the computer's name).
  # shellcheck source=/dev/null
  if [[ -r $file ]]; then
    mapfile -t system < <(unset ID ID_LIKE VERSION_ID NAME; . "$file" && printf '%s\n' "${ID:-}" "${ID_LIKE:-}" "${VERSION_ID:-}" "${NAME:-}")
  fi
  glibc=$(getconf GNU_LIBC_VERSION 2>/dev/null || true)
  check_system "${system[0]:-}" "${system[1]:-}" "${system[2]:-}" "${system[3]:-}" "${glibc#glibc }"
  check_processor "$(uname -m)" "$(dpkg --print-architecture 2>/dev/null || true)"
  [[ $(package_status 'db:Status-Status') != installed ]] || need=$need_update_mb
  check_space 'Disk space' "$(free_mb /usr)" "$need"
  if [[ -z $1 ]]; then
    # Usually the same disk; its own row only when it is too full.
    temp=$(free_mb "${TMPDIR:-/tmp}")
    [[ -z $temp ]] || ((temp >= need_temp_mb)) || check_space 'Temporary files' "$temp" "$need_temp_mb"
    if fetch "$releases/latest" 2>/dev/null; then online=yes
    elif ! command -v curl >/dev/null && ! command -v wget >/dev/null; then online=no-tool; fi
    check_github "$online"
  fi
}

# ---- Download and install.

# download: the latest package, checked, into $work. Sets $package.
download() {
  local version sums installed
  # The update feed of the release has its version.
  fetch "$releases/latest/download/latest-linux.yml" "$work/latest-linux.yml" 2>/dev/null \
    || fail 'The latest version could not be read from GitHub. Nothing was changed.'
  version=$(sed -n 's/^version: //p' "$work/latest-linux.yml")
  [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || fail 'GitHub gave no valid version. Nothing was changed.'
  installed=$(package_status Version)
  if [[ $(package_status 'db:Status-Status') == installed && $installed == "${version//-/\~}" ]]; then
    echo "Pebble Workbench $version is installed already, and it is the latest version."
    exit 0
  fi
  package=$work/pebble-workbench_${version}_amd64.deb
  echo "Downloading Pebble Workbench $version from $releases"
  fetch "$releases/download/v$version/${package##*/}" "$package" || fail 'The download failed. Nothing was changed.'
  fetch "$releases/download/v$version/${package##*/}.sha256" "$package.sha256" 2>/dev/null \
    || fail 'The checksum of the package could not be downloaded. Nothing was changed.'
  sums=$(<"$package.sha256")
  [[ $sums =~ ^[0-9a-f]{64}\ \ ([^/]+)$ && ${BASH_REMATCH[1]} == "${package##*/}" ]] || fail 'The checksum file is not valid. Nothing was changed.'
  (cd -- "$work" && sha256sum --check --status -- "${package##*/}.sha256") \
    || fail 'The downloaded package does not match its SHA-256 and was deleted. Nothing was changed. Please try again.'
  echo 'The package matches its SHA-256.'
}

main() {
  local only_check=no package='' i seen=''
  if (($# > 1)); then echo 'Usage: bash install-linux.sh [--check | file.deb]' >&2; exit 2; fi
  case ${1:-} in
    '') ;;
    --check) only_check=yes ;;
    -h | --help) printf '%s\n' 'Usage: bash install-linux.sh [--check | file.deb]' '' \
      'Checks this computer, then downloads and installs the latest Pebble Workbench.' \
      '  --check    only check' '  file.deb   install this package instead of downloading one'; exit 0 ;;
    -*) echo "Unknown option $1. Usage: bash install-linux.sh [--check | file.deb]" >&2; exit 2 ;;
    *)
      [[ -f $1 ]] || fail "There is no file $1."
      package=$(realpath -- "$1") ;;
  esac

  check_computer "$package"
  if ((${#advice[@]} > 0)); then
    printf '%s\n\n' "Pebble Workbench can't be installed on this computer."
    show_rows
    printf '\nNothing was downloaded or changed.'
    for i in "${advice[@]}"; do
      [[ $seen == *"|$i|"* ]] || printf ' %s' "$i"
      seen+="|$i|"
    done
    echo
    exit 1
  fi
  printf '%s\n\n' 'This computer can run Pebble Workbench.'
  show_rows
  echo
  [[ $only_check == no ]] || exit 0

  ((EUID != 0)) || fail 'Run this script as your own user, without sudo. It asks for your password when it installs the package.'
  command -v sudo >/dev/null || fail 'The command sudo is missing. An administrator can install the package with: apt install ./<file>.deb'
  if [[ -n $package ]]; then
    [[ $(dpkg-deb --field "$package" Package 2>/dev/null) == pebble-workbench ]] || fail "$package is not a package of Pebble Workbench."
    echo "Installing $package (a file of yours: its SHA-256 is not checked)."
  else
    work=$(mktemp -d)
    trap 'rm -rf -- "$work"' EXIT
    chmod 755 "$work" # apt reads the package as a user of its own
    download
  fi
  echo 'Installing it with: sudo apt install'
  sudo apt install "$package" || fail 'apt did not install the package; its messages are above. If it did not find other packages, run "sudo apt update", then this script again.'
  printf '\n%s\n' 'Pebble Workbench is installed. Start it from the applications menu, or with the command pew.'
}

{ main "$@"; exit; }
