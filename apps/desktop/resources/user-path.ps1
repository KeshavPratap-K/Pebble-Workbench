<#
.SYNOPSIS
  Used by the installer and the uninstaller: adds the folder of the command "pew" to the end of the user's PATH, or
  removes it.

.DESCRIPTION
  Only that entry changes. The rest of the text, its unexpanded %VARIABLES% and the type of the value stay as they are,
  and -Action Remove undoes exactly what -Action Add did. The installer tells running programs about the change.
  Exit 0: changed. Exit 3: nothing to change. Exit 1: PATH was left untouched; the reason is printed.

  -Key is the key under HKEY_CURRENT_USER. Only the tests pass another one than the user's environment.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][ValidateSet('Add', 'Remove')][string]$Action,
    [Parameter(Mandatory = $true)][string]$Folder,
    [string]$Key = 'Environment'
)
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

# The same folder in another spelling: other case, quotes, a trailing backslash or %LOCALAPPDATA%.
function Test-SameFolder([string]$Entry) {
    [Environment]::ExpandEnvironmentVariables($Entry).Trim().Trim('"').TrimEnd('\', '/') -ieq $Folder.TrimEnd('\', '/')
}

try {
    if ($Folder -match '[;"]') { throw "This folder cannot be in PATH: $Folder" }
    $environment = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($Key, $true)
    if ($null -eq $environment) { throw "HKEY_CURRENT_USER\$Key does not exist." }
    try {
        # Null when there is no PATH.
        $path = $environment.GetValue('Path', $null, 'DoNotExpandEnvironmentNames')
        $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
        if ($null -ne $path) { $kind = $environment.GetValueKind('Path') }
        if ($kind -notin 'String', 'ExpandString') { throw "PATH has the type $kind." }

        $entries = @("$path" -split ';')
        $found = @($entries | Where-Object { Test-SameFolder $_ })
        if ($Action -eq 'Add') {
            if ($found.Count) { exit 3 }
            # An empty PATH and one that ends in ";" get "<folder>;", so that Remove can tell them from the others.
            $new = if ($null -eq $path) { $Folder } elseif ($path -eq '' -or $path.EndsWith(';')) { "$path$Folder;" } else { "$path;$Folder" }
            # Windows does not pass on a longer environment variable.
            if ($new.Length -gt 32766) { throw "PATH is too long ($($path.Length) characters)." }
        } else {
            if (-not $found.Count) { exit 3 }
            $rest = @($entries | Where-Object { -not (Test-SameFolder $_) })
            $new = if ($rest.Count) { $rest -join ';' } else { $null }
        }
        if ($null -eq $new) { $environment.DeleteValue('Path') } else { $environment.SetValue('Path', $new, $kind) }
    } finally {
        $environment.Dispose()
    }
    exit 0
} catch {
    Write-Output "PATH was not changed: $($_.Exception.Message)"
    exit 1
}
