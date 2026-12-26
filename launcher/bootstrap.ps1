# Starts the launcher of the forge-mcp-server version that pin.json names, installing that version first when it is missing.
# "Forge game.cmd" runs this. Both sit next to pin.json in the shared folder, and play.ps1 keeps a copy of both in -GameDir.
param([string]$PinRoot, [string]$GameDir = 'C:\tools\forge-game', [switch]$CheckOnly, [switch]$Typed, [switch]$Page, [switch]$Agents, [switch]$AddHost, [string]$Agent)
$ErrorActionPreference = 'Stop'
try {
    [Console]::OutputEncoding = [Text.Encoding]::UTF8
    Import-Module (Join-Path $PSScriptRoot 'pin.psm1') -Force
    if (-not $PinRoot) {
        # $GameDir has a copy of this script and a copy of pin.json. Started from there, the shared folder is the one
        # saved at the first start. Started anywhere else, it is the folder this script and pin.json are in.
        $saved = Join-Path $GameDir 'pin-root.txt'
        $installed = $PSScriptRoot.TrimEnd('\') -eq $GameDir.TrimEnd('\')
        if (-not $installed -and (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'pin.json'))) { $PinRoot = $PSScriptRoot }
        elseif (Test-Path -LiteralPath $saved) { $PinRoot = ([IO.File]::ReadAllText($saved)).Trim() }
        # A launcher up to 0.7.0-rc.11 saved $GameDir itself as the shared folder.
        if ($PinRoot.TrimEnd('\') -eq $GameDir.TrimEnd('\')) { $PinRoot = '' }
    }
    $pin = Read-Pin $PinRoot $GameDir
    $pkg = Install-Server $pin $GameDir
    $play = Join-Path $pkg 'launcher\play.ps1'
    if (-not (Test-Path -LiteralPath $play)) { throw "forge-mcp-server $($pin.server) has no launcher. pin.json has to name a version that has one." }
    # -Typed, -Page, -Agents and -Agent only for a launcher that has them. The pin may name an older one.
    $more = @{}
    $has = (Get-Command $play).Parameters
    # A launcher without -Typed asks on the page only with -Page.
    if ($Typed) { if ($has.ContainsKey('Typed')) { $more.Typed = $true } }
    elseif ($has.ContainsKey('Page')) { $more.Page = $true }
    if ($Agents -and $has.ContainsKey('Agents')) { $more.Agents = $true }
    if ($AddHost -and $has.ContainsKey('AddHost')) { $more.AddHost = $true }
    if ($Agent -and $has.ContainsKey('Agent')) { $more.Agent = $Agent }
    # play.ps1 sets no exit code where it ends by return, which would leave the last native command's.
    $global:LASTEXITCODE = 0
    & $play -PinRoot $PinRoot -GameDir $GameDir -CheckOnly:$CheckOnly @more
    exit $LASTEXITCODE
} catch {
    Write-Host "`n$($_.Exception.Message)" -ForegroundColor Yellow
    exit 1
}
