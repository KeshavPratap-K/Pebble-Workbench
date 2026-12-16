#!/usr/bin/env bash
# Pebble Workbench managed runtime provisioning.
#
# Runs as root INSIDE the managed WSL distribution only. Started by Runtime Setup or
# runtime/scripts/create-runtime.ps1, which pass the inputs from runtime/runtime-manifest.json
# as PW_* environment variables (see runtime/README.md). pebble-tool and the SDK are the
# latest releases (or a version the manifest names), never older than its minimum.
# Every step checks current state first: reruns skip completed work and download nothing.
#
# Progress for Runtime Setup goes to stdout in lines that start with "@@" (the "==> " lines name the
# steps): "@@apt <update|upgrade|install> <apt status line, or 'size <bytes>'>" from apt's own
# APT::Status-Fd, "@@size sdk <sdk-core bytes> <toolchain bytes>", and "@@out <line>" for the latest
# output of a long command (carriage returns turned into line ends). The full output stays in the log.
set -Eeuo pipefail
umask 022
cd /

LOG=/dev/null
die()  { echo "provision: ERROR: $*" >&2; exit 1; }
step() { echo "==> $*"; }
trap 'echo "provision: failed at line $LINENO (log: $LOG)" >&2' ERR
# Temporary files and folders of this run, removed however it ends.
TEMPS=()
trap 'rm -rf -- "${TEMPS[@]}"' EXIT

[[ $(id -u) -eq 0 ]] || die "must run as root"

# ---- Inputs: validated against strict patterns, never evaluated by a shell ----
need() {
  [[ -n ${!1:-} ]] || die "missing input $1"
  [[ ${!1} =~ $2 ]] || die "invalid value for $1"
}
need PW_DISTRO_NAME          '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'
need PW_INSTALL_ID           '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
need PW_PROVISION_REVISION   '^[0-9]+$'
need PW_APT_PACKAGES         '^[a-z0-9][a-z0-9.+-]*(,[a-z0-9][a-z0-9.+-]*)*$'
need PW_UV_VERSION           '^[0-9]+\.[0-9]+\.[0-9]+$'
need PW_UV_URL               '^https://github\.com/astral-sh/uv/releases/download/[0-9.]+/uv-x86_64-unknown-linux-gnu\.tar\.gz$'
need PW_UV_SHA256            '^[0-9a-f]{64}$'
need PW_PYTHON               '^/usr/bin/python3\.[0-9]+$'
need PW_PEBBLE_TOOL_VERSION  '^(latest|[0-9]+\.[0-9]+\.[0-9]+)$'
need PW_PEBBLE_TOOL_MIN      '^[0-9]+\.[0-9]+\.[0-9]+$'
need PW_SDK_VERSION          '^(latest|[0-9]+\.[0-9]+(\.[0-9]+)?)$'
need PW_SDK_MIN              '^[0-9]+\.[0-9]+(\.[0-9]+)?$'
need PW_SDK_REGISTRY         '^https://[a-z0-9.-]+$'
PW_NEW_INSTALL=${PW_NEW_INSTALL:-0}

# True when version $1 is $2 or newer.
ver_ge() { [[ $(printf '%s\n%s\n' "$2" "$1" | sort -V | head -n 1) == "$2" ]]; }

# ---- Environment checks ----
# shellcheck disable=SC1091
. /etc/os-release
[[ ${ID:-} == ubuntu && ${VERSION_ID:-} == 24.04 ]] || die "expected Ubuntu 24.04, found ${PRETTY_NAME:-unknown}"
[[ $(uname -m) == x86_64 && $(dpkg --print-architecture) == amd64 ]] || die "expected x86_64/amd64"
grep -qi microsoft /proc/sys/kernel/osrelease || die "not running under WSL"

STATE_DIR=/etc/pebble-workbench
MARKER=$STATE_DIR/owner.json
LOG_DIR=/var/log/pebble-workbench
install -d -m 0755 "$STATE_DIR" "$LOG_DIR"
LOG=$LOG_DIR/provision-$(date -u +%Y%m%dT%H%M%SZ).log
exec 9>"$STATE_DIR/.provision.lock"
flock -n 9 || die "another provisioning run is already active"

