<#
.SYNOPSIS
  Creates (or safely re-provisions) the managed Pebble-Dev WSL2 runtime.

.DESCRIPTION
  1. Checks the host (x64 Windows, Store WSL, free disk space).
  2. If the distribution does not exist: downloads the pinned Ubuntu Base 24.04 AMD64 rootfs into the
     host download cache, verifies its SHA-256 and imports it with 'wsl --import ... --version 2' into a
     new, empty, project-owned directory.
     If it exists: continues only when the host record, the registered install path and the in-distro
     ownership marker all match. Anything else is reported and left untouched.
  3. Runs provision.sh as root inside that distribution only, with the pins from runtime-manifest.json.
  4. Restarts only this distribution (wsl --terminate <name>) so /etc/wsl.conf applies, then checks
     that the default user is 'pebble'.
  Never changes other distributions, the default distribution, global .wslconfig or Windows features.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File runtime\scripts\create-runtime.ps1
#>
[CmdletBinding()]
param(
    [string]$Root,   # default: %USERPROFILE%\.pebble-workbench\runtime (Resolve-Root in common.ps1)
    [string]$DistroName = 'Pebble-Dev',
    [long]$MinFreeBytes = 10GB,
    # Import a prebuilt runtime archive (from export-runtime.ps1) instead of Ubuntu Base; its
    # SHA-256 is required. Provisioning then only checks the pins and writes a new ownership marker.
    [string]$RuntimeArchive,
    [string]$RuntimeArchiveSha256
)
. (Join-Path $PSScriptRoot 'common.ps1')

Assert-DistroName $DistroName
$manifest = Read-RuntimeManifest
$Root = Resolve-Root $Root
$installPath = Join-Path $Root "wsl\$DistroName"
$statePath = Get-StatePath $Root $DistroName
$downloadDir = Join-Path $Root 'downloads'

# ---- 1. Host preflight (report only; never installs or enables Windows features) ----
Write-Step 'Host preflight'
$cpuArch = (Get-CimInstance Win32_Processor | Select-Object -First 1).Architecture
if ($cpuArch -ne 9) { throw "An x64 (AMD64) Windows host is required; processor architecture code is $cpuArch." }
if (-not (Get-Command wsl.exe -ErrorAction SilentlyContinue)) {
    throw "wsl.exe was not found. Install WSL from an elevated prompt ('wsl --install --no-distribution'), reboot if asked, then rerun."
}
$ver = Invoke-Wsl -Capture -Arguments @('--version')
if ($ver.ExitCode -ne 0) {
    throw "'wsl --version' failed (exit $($ver.ExitCode)). The Store version of WSL is required: run 'wsl --update', then rerun."
}
Write-Host ('    ' + (($ver.Output | Select-Object -First 2) -join '; '))
$drive = New-Object IO.DriveInfo ([IO.Path]::GetPathRoot($Root))
if ($drive.AvailableFreeSpace -lt $MinFreeBytes) {
    throw ("Only {0:N1} GB free on {1}; at least {2:N1} GB is required." -f ($drive.AvailableFreeSpace / 1GB), $drive.Name, ($MinFreeBytes / 1GB))
}

