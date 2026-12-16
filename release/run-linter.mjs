// Runs ShellCheck or PSScriptAnalyzer over the repository's scripts (npm run lint:sh, lint:ps).
// Both tools are installed separately (system packages), not through npm. A missing tool fails the run (exit 2).
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const kind = process.argv[2];
const files = execFileSync('git', ['ls-files', '-z', kind === 'sh' ? 'runtime/*.sh' : '*.ps1'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);

let command, args;
if (kind === 'sh') {
    command = 'shellcheck';
    args = files;
} else if (kind === 'ps') {
    // The file names are passed as data (an environment variable), never put into the command text.
    command = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
    args = ['-NoProfile', '-NonInteractive', '-Command',
        'if (-not (Get-Command Invoke-ScriptAnalyzer -ErrorAction SilentlyContinue)) { [Console]::Error.WriteLine("PSScriptAnalyzer is not installed: Install-Module PSScriptAnalyzer -Scope CurrentUser"); exit 2 }; $ErrorActionPreference = "Stop"; ' +
        '$bad = 0; foreach ($f in ($env:PW_LINT_FILES -split "`n")) { $r = Invoke-ScriptAnalyzer -Path $f -Settings PSScriptAnalyzerSettings.psd1; if ($r) { $r | Format-List RuleName, Severity, ScriptName, Line, Message; $bad += @($r).Count } }; exit ([int]($bad -gt 0))'];
} else {
    throw new Error('Usage: node release/run-linter.mjs sh|ps');
}
const env = kind === 'ps' ? { ...process.env, PW_LINT_FILES: files.join('\n') } : process.env;
const result = spawnSync(command, args, { cwd: ROOT, stdio: 'inherit', env });
if (result.error) {
    console.error(`Could not run ${command}: ${result.error.message}`);
    process.exit(2);
}
process.exit(result.status ?? 1);
