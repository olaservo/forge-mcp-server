# Parses the launcher's scripts with Windows PowerShell 5.1 and runs its agents.json check on the example file.
# Neither needs Forge or the network. CI runs this on Windows.
$ErrorActionPreference = 'Stop'
$launcher = Join-Path (Split-Path $PSScriptRoot) 'launcher'
$failed = $false
foreach ($file in Get-ChildItem -LiteralPath $launcher -File | Where-Object { $_.Extension -in '.ps1', '.psm1' }) {
    $tokens = $null; $errors = $null
    [void][Management.Automation.Language.Parser]::ParseFile($file.FullName, [ref]$tokens, [ref]$errors)
    foreach ($e in $errors) { Write-Host "$($file.Name):$($e.Extent.StartLineNumber): $($e.Message)"; $failed = $true }
}
if ($failed) { exit 1 }

# play.ps1 reads agents.json from the user's folder, so the example goes into one made for this run.
$scratch = Join-Path ([IO.Path]::GetTempPath()) "forge-launcher-check-$PID"
New-Item -ItemType Directory -Force (Join-Path $scratch '.forge-seat') | Out-Null
try {
    Copy-Item -LiteralPath (Join-Path $launcher 'agents.example.json') (Join-Path $scratch '.forge-seat\agents.json')
    $env:USERPROFILE = $scratch
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $launcher 'play.ps1') -Agents
    $code = $LASTEXITCODE
    if (-not $code) { & (Join-Path $PSScriptRoot 'check-launcher-games.ps1') $launcher $scratch }
} finally { Remove-Item -LiteralPath $scratch -Recurse -Force -ErrorAction SilentlyContinue }
exit $code
