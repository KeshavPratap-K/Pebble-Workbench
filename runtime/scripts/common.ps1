# Shared helpers for the Pebble Workbench runtime scripts (Windows PowerShell 5.1+).
# Dot-source only. ASCII only (Windows PowerShell 5.1 reads BOM-less scripts as ANSI).
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$env:WSL_UTF8 = '1'   # wsl.exe's own messages as UTF-8 instead of UTF-16
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { Write-Verbose "The console encoding was not changed: $_" }

$script:RuntimeDir = Split-Path -Parent $PSScriptRoot
$script:ManifestPath = Join-Path $script:RuntimeDir 'runtime-manifest.json'

function Write-Step([string]$Message) { Write-Host "==> $Message" }

# ':' in .NET format strings is the culture's time separator; use the invariant culture.
function Get-UtcStamp { (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ', [Globalization.CultureInfo]::InvariantCulture) }

function Read-RuntimeManifest {
    Get-Content -Raw -Encoding UTF8 -LiteralPath $script:ManifestPath | ConvertFrom-Json
}

function Assert-DistroName([string]$Name) {
    if ($Name -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$') { throw "Invalid distribution name '$Name'." }
}

function Get-NormalizedPath([string]$Path) {
    if ($Path.StartsWith('\\?\')) { $Path = $Path.Substring(4) }
    [IO.Path]::GetFullPath($Path).TrimEnd('\')
}

# Runs wsl.exe with an argument array (no shell). -Capture returns the output lines;
# otherwise output streams to the host. Always returns an object with ExitCode/Output.
function Invoke-Wsl {
    param([Parameter(Mandatory = $true)][string[]]$Arguments, [switch]$Capture)
    foreach ($a in $Arguments) {
        # Windows PowerShell 5.1 does not escape embedded double quotes for native commands.
        if ($a.Contains('"')) { throw "Refusing to pass an argument containing a double quote: $a" }
        # It also drops empty arguments, and quotes one with a space as "...", where a final backslash
        # would escape the closing quote and join the next arguments to it.
        if ($a -eq '') { throw 'Refusing to pass an empty argument.' }
        if ($a -match '\s' -and $a.EndsWith('\')) { throw "Refusing to pass an argument with a space that ends with a backslash: $a" }
    }
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        if ($Capture) {
            $out = @(& wsl.exe @Arguments 2>&1 | ForEach-Object { "$_" })
        } else {
            & wsl.exe @Arguments | Out-Host
            $out = @()
        }
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prev
    }
    [pscustomobject]@{ ExitCode = $code; Output = $out }
}

function Get-FirstLine($Result) {
    if ($Result.Output.Count -gt 0) { return $Result.Output[0].Trim() }
    ''
}

# Read-only lookup of a registered distribution (per-user WSL registry).
function Get-WslDistro([string]$Name) {
    $lxss = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss'
    if (-not (Test-Path -LiteralPath $lxss)) { return $null }
    foreach ($key in Get-ChildItem -LiteralPath $lxss) {
        $p = Get-ItemProperty -LiteralPath $key.PSPath
        if ($p.PSObject.Properties['DistributionName'] -and $p.DistributionName -ieq $Name) {
            $version = 0
            if ($p.PSObject.Properties['Version']) { $version = [int]$p.Version }
            return [pscustomobject]@{ Id = $key.PSChildName; Name = $p.DistributionName; BasePath = $p.BasePath; Version = $version }
        }
    }
    $null
}

# Host-side root: state\ (host records), downloads\, exports\ and wsl\ (new installs).
# Not under AppData: a process descended from a packaged (MSIX) app, such as an IDE or agent
# shell, has its %LOCALAPPDATA% writes redirected to %LOCALAPPDATA%\Packages\<pkg>\LocalCache\...,
# which ordinary processes and WSL do not see. The user profile root is not redirected.
function Resolve-Root([string]$Root) {
    if (-not $Root) {
        if (-not $env:USERPROFILE) { throw 'USERPROFILE is not set; pass -Root explicitly.' }
        $Root = Join-Path $env:USERPROFILE '.pebble-workbench\runtime'
    }
    $Root = Get-NormalizedPath $Root
    foreach ($appData in @($env:LOCALAPPDATA, $env:APPDATA)) {
        if (-not $appData) { continue }
        $a = Get-NormalizedPath $appData
        if (($Root -ieq $a -or $Root.StartsWith("$a\", [StringComparison]::OrdinalIgnoreCase)) -and (Test-AppDataRedirected $a)) {
            throw ("-Root '$Root' is under AppData, and this process descends from a packaged (MSIX) app, so files " +
                "written there are redirected to that package's private copy and other processes would not see them. " +
                "Use the default root, a folder outside AppData, or run from an ordinary PowerShell window.")
        }
    }
    $Root
}

# Functional check: child processes of a packaged app can be redirected without having a package
# identity themselves (GetCurrentPackageFullName reports none), so write a probe file and look for it
# in the per-package LocalCache. The probe is removed.
function Test-AppDataRedirected([string]$AppDataDir) {
    $name = 'pebble-workbench-probe-' + [guid]::NewGuid().ToString('N') + '.tmp'
    $probe = Join-Path $AppDataDir $name
    Set-Content -LiteralPath $probe -Value 'probe'
    try {
        $pkgs = Join-Path $env:LOCALAPPDATA 'Packages'
        if (-not (Test-Path -LiteralPath $pkgs)) { return $false }
        foreach ($d in Get-ChildItem -LiteralPath $pkgs -Directory -ErrorAction SilentlyContinue) {
            foreach ($sub in 'Local', 'Roaming') {
                if (Test-Path -LiteralPath (Join-Path $d.FullName "LocalCache\$sub\$name")) { return $true }
            }
        }
        $false
    } finally {
        Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue
    }
}

function Get-StatePath([string]$Root, [string]$Name) { Join-Path $Root "state\$Name.json" }

# Earlier versions kept host records in %LOCALAPPDATA%\PebbleWorkbench\state; from a packaged app's process
# tree they landed in %LOCALAPPDATA%\Packages\<pkg>\LocalCache\Local\PebbleWorkbench\state. Copies
# the legacy record to $Path when every copy found has the same installId and it matches the
# registered distribution. The legacy copy is kept; the distribution is not touched.
function Import-LegacyState([string]$Name, [string]$Path, $Distro) {
    $rel = "PebbleWorkbench\state\$Name.json"
    $candidates = @()
    if ($env:LOCALAPPDATA) {
        $candidates += Join-Path $env:LOCALAPPDATA $rel
        $pkgs = Join-Path $env:LOCALAPPDATA 'Packages'
        if (Test-Path -LiteralPath $pkgs) {
            $candidates += @(Get-ChildItem -LiteralPath $pkgs -Directory -ErrorAction SilentlyContinue |
                ForEach-Object { Join-Path $_.FullName "LocalCache\Local\$rel" })
        }
    }
    $found = @($candidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf })
    if ($found.Count -eq 0) { return $false }
    $records = @(foreach ($f in $found) { [pscustomobject]@{ Path = $f; State = (Get-Content -Raw -Encoding UTF8 -LiteralPath $f | ConvertFrom-Json) } })
    $ids = @($records | ForEach-Object { "$($_.State.installId)" } | Sort-Object -Unique)
    if ($ids.Count -ne 1) {
        throw "Legacy host records for '$Name' disagree ($($found -join '; ')). Refusing to choose; copy the right one to $Path yourself."
    }
    $src = $records[0]
    if ($src.State.owner -ne 'pebble-workbench' -or $src.State.distro -ne $Name -or
        (Get-NormalizedPath $Distro.BasePath) -ine (Get-NormalizedPath $src.State.installPath)) {
        throw "Legacy host record $($src.Path) does not match the registered '$Name' ($($Distro.BasePath)). Refusing to migrate it."
    }
    Write-Step "Migrating the host record for '$Name' from $($src.Path) to $Path (legacy copy kept)"
    $dir = Split-Path -Parent $Path
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    Copy-Item -LiteralPath $src.Path -Destination $Path
    $true
}

function Save-State($State, [string]$Path) {
    $dir = Split-Path -Parent $Path
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }
    $State | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $Path -Encoding UTF8
}

# Verifies that an existing distribution was created by these scripts:
# host state record + registered install path + in-distro ownership marker must all agree.
# Returns the host state record. Throws on any ambiguity. Starts the distro only after the
# host-side checks pass.
function Assert-OwnedDistro([string]$Name, [string]$Root, [switch]$AllowMissingMarker) {
    $distro = Get-WslDistro $Name
    if (-not $distro) { throw "WSL distribution '$Name' is not registered. Run runtime\scripts\create-runtime.ps1 first." }
    $statePath = Get-StatePath $Root $Name
    if (-not (Test-Path -LiteralPath $statePath)) { $null = Import-LegacyState -Name $Name -Path $statePath -Distro $distro }
    if (-not (Test-Path -LiteralPath $statePath)) {
        throw "A distribution named '$Name' exists but has no Pebble Workbench host record ($statePath). It is not treated as project-owned; nothing was changed."
    }
    $state = Get-Content -Raw -Encoding UTF8 -LiteralPath $statePath | ConvertFrom-Json
    if ((Get-NormalizedPath $distro.BasePath) -ine (Get-NormalizedPath $state.installPath)) {
        throw "'$Name' is registered at '$($distro.BasePath)' but the host record says '$($state.installPath)'. Refusing to continue."
    }
    if ($distro.Version -ne 2) { throw "'$Name' is not a WSL2 distribution (version $($distro.Version))." }
    $r = Invoke-Wsl -Capture -Arguments @('--distribution', $Name, '--user', 'root', '--exec', '/bin/cat', '/etc/pebble-workbench/owner.json')
    if ($r.ExitCode -ne 0) {
        # 'imported': provisioning has not written the marker yet; 'sanitizing'/'sanitized': removed for export.
        if ($AllowMissingMarker -and @('imported', 'sanitizing', 'sanitized') -contains $state.status) { return $state }
        throw "'$Name' has no readable ownership marker (/etc/pebble-workbench/owner.json). Refusing to continue."
    }
    # The output also holds anything wsl.exe printed (it is merged with stderr); a parse error is reported as such.
    try { $marker = ($r.Output -join "`n") | ConvertFrom-Json } catch {
        throw "The ownership marker in '$Name' could not be read as JSON ($(Get-FirstLine $r)). Refusing to continue."
    }
    if (-not $marker -or -not $marker.PSObject.Properties['installId'] -or $marker.installId -ne $state.installId) {
        throw "The ownership marker in '$Name' does not match the host record ($($state.installId))."
    }
    $state
}
