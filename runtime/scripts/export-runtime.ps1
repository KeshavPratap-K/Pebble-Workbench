<#
.SYNOPSIS
  Sanitizes a project-owned build distribution and exports it as runtime archives (local use).

.DESCRIPTION
  1. Verifies ownership (host record, install path, marker) and refuses the working runtime 'Pebble-Dev':
     sanitizing removes the ownership marker, provisioning logs and emulator state.
  2. Stops this distribution's pebble-tool emulator and runs sanitize.sh as root inside it.
  3. Terminates only this distribution and runs 'wsl --export ... --format <f>' for each format.
  4. Writes <OutDir>\<name>.export.json with size, export time and SHA-256 per archive.
  Never overwrites an existing archive. Do not redistribute the archives before the license review.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File runtime\scripts\export-runtime.ps1 -DistroName Pebble-Dev-Build
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$DistroName,
    [string]$Root,   # default: %USERPROFILE%\.pebble-workbench\runtime (Resolve-Root in common.ps1)
    [string]$OutDir,
    [ValidateSet('tar', 'tar.gz', 'tar.xz')][string[]]$Formats = @('tar', 'tar.gz', 'tar.xz')
)
. (Join-Path $PSScriptRoot 'common.ps1')

Assert-DistroName $DistroName
if ($DistroName -ieq 'Pebble-Dev') {
    throw "Refusing to sanitize the working runtime 'Pebble-Dev'. Build a dedicated distribution with create-runtime.ps1 -DistroName <name> and export that."
}
$Formats = @($Formats | Select-Object -Unique)
$manifest = Read-RuntimeManifest
$Root = Resolve-Root $Root
if (-not $OutDir) { $OutDir = Join-Path $Root 'exports' }
$OutDir = Get-NormalizedPath $OutDir
$statePath = Get-StatePath $Root $DistroName
$state = Assert-OwnedDistro -Name $DistroName -Root $Root -AllowMissingMarker
if (@('provisioned', 'sanitizing', 'sanitized') -notcontains $state.status) {
    throw "'$DistroName' has status '$($state.status)'; only a fully provisioned distribution can be exported."
}

$base = 'pebble-dev-runtime-{0}-rev{1}' -f $manifest.runtimeVersion, $manifest.provisionRevision
if (-not (Test-Path -LiteralPath $OutDir)) { New-Item -ItemType Directory -Path $OutDir | Out-Null }
foreach ($f in $Formats) {
    $p = Join-Path $OutDir "$base.$f"
    if (Test-Path -LiteralPath $p) { throw "$p already exists. Refusing to overwrite it." }
}

Write-Step "Stopping the pebble-tool emulator in '$DistroName' (pebble kill)"
$null = Invoke-Wsl -Capture -Arguments @('--distribution', $DistroName, '--user', 'pebble', '--exec', '/home/pebble/.local/bin/pebble', 'kill')

Write-Step "Sanitizing '$DistroName' (sanitize.sh as root)"
$state.status = 'sanitizing'   # the marker is removed last; this lets an interrupted run resume
Save-State $state $statePath
$r = Invoke-Wsl -Arguments @('--distribution', $DistroName, '--user', 'root', '--cd', $PSScriptRoot, '--exec', '/usr/bin/env', '-i',
    'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'LANG=C.UTF-8', "PW_INSTALL_ID=$($state.installId)", '/bin/bash', './sanitize.sh')
if ($r.ExitCode -ne 0) { throw "sanitize.sh failed (exit $($r.ExitCode)); nothing was exported." }
$state.status = 'sanitized'
Save-State $state $statePath

Write-Step "Terminating '$DistroName' only (wsl --terminate $DistroName)"
$null = Invoke-Wsl -Capture -Arguments @('--terminate', $DistroName)

$files = @()
foreach ($f in $Formats) {
    $path = Join-Path $OutDir "$base.$f"
    Write-Step "Exporting $f to $path"
    $sw = [Diagnostics.Stopwatch]::StartNew()
    # Written under a temporary name, so that a failed export leaves no archive that blocks the next run.
    $partial = "$path.partial"
    if (Test-Path -LiteralPath $partial) { Remove-Item -LiteralPath $partial -Force }
    $r = Invoke-Wsl -Capture -Arguments @('--export', $DistroName, $partial, '--format', $f)
    $sw.Stop()
    if ($r.ExitCode -ne 0) {
        Remove-Item -LiteralPath $partial -Force -ErrorAction SilentlyContinue
        throw "wsl --export failed for $f (exit $($r.ExitCode)): $($r.Output -join ' ')"
    }
    Move-Item -LiteralPath $partial -Destination $path
    $hash = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
    $length = (Get-Item -LiteralPath $path).Length
    Write-Host ('    {0} bytes in {1:N0} s, sha256 {2}' -f $length, $sw.Elapsed.TotalSeconds, $hash)
    $files += [pscustomobject]@{ file = (Split-Path -Leaf $path); format = $f; bytes = $length; sha256 = $hash; exportSeconds = [math]::Round($sw.Elapsed.TotalSeconds, 1) }
}

$ver = Invoke-Wsl -Capture -Arguments @('--version')
$record = [pscustomobject]@{
    runtimeVersion    = $manifest.runtimeVersion
    provisionRevision = $manifest.provisionRevision
    sourceDistro      = $DistroName
    sourceInstallId   = $state.installId
    exportedUtc       = Get-UtcStamp
    wsl               = (($ver.Output | Select-Object -First 1) -replace '^\s+|\s+$', '')
    files             = $files
}
$recordPath = Join-Path $OutDir "$base.export.json"
$record | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $recordPath -Encoding UTF8
Write-Step "Done. Record: $recordPath (local only; not for redistribution before the license review)"
