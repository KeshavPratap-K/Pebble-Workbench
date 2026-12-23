<#
.SYNOPSIS
  Used by the Pebble Workbench uninstaller: says whether the managed runtime (Pebble-Dev) was created by
  Pebble Workbench, and removes it when the user said Yes.

.DESCRIPTION
  -Action Check (default) only reads: the per-user WSL registry and the host record that Runtime Setup
  (fresh setup or archive import) or create-runtime.ps1 wrote. It never starts WSL. Exit 0: it can be
  offered for removal. Exit 3: it is not offered; the reason is printed.

  -Action Remove checks the same again, then reads the ownership marker inside the distribution (which
  starts it), and only when the name, the host record, the registered install path and the marker agree
  runs "wsl --terminate <name>" and "wsl --unregister <name>" for that one distribution. Then it removes
  the host record and the install folder when nothing but setup's own sentinel is left in it.
  Exit 0: removed. Exit 1: not removed. Exit 2: removed, but a host record or the folder stayed.
  The reason is printed.

  Never offered or removed: a distribution without a Pebble Workbench host record (such as an existing
  distribution the user selected in Runtime Setup, which is read only), one whose record, path or marker
  do not match, and the default distribution. It never touches another distribution, never runs
  "wsl --shutdown" and never elevates.

  The name and the runtime root follow the IDE: PEBBLE_WORKBENCH_DISTRO (default Pebble-Dev) and
  PEBBLE_WORKBENCH_RUNTIME_ROOT (default %USERPROFILE%\.pebble-workbench\runtime), which exist only to
  test with a separately named, project-owned test distribution. PEBBLE_WORKBENCH_TEST_LXSS, for the unit
  tests only, reads the registrations from a key under HKCU:\Software\PebbleWorkbenchTest instead of WSL's.
#>
[CmdletBinding()]
param([ValidateSet('Check', 'Remove')][string]$Action = 'Check')

. (Join-Path $PSScriptRoot 'common.ps1')

$SentinelName = 'pebble-workbench-transaction.json'
$MarkerPath = '/etc/pebble-workbench/owner.json'
$IdPattern = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'

# A property of a parsed JSON object, or null (strict mode throws for a missing one).
function Get-Field($Object, [string]$Field) {
    if ($null -ne $Object -and $Object.PSObject.Properties[$Field]) { return $Object.$Field }
    $null
}

function Get-RuntimeName {
    $name = if ($env:PEBBLE_WORKBENCH_DISTRO) { $env:PEBBLE_WORKBENCH_DISTRO } else { 'Pebble-Dev' }
    Assert-DistroName $name
    $name
}

function Get-RuntimeRootPath {
    $root = $env:PEBBLE_WORKBENCH_RUNTIME_ROOT
    if (-not $root) {
        if (-not $env:USERPROFILE) { throw 'USERPROFILE is not set.' }
        $root = Join-Path $env:USERPROFILE '.pebble-workbench\runtime'
    }
    if (-not [IO.Path]::IsPathRooted($root)) { throw "The runtime root is not a full path: $root" }
    Get-NormalizedPath $root
}

# WSL's per-user registrations (common.ps1's Get-WslDistro reads the same key).
function Get-LxssKey {
    $test = $env:PEBBLE_WORKBENCH_TEST_LXSS
    if ($test) {
        if ($test -notmatch '^HKCU:\\Software\\PebbleWorkbenchTest\\[A-Za-z0-9-]+$') { throw 'PEBBLE_WORKBENCH_TEST_LXSS must be a key under HKCU:\Software\PebbleWorkbenchTest.' }
        return $test
    }
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss'
}

function Get-Registration([string]$Name) {
    $lxss = Get-LxssKey
    if (-not (Test-Path -LiteralPath $lxss)) { return $null }
    foreach ($key in Get-ChildItem -LiteralPath $lxss) {
        $p = Get-ItemProperty -LiteralPath $key.PSPath
        if ($p.PSObject.Properties['DistributionName'] -and $p.DistributionName -ieq $Name) {
            $version = 0
            if ($p.PSObject.Properties['Version']) { $version = [int]$p.Version }
            $base = if ($p.PSObject.Properties['BasePath']) { "$($p.BasePath)" } else { '' }
            return [pscustomobject]@{ Id = $key.PSChildName; Name = "$($p.DistributionName)"; BasePath = $base; Version = $version }
        }
    }
    $null
}

function Get-DefaultDistroId {
    $lxss = Get-LxssKey
    if (-not (Test-Path -LiteralPath $lxss)) { return '' }
    $p = Get-ItemProperty -LiteralPath $lxss
    if ($p.PSObject.Properties['DefaultDistribution']) { return "$($p.DefaultDistribution)" }
    ''
}

# Host records, in the order the IDE reads them: the runtime root, then the legacy %LOCALAPPDATA% folder.
# Read only: nothing is migrated here.
function Get-HostRecord([string]$Root, [string]$Name) {
    $files = @(Join-Path $Root "state\$Name.json")
    if ($env:LOCALAPPDATA -and -not $env:PEBBLE_WORKBENCH_RUNTIME_ROOT) { $files += Join-Path $env:LOCALAPPDATA "PebbleWorkbench\state\$Name.json" }
    foreach ($f in $files) {
        if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { continue }
        $record = $null
        try { $record = Get-Content -Raw -Encoding UTF8 -LiteralPath $f | ConvertFrom-Json } catch { $record = $null }
        [pscustomobject]@{ Path = $f; Record = $record }
    }
}

