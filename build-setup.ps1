<#
.SYNOPSIS
  Builds Pebble Workbench and creates its Windows installer.

.DESCRIPTION
  Takes the version from the root package.json and copies it to the desktop app
  (apps/desktop/package.json and package-lock.json), then compiles, bundles and
  packages. The result is dist\desktop\Pebble-Workbench-Setup-<version>.exe plus a
  .sha256 file next to it. Nothing is signed or published.

  Run from any folder:  powershell -ExecutionPolicy Bypass -File .\build-setup.ps1
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot

function Invoke-Step {
    param([string]$Title, [string]$Exe, [string[]]$Arguments)
    Write-Host "`n== $Title" -ForegroundColor Cyan
    & $Exe @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Title failed (exit $LASTEXITCODE)." }
}

Push-Location $root
try {
    $version = (Get-Content -Raw -Path (Join-Path $root 'package.json') | ConvertFrom-Json).version
    if ($version -notmatch '^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$') {
        throw "The version in package.json is not a semantic version: '$version'."
    }
    Write-Host "Pebble Workbench $version" -ForegroundColor Green

    if (-not (Test-Path (Join-Path $root 'node_modules'))) {
        Invoke-Step 'Install dependencies (npm ci)' 'npm' @('ci')
    }
    # The desktop app's version names the installer; keep it and the lock file in step with the root.
    Invoke-Step "Set version $version" 'npm' @('version', $version, '--no-git-tag-version', '--allow-same-version',
        '--workspace', '@pebble-workbench/desktop', '--include-workspace-root')
    if (-not (Test-Path (Join-Path $root 'apps\desktop\plugins'))) {
        Invoke-Step 'Download the pinned extensions' 'npm' @('run', 'download:plugins')
    }
    Invoke-Step 'Build (TypeScript and bundle)' 'npm' @('run', 'build')
    Invoke-Step 'Third-party notices' 'node' @('release/third-party-notices.mjs', 'dist/notices')
    Invoke-Step 'Package the installer' 'npm' @('run', 'package', '--workspace', '@pebble-workbench/desktop')
    Invoke-Step 'Check the package contents' 'node' @('release/check-package.mjs')

    $setup = Join-Path $root "dist\desktop\Pebble-Workbench-Setup-$version.exe"
    if (-not (Test-Path $setup)) { throw "The installer was not found: $setup" }
    $hash = (Get-FileHash -Algorithm SHA256 -Path $setup).Hash.ToLowerInvariant()
    $name = Split-Path -Leaf $setup
    Set-Content -Path "$setup.sha256" -Value "$hash *$name" -Encoding Ascii
    $size = (Get-Item $setup).Length
    Write-Host "`nInstaller: $setup" -ForegroundColor Green
    Write-Host "Size:      $size bytes"
    Write-Host "SHA-256:   $hash"
} finally {
    Pop-Location
}