# Run a command with its output sent to the log; on failure show the log tail and stop.
run() {
  printf '+ %s\n' "$*" >>"$LOG"
  if ! "$@" >>"$LOG" 2>&1; then
    echo "provision: command failed: $*" >&2
    echo "---- last 40 lines of $LOG ----" >&2
    tail -n 40 "$LOG" >&2
    exit 1
  fi
}

# Like run, and each output line is also shown as "@@out <line>"; with CAPTURE set, also written there.
run_shown() {
  printf '+ %s\n' "$*" >>"$LOG"
  local rc=0
  "$@" 2>&1 | tr '\r' '\n' | while IFS= read -r line; do
    printf '%s\n' "$line" >>"$LOG"
    [[ -z ${CAPTURE:-} ]] || printf '%s\n' "$line" >>"$CAPTURE"
    printf '@@out %s\n' "$line"
  done || rc=$?
  if ((rc != 0)); then
    echo "provision: command failed: $*" >&2
    echo "---- last 40 lines of $LOG ----" >&2
    tail -n 40 "$LOG" >&2
    exit 1
  fi
}

# apt-get with its machine-readable status (APT::Status-Fd) shown as "@@apt <phase> <line>"; its
# ordinary output goes to the log. $1 is the phase, the rest are apt-get's arguments.
run_apt() {
  local phase=$1 rc=0
  shift
  printf '+ apt-get %s\n' "$*" >>"$LOG"
  { timeout 3600 apt-get "${apt_opts[@]}" -o APT::Status-Fd=3 "$@" 3>&1 1>>"$LOG" 2>&1 \
      | while IFS= read -r line; do printf '@@apt %s %s\n' "$phase" "$line"; done; } || rc=$?
  if ((rc != 0)); then
    echo "provision: command failed: apt-get $*" >&2
    echo "---- last 40 lines of $LOG ----" >&2
    tail -n 40 "$LOG" >&2
    exit 1
  fi
}

# The bytes that apt-get would download for these arguments (its --print-uris list), as "@@apt <phase> size <n>".
apt_size() {
  local phase=$1 bytes
  shift
  bytes=$(apt-get -y -qq --print-uris "$@" 2>>"$LOG" | awk '{ s += $3 } END { printf "%d", s }') || bytes=0
  printf '@@apt %s size %s\n' "$phase" "${bytes:-0}"
}

# ---- 1. Ownership marker (refuse to touch an unrecognised distribution) ----
step "Ownership marker $MARKER"
if [[ -f $MARKER ]]; then
  grep -q "\"installId\": \"$PW_INSTALL_ID\"" "$MARKER" \
    || die "ownership marker belongs to a different installation; refusing to provision"
elif [[ $PW_NEW_INSTALL == 1 ]]; then
  printf '{\n  "owner": "pebble-workbench",\n  "distro": "%s",\n  "installId": "%s",\n  "createdUtc": "%s"\n}\n' \
    "$PW_DISTRO_NAME" "$PW_INSTALL_ID" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$MARKER"
  chmod 0644 "$MARKER"
  echo "    created"
else
  die "no ownership marker and PW_NEW_INSTALL is not 1; refusing to provision an unrecognised distribution"
fi

# ---- 2. APT packages (official SDK prerequisites + minimal extras) ----
IFS=, read -r -a APT_PACKAGES <<<"$PW_APT_PACKAGES"
missing=()
for p in "${APT_PACKAGES[@]}"; do
  [[ $(dpkg-query -W -f='${db:Status-Abbrev}' "$p" 2>/dev/null || true) == 'ii ' ]] || missing+=("$p")