# Every host-side condition; returns the evidence or throws with the reason it is not offered.
function Get-OwnedRuntime {
    $name = Get-RuntimeName
    $root = Get-RuntimeRootPath
    if (-not $env:PEBBLE_WORKBENCH_TEST_LXSS -and -not (Test-Path -LiteralPath (Join-Path $env:SystemRoot 'System32\wsl.exe'))) { throw 'WSL is not installed.' }
    $distro = Get-Registration $name
    if (-not $distro) { throw "$name is not registered with WSL." }
    if ($distro.Name -cne $name) { throw "The registered distribution is named '$($distro.Name)', not '$name'." }
    if ($distro.Version -ne 2) { throw "$name is not a WSL 2 distribution." }
    if ($distro.Id -ieq (Get-DefaultDistroId)) { throw "$name is the default WSL distribution; the uninstaller never removes it." }
    $records = @(Get-HostRecord $root $name)
    if ($records.Count -eq 0) { throw "$name has no Pebble Workbench host record: Runtime Setup did not create it (an existing distribution is never removed)." }
    $first = $records[0].Record
    foreach ($r in $records) {
        $rec = $r.Record
        if (-not $rec) { throw "The host record $($r.Path) cannot be read." }
        if ((Get-Field $rec 'owner') -ne 'pebble-workbench' -or (Get-Field $rec 'distro') -cne $name) { throw "The host record $($r.Path) is not Pebble Workbench's record of $name." }
        if ("$(Get-Field $rec 'installId')" -notmatch $IdPattern) { throw "The host record $($r.Path) has no valid installation id." }
        if ("$(Get-Field $rec 'installId')" -ine "$(Get-Field $first 'installId')") { throw "The host records of $name disagree; nothing is removed." }
        $recorded = Get-Field $rec 'installPath'
        if (-not $recorded -or -not $distro.BasePath -or (Get-NormalizedPath $distro.BasePath) -ine (Get-NormalizedPath $recorded)) {
            throw "$name is registered at '$($distro.BasePath)', not at the folder that setup recorded ('$recorded')."
        }
    }
    [pscustomobject]@{ Name = $name; Distro = $distro; InstallId = "$(Get-Field $first 'installId')"; InstallPath = (Get-NormalizedPath (Get-Field $first 'installPath')); Records = $records }
}

if ($Action -eq 'Check') {
    try {
        $owned = Get-OwnedRuntime
        Write-Output "offer: $($owned.Name) at $($owned.InstallPath)"
        exit 0
    } catch {
        Write-Output "not offered: $($_.Exception.Message)"
        exit 3
    }
}

# ---- Remove ----
try {
    $owned = Get-OwnedRuntime
    $name = $owned.Name
    $r = Invoke-Wsl -Capture -Arguments @('--distribution', $name, '--user', 'root', '--exec', '/bin/cat', $MarkerPath)
    if ($r.ExitCode -ne 0) { throw "$name has no readable ownership marker ($MarkerPath); it was not removed." }
    $marker = $null
    try { $marker = ($r.Output -join "`n") | ConvertFrom-Json } catch { $marker = $null }
    if (-not $marker -or (Get-Field $marker 'owner') -ne 'pebble-workbench' -or "$(Get-Field $marker 'installId')" -ine $owned.InstallId) {
        throw "The ownership marker in $name does not match the host record; it was not removed."
    }
    # Right before the command: still the same registration.
    $again = Get-Registration $name
    if (-not $again -or $again.Id -ne $owned.Distro.Id -or (Get-NormalizedPath $again.BasePath) -ine $owned.InstallPath) {
        throw "The registration of $name changed while it was checked; it was not removed."
    }
    # Test registrations were checked, not WSL's own (nor its default): never act on a real distribution then.
    if ($env:PEBBLE_WORKBENCH_TEST_LXSS) { throw "$name was checked against test registrations; it was not removed." }
    $null = Invoke-Wsl -Capture -Arguments @('--terminate', $name)
    $u = Invoke-Wsl -Capture -Arguments @('--unregister', $name)
    if (Get-Registration $name) { throw "wsl --unregister $name did not remove it (exit $($u.ExitCode)): $(Get-FirstLine $u)" }
} catch {
    Write-Output "not removed: $($_.Exception.Message)"
    exit 1
}

# The distribution is gone. Its host records and the emptied install folder go too; anything else stays.
$left = @()
foreach ($rec in $owned.Records) {
    try { Remove-Item -LiteralPath $rec.Path -Force } catch { $left += "host record $($rec.Path)" }
}
if (Test-Path -LiteralPath $owned.InstallPath -PathType Container) {
    $rest = @(Get-ChildItem -LiteralPath $owned.InstallPath -Force | Where-Object { $_.Name -ne $SentinelName })
    if ($rest.Count -eq 0) {
        try { Remove-Item -LiteralPath $owned.InstallPath -Recurse -Force } catch { $left += "folder $($owned.InstallPath)" }
    } else {
        $left += "folder $($owned.InstallPath) (it holds other files)"
    }
}
if ($left.Count -gt 0) {
    Write-Output "removed $name; not removed: $($left -join '; ')"
    exit 2
}
Write-Output "removed $name"
exit 0