# ---- 2. Existing distribution: verify ownership; otherwise import a verified base ----
$existing = Get-WslDistro $DistroName
# Windows runs a hypervisor when WSL 2 can work. Without one, say so before the download (as Runtime Setup does).
if (-not $existing -and (Get-CimInstance Win32_ComputerSystem).HypervisorPresent -eq $false) {
    throw 'WSL 2 cannot run on this PC yet: no hypervisor is running. Turn virtualization on in the BIOS/UEFI settings and the Windows feature Virtual Machine Platform, restart Windows, then rerun.'
}
if ($existing) {
    Write-Step "'$DistroName' exists; verifying ownership"
    $state = Assert-OwnedDistro -Name $DistroName -Root $Root -AllowMissingMarker
    if (@('sanitizing', 'sanitized') -contains $state.status) {
        throw "'$DistroName' was sanitized for export (status '$($state.status)') and has no ownership marker; it is not provisioned again. Create a new distribution instead."
    }
    $newInstall = ($state.status -eq 'imported')
} else {
    if ((Test-Path -LiteralPath $installPath) -and (Get-ChildItem -LiteralPath $installPath -Force | Select-Object -First 1)) {
        throw "Install location '$installPath' already exists and is not empty. Refusing to overwrite it."
    }
    if ($RuntimeArchive) {
        if ($RuntimeArchiveSha256 -notmatch '^[0-9A-Fa-f]{64}$') { throw '-RuntimeArchiveSha256 (64 hex characters) is required with -RuntimeArchive.' }
        $tar = Get-NormalizedPath $RuntimeArchive
        if (-not (Test-Path -LiteralPath $tar -PathType Leaf)) { throw "Runtime archive not found: $tar" }
        Write-Step "Verifying runtime archive $tar"
        $hash = (Get-FileHash -LiteralPath $tar -Algorithm SHA256).Hash
        if ($hash -ine $RuntimeArchiveSha256) { throw "SHA-256 mismatch for $tar (got $hash, expected $RuntimeArchiveSha256)." }
        $sourceUrl = $tar
        $sourceSha256 = $hash.ToLowerInvariant()
    } else {
        $sourceUrl = $manifest.base.url
        $sourceSha256 = $manifest.base.sha256
        $baseName = [IO.Path]::GetFileName(([uri]$manifest.base.url).AbsolutePath)
        $tar = Join-Path $downloadDir $baseName
        if (-not (Test-Path -LiteralPath $downloadDir)) { New-Item -ItemType Directory -Path $downloadDir | Out-Null }
        if ((Test-Path -LiteralPath $tar) -and ((Get-FileHash -LiteralPath $tar -Algorithm SHA256).Hash -ieq $manifest.base.sha256)) {
            Write-Step "Using cached verified base $tar"
        } else {
            Write-Step "Downloading $($manifest.base.url)"
            $partial = "$tar.partial"
            [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
            $ProgressPreference = 'SilentlyContinue'
            Invoke-WebRequest -Uri $manifest.base.url -OutFile $partial -UseBasicParsing -TimeoutSec 1800
            $hash = (Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash
            if ($hash -ine $manifest.base.sha256) {
                Remove-Item -LiteralPath $partial
                throw "SHA-256 mismatch for $baseName (got $hash, expected $($manifest.base.sha256)). Download discarded."
            }
            Move-Item -LiteralPath $partial -Destination $tar -Force
        }
    }
    Write-Host ("    {0} ({1} bytes, sha256 {2})" -f (Split-Path -Leaf $tar), (Get-Item -LiteralPath $tar).Length, $sourceSha256)

    $state = [pscustomobject]@{
        owner             = 'pebble-workbench'
        distro            = $DistroName
        installId         = [guid]::NewGuid().ToString()
        installPath       = $installPath
        baseUrl           = $sourceUrl
        baseSha256        = $sourceSha256
        createdUtc        = Get-UtcStamp
        status            = 'importing'
        provisionRevision = $null
        lastProvisionUtc  = $null
        lastError         = $null
    }
    Save-State $state $statePath
    Write-Step "Importing '$DistroName' (WSL2) into $installPath"
    # wsl --import does not create missing parent directories; the location was verified empty above.
    New-Item -ItemType Directory -Path $installPath -Force | Out-Null
    $r = Invoke-Wsl -Arguments @('--import', $DistroName, $installPath, $tar, '--version', '2')
    if ($r.ExitCode -ne 0) {
        $state.lastError = "wsl --import failed (exit $($r.ExitCode))"
        Save-State $state $statePath
        # The folder was empty or missing before this run, so what is in it now came from this import;
        # remove it unless WSL registered the distribution after all.
        if (-not (Get-WslDistro $DistroName)) {
            Remove-Item -LiteralPath $installPath -Recurse -Force -ErrorAction SilentlyContinue
        }
        throw "wsl --import failed (exit $($r.ExitCode)). If WSL2 is unavailable, enable virtualization and the Virtual Machine Platform (admin), then rerun."
    }
    $state.status = 'imported'
    Save-State $state $statePath
    $newInstall = $true
}

# ---- 3. Provision as root inside this distribution only ----
Write-Step "Provisioning '$DistroName' (provision.sh as root; detailed log stays inside the distro)"
$flag = '0'
if ($newInstall) { $flag = '1' }
$envArgs = @(
    'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'HOME=/root', 'LANG=C.UTF-8',
    "PW_DISTRO_NAME=$DistroName",
    "PW_INSTALL_ID=$($state.installId)",
    "PW_NEW_INSTALL=$flag",
    "PW_PROVISION_REVISION=$($manifest.provisionRevision)",
    "PW_APT_PACKAGES=$($manifest.apt.packages -join ',')",
    "PW_UV_VERSION=$($manifest.uv.version)",
    "PW_UV_URL=$($manifest.uv.url)",
    "PW_UV_SHA256=$($manifest.uv.sha256)",
    "PW_PYTHON=$($manifest.python.executable)",
    "PW_PEBBLE_TOOL_VERSION=$($manifest.pebbleTool.version)",
    "PW_PEBBLE_TOOL_MIN=$($manifest.pebbleTool.minimumVersion)",
    "PW_SDK_VERSION=$($manifest.sdk.version)",
    "PW_SDK_MIN=$($manifest.sdk.minimumVersion)",
    "PW_SDK_REGISTRY=$($manifest.sdk.registry)"
)
$started = Get-Date
$wslArgs = @('--distribution', $DistroName, '--user', 'root', '--cd', $PSScriptRoot, '--exec', '/usr/bin/env', '-i') + $envArgs + @('/bin/bash', './provision.sh')
$r = Invoke-Wsl -Arguments $wslArgs
if ($r.ExitCode -ne 0) {
    $state.lastError = "provision.sh failed (exit $($r.ExitCode)) at $(Get-UtcStamp)"
    Save-State $state $statePath
    throw "Provisioning failed (exit $($r.ExitCode)). See the messages above; the full log is under /var/log/pebble-workbench/ in '$DistroName'."
}
Write-Host ("    provision.sh finished in {0:N0} s" -f ((Get-Date) - $started).TotalSeconds)

# ---- 4. Restart only this distribution so /etc/wsl.conf applies; verify the default user ----
Write-Step "Restarting '$DistroName' only (wsl --terminate $DistroName)"
$null = Invoke-Wsl -Capture -Arguments @('--terminate', $DistroName)
$who = Invoke-Wsl -Capture -Arguments @('--distribution', $DistroName, '--exec', '/usr/bin/id', '-un')
$user = ''
if ($who.Output.Count -gt 0) { $user = $who.Output[-1].Trim() }
if ($who.ExitCode -ne 0 -or $user -ne 'pebble') { throw "Default user check failed: expected 'pebble', got '$user' (exit $($who.ExitCode))." }

$state.status = 'provisioned'
$state.provisionRevision = $manifest.provisionRevision
$state.lastProvisionUtc = Get-UtcStamp
$state.lastError = $null
Save-State $state $statePath
Write-Step "Done. '$DistroName' is provisioned; default user 'pebble'. Host record: $statePath"