done
if ((${#missing[@]} == 0)); then
  step "APT: all ${#APT_PACKAGES[@]} packages present (skipped, nothing downloaded)"
else
  step "APT: installing ${missing[*]}"
  export DEBIAN_FRONTEND=noninteractive
  apt_opts=(-y -q -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold)
  run_apt update update
  apt_size upgrade upgrade
  run_apt upgrade upgrade
  apt_size install install --no-install-recommends "${APT_PACKAGES[@]}"
  run_apt install install --no-install-recommends "${APT_PACKAGES[@]}"
  grep -E '^(Need to get|After this operation)' "$LOG" | sed 's/^/    apt: /' || true
fi

# ---- 3. Non-root development user ----
step "User 'pebble'"
if id -u pebble >/dev/null 2>&1; then
  echo "    exists (uid $(id -u pebble))"
else
  run useradd --create-home --shell /bin/bash --user-group pebble
  echo "    created (uid $(id -u pebble)); no password, no sudo"
fi
[[ $(getent passwd pebble | cut -d: -f6) == /home/pebble ]] || die "unexpected home directory for pebble"

# ---- 4. Per-distribution WSL settings (never touches global .wslconfig) ----
step "/etc/wsl.conf"
wsl_conf='# Managed by Pebble Workbench provision.sh. Per-distribution settings only.
[boot]
systemd=false

[user]
default=pebble

[interop]
enabled=true
appendWindowsPath=false
'
if [[ -f /etc/wsl.conf && $(</etc/wsl.conf) == "${wsl_conf%$'\n'}" ]]; then
  echo "    unchanged"
else
  printf '%s' "$wsl_conf" >/etc/wsl.conf
  echo "    written (applies after 'wsl --terminate $PW_DISTRO_NAME')"
fi

# ---- 5. uv (pinned official release archive, SHA-256 verified) ----
step "uv $PW_UV_VERSION"
# "uv 0.5.1" or "uv 0.5.1 (<commit> <date>)"; an exact match, so that 0.5.10 is not taken for 0.5.1.
uv_found=$( [[ -x /usr/local/bin/uv ]] && /usr/local/bin/uv --version 2>/dev/null || true )
if [[ $uv_found == "uv $PW_UV_VERSION" || $uv_found == "uv $PW_UV_VERSION "* ]]; then
  echo "    already installed (skipped)"
else
  tmp=$(mktemp -d /tmp/pebble-workbench-uv.XXXXXX)
  TEMPS+=("$tmp")
  run curl --fail --location --silent --show-error --proto '=https' --tlsv1.2 --max-time 600 \
    -o "$tmp/uv.tar.gz" "$PW_UV_URL"
  echo "$PW_UV_SHA256  $tmp/uv.tar.gz" | sha256sum --check --status || die "uv archive SHA-256 mismatch"
  run tar -xzf "$tmp/uv.tar.gz" -C "$tmp" --no-same-owner
  install -m 0755 "$tmp/uv-x86_64-unknown-linux-gnu/uv" "$tmp/uv-x86_64-unknown-linux-gnu/uvx" /usr/local/bin/
  rm -rf "$tmp"
  echo "    installed /usr/local/bin/uv (sha256 verified)"
fi

# Commands for the development user run with a fixed, minimal environment.
as_pebble() {
  runuser -u pebble -- env -i -C /home/pebble \
    HOME=/home/pebble USER=pebble LOGNAME=pebble SHELL=/bin/bash LANG=C.UTF-8 \
    PATH=/home/pebble/.local/bin:/usr/local/bin:/usr/bin:/bin \
    UV_PYTHON_DOWNLOADS=never UV_NO_PROGRESS=1 npm_config_fund=false npm_config_audit=false \
    npm_config_update_notifier=false npm_config_progress=false \
    "$@"
}
PEBBLE=/home/pebble/.local/bin/pebble

# ---- 6. pebble-tool (official CLI, includes pypkjs) as the non-root user ----
# "latest" is the newest release on PyPI. uv checks every file it downloads against the SHA-256 that
# PyPI publishes for it; the wheel's digest is also shown here and kept in the log.
tool_installed() { as_pebble uv tool list 2>/dev/null | sed -n 's/^pebble-tool v\([0-9][0-9.]*\)$/\1/p' | head -n 1 || true; }
step "pebble-tool ($PW_PEBBLE_TOOL_VERSION)"
TOOL_VERSION=$(tool_installed)
if [[ -n $TOOL_VERSION ]] && ver_ge "$TOOL_VERSION" "$PW_PEBBLE_TOOL_MIN" \
   && [[ $PW_PEBBLE_TOOL_VERSION == latest || $TOOL_VERSION == "$PW_PEBBLE_TOOL_VERSION" ]]; then
  echo "    pebble-tool $TOOL_VERSION already installed (skipped)"
else
  want=$PW_PEBBLE_TOOL_VERSION
  if [[ $want == latest ]]; then
    # PyPI's JSON API: the newest version and its wheel's SHA-256.
    found=$(python3 -I - <<'PY'
import json, re, sys, urllib.request
req = urllib.request.Request("https://pypi.org/pypi/pebble-tool/json", headers={"User-Agent": "pebble-workbench-provision/1"})
with urllib.request.urlopen(req, timeout=60) as r:
    data = json.load(r)
ver = (data.get("info") or {}).get("version") or ""
if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", ver):
    sys.exit(f"PyPI did not name a usable latest pebble-tool version ({ver!r})")
wheels = [u for u in data.get("urls") or [] if u.get("packagetype") == "bdist_wheel"]
sha = ((wheels[0].get("digests") or {}).get("sha256") or "") if wheels else ""
if not re.fullmatch(r"[0-9a-f]{64}", sha):
    sys.exit(f"PyPI publishes no SHA-256 for the pebble-tool {ver} wheel")
print(ver, sha)
PY
) || die "the latest pebble-tool version could not be read from PyPI"
    read -r want wheel_sha <<<"$found"
    echo "    PyPI: latest pebble-tool $want (wheel sha256 $wheel_sha)"
  fi
  ver_ge "$want" "$PW_PEBBLE_TOOL_MIN" || die "pebble-tool $want is older than the minimum $PW_PEBBLE_TOOL_MIN"
  if [[ -n $TOOL_VERSION ]]; then
    run_shown as_pebble timeout 1800 uv tool install --force --python "$PW_PYTHON" "pebble-tool==$want"
  else
    run_shown as_pebble timeout 1800 uv tool install --python "$PW_PYTHON" "pebble-tool==$want"
  fi
  TOOL_VERSION=$(tool_installed)
  [[ $TOOL_VERSION == "$want" ]] || die "pebble-tool $want was not installed (found '${TOOL_VERSION:-nothing}')"
  echo "    installed pebble-tool $TOOL_VERSION"
fi
[[ -x $PEBBLE ]] || die "pebble executable missing at $PEBBLE"

# ---- 7. Pebble SDK + toolchain (official 'pebble sdk install') as the non-root user ----
# pebble-tool 5.3.0 creates this directory with check-then-create from two threads on first use
# (the command and its analytics thread) and can fail with FileExistsError; create it beforehand.
as_pebble mkdir -p -m 700 /home/pebble/.local/share/pebble-sdk/oauth_firebase
step "Pebble SDK ($PW_SDK_VERSION)"
# The registry's release metadata ("latest" or the named version) must name the version and publish the
# SHA-256 of sdk-core and of the linux-x86_64 toolchain: pebble-tool verifies both downloads against them.
meta=$(python3 -I - "$PW_SDK_REGISTRY" "$PW_SDK_VERSION" <<'PY'
import json, re, sys, urllib.request
base, ver = sys.argv[1:3]
path = "/api/sdk/latest" if ver == "latest" else f"/api/sdk/releases/{ver}"
# The registry rejects urllib's default User-Agent (HTTP 403); send a generic client name.
req = urllib.request.Request(base + path, headers={"User-Agent": "pebble-workbench-provision/1"})
with urllib.request.urlopen(req, timeout=60) as r:
    rel = json.load(r)
got = rel.get("version") or ""
core = (rel.get("sdk_core") or {})
tc = ((rel.get("toolchains") or {}).get("linux-x86_64") or {})
core_sha, tc_sha = (core.get("sha256") or "").lower(), (tc.get("sha256") or "").lower()
if not re.fullmatch(r"[0-9]+\.[0-9]+(\.[0-9]+)?", got) or (ver != "latest" and got != ver):
    sys.exit(f"the registry did not name a usable SDK version for {ver!r} (got {got!r})")
if not re.fullmatch(r"[0-9a-f]{64}", core_sha) or not re.fullmatch(r"[0-9a-f]{64}", tc_sha):
    sys.exit(f"the registry publishes no SHA-256 for SDK {got} (sdk-core or linux-x86_64 toolchain); refusing an unverified install")
print(got, core_sha, tc_sha, int(core.get("size") or 0), int(tc.get("size") or 0))
PY
) || die "the SDK release metadata could not be read from $PW_SDK_REGISTRY"
read -r SDK_VERSION SDK_CORE_SHA256 SDK_TOOLCHAIN_SHA256 SDK_CORE_BYTES SDK_TOOLCHAIN_BYTES <<<"$meta"
ver_ge "$SDK_VERSION" "$PW_SDK_MIN" || die "SDK $SDK_VERSION is older than the minimum $PW_SDK_MIN"
echo "    registry: SDK $SDK_VERSION, sdk-core sha256 $SDK_CORE_SHA256, linux-x86_64 toolchain sha256 $SDK_TOOLCHAIN_SHA256"
echo "@@size sdk $SDK_CORE_BYTES $SDK_TOOLCHAIN_BYTES"
SDK_DIR=/home/pebble/.local/share/pebble-sdk/SDKs/$SDK_VERSION
sdk_complete() {
  [[ -f $SDK_DIR/sdk-core/manifest.json && -x $SDK_DIR/.venv/bin/python && -d $SDK_DIR/toolchain ]] || return 1
  [[ ! -f $SDK_DIR/sdk-core/package.json || -d $SDK_DIR/node_modules ]]
}
if sdk_complete; then
  echo "    SDK $SDK_VERSION already installed (skipped)"
else
  if [[ -e $SDK_DIR ]]; then
    echo "    removing incomplete previous install"
    run as_pebble "$PEBBLE" sdk uninstall "$SDK_VERSION"
  fi
  sdk_out=$(mktemp /tmp/pebble-workbench-sdk.XXXXXX)
  TEMPS+=("$sdk_out")
  # Unbuffered, so that pebble-tool's download bar arrives while it moves.
  CAPTURE=$sdk_out run_shown as_pebble PYTHONUNBUFFERED=1 timeout 3600 "$PEBBLE" sdk install "$SDK_VERSION"
  # Only the registry path verifies the SHA-256 of each download; pebble-tool's fallback server does not.
  if ! grep -q "^Installing SDK $SDK_VERSION (channel" "$sdk_out" || grep -qi 'falling back' "$sdk_out"; then
    rm -f "$sdk_out"
    die "pebble-tool did not install SDK $SDK_VERSION from the registry with verified downloads (see $LOG)"
  fi
  rm -f "$sdk_out"
  sdk_complete || die "SDK $SDK_VERSION installation is incomplete"
  echo "    installed SDK $SDK_VERSION (sha256 of both downloads verified by pebble-tool)"
fi
run as_pebble "$PEBBLE" sdk activate "$SDK_VERSION"

# ---- 8. Remove only safe download caches (package metadata is kept for repair) ----
step "Cleaning download caches (apt archives, uv cache, npm cache)"
run apt-get clean
run as_pebble uv cache clean
if [[ -d /home/pebble/.npm/_cacache ]]; then
  run as_pebble npm cache clean --force
fi

# ---- 9. Record what was provisioned ----
first_line() { "$@" 2>&1 | head -n 1 || true; }
python3 -I - "$STATE_DIR/provisioned.json" "$PW_PROVISION_REVISION" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  "$(first_line /usr/local/bin/uv --version)" "$(first_line "$PW_PYTHON" --version)" \
  "$(first_line node --version)" "$(first_line npm --version)" \
  "$(first_line as_pebble "$PEBBLE" --version)" "$SDK_VERSION" "$(first_line clangd --version)" \
  "$PW_PEBBLE_TOOL_VERSION" "$PW_SDK_VERSION" "$SDK_CORE_SHA256" "$SDK_TOOLCHAIN_SHA256" <<'PY'
import json, sys
path, rev, ts, uv, py, node, npm, tool, sdk, clangd, want_tool, want_sdk, core, toolchain = sys.argv[1:]
with open(path, "w") as f:
    json.dump({"provisionRevision": int(rev), "completedUtc": ts,
               "requested": {"pebbleTool": want_tool, "sdk": want_sdk},
               "versions": {"uv": uv, "python": py, "node": node, "npm": npm,
                            "pebbleTool": tool, "sdk": sdk, "clangd": clangd},
               "sdkArtifacts": {"sdkCoreSha256": core, "toolchainLinuxX86_64Sha256": toolchain}}, f, indent=2)
    f.write("\n")
PY
step "Installed: pebble-tool $TOOL_VERSION, Pebble SDK $SDK_VERSION"
step "Provisioning complete (log: $LOG)"
