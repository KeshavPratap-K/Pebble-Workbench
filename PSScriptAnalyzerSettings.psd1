@{
    # Scripts are console tools: Write-Host is deliberate, and the Windows PowerShell 5.1 scripts are ASCII.
    Severity     = @('Error', 'Warning')
    ExcludeRules = @('PSAvoidUsingWriteHost')
}
