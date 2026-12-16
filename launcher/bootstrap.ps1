# Starts the launcher of the forge-mcp-server version that pin.json names, installing that version first when it is missing.
# "Forge game.cmd" runs this. Both sit next to pin.json in the shared folder, and play.ps1 keeps a copy of both in -GameDir.
param([string]$PinRoot, [string]$GameDir = 'C:\tools\forge-game', [switch]$CheckOnly)
$ErrorActionPreference = 'Stop'
try {
    [Console]::OutputEncoding = [Text.Encoding]::UTF8
    Import-Module (Join-Path $PSScriptRoot 'pin.psm1') -Force
    if (-not $PinRoot) {
        $saved = Join-Path $GameDir 'pin-root.txt'
        if (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'pin.json')) { $PinRoot = $PSScriptRoot }
        elseif (Test-Path -LiteralPath $saved) { $PinRoot = ([IO.File]::ReadAllText($saved)).Trim() }
    }
    $pin = Read-Pin $PinRoot $GameDir
    $pkg = Install-Server $pin $GameDir
    $play = Join-Path $pkg 'launcher\play.ps1'
    if (-not (Test-Path -LiteralPath $play)) { throw "forge-mcp-server $($pin.server) has no launcher. pin.json has to name a version that has one." }
    & $play -PinRoot $PinRoot -GameDir $GameDir -CheckOnly:$CheckOnly
} catch {
    Write-Host "`n$($_.Exception.Message)" -ForegroundColor Yellow
    exit 1
}
