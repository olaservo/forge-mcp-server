# Moves every launcher that reads this pin to another Forge build or forge-mcp-server version. Windows PowerShell 5.1.
#   move.ps1 -PinRoot <shared folder>                      the newest Forge daily snapshot
#   move.ps1 -PinRoot <shared folder> -Release forge-2.0.17  a Forge release
#   move.ps1 -PinRoot <shared folder> -Build <build>        a build already in the shared folder, to go back to it
#   -Server <version>                                       another forge-mcp-server version. Without it the pin keeps its own.
#   -Server auto                                            npm's latest, or its next, whichever has a bridge for the build
#   -FastAgent <version>                                    another fast-agent version for the seats. Without it the pin keeps its own.
# It downloads the installer and the Android app, checks them against GitHub's sha256, copies them to <shared folder>\<build>,
# installs the build and the server on this PC, and changes pin.json last. A build that fails any step leaves the pin as it was.
param(
    [Parameter(Mandatory)][string]$PinRoot,
    [string]$Release = 'daily-snapshots',
    [string]$Build,
    [string]$Server,
    [string]$FastAgent,
    [string]$GameDir = 'C:\tools\forge-game'
)
$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'pin.psm1') -Force
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$pinPath = Join-Path $PinRoot 'pin.json'
$old = if (Test-Path -LiteralPath $pinPath) { [IO.File]::ReadAllText($pinPath) | ConvertFrom-Json } else { $null }
if (-not $Server) { if ($old) { $Server = $old.server } else { throw 'This is the first pin here, so -Server <forge-mcp-server version> is needed.' } }
if ($FastAgent) {
    if ($FastAgent -notmatch '^\d+\.\d+\.\d+$') { throw "-FastAgent takes a version such as 0.11.5, not '$FastAgent'." }
    try { [void](Invoke-RestMethod "https://pypi.org/pypi/fast-agent-mcp/$FastAgent/json") } catch { throw "PyPI has no fast-agent-mcp $FastAgent, or it cannot be reached." }
}

# forge-mcp-server's "Forge daily" workflow on GitHub hosts a draft on each new daily with the released bridge. This says
# how its run on a daily published at $published went, and asks before a move to a daily it failed on.
function Show-DailyCheck([datetime]$published, [string]$what, [string]$branch = 'main') {
    try {
        $url = "https://api.github.com/repos/olaservo/forge-mcp-server/actions/workflows/forge-daily.yml/runs?branch=$branch&per_page=10"
        $runs = @((Invoke-RestMethod $url -Headers @{ 'User-Agent' = 'forge-game-launcher' } -TimeoutSec 10).workflow_runs)
    } catch { return }
    $run = $runs | Where-Object { $_.status -eq 'completed' -and ([datetime]$_.run_started_at).ToUniversalTime() -gt $published.ToUniversalTime() } | Select-Object -First 1
    if (-not $run) { Write-Host "No scripted draft has run on $what yet. One runs each day at 19:45 UTC."; return }
    if ($run.conclusion -eq 'success') { Write-Host "forge-mcp-server's scripted draft passed on $what." -ForegroundColor Green; return }
    Write-Host "forge-mcp-server's scripted draft did not pass on ${what}: $($run.html_url)" -ForegroundColor Yellow
    # The question is a line of its own, so that it shows when the launcher passes these lines on to its page.
    Write-Host 'Move to it anyway? Type y or n in the launcher window, then Enter.'
    if ((Read-Host).Trim().ToLower() -notin 'y', 'yes') { throw 'Stopped before anything was downloaded.' }
}

# Downloads $url to $path and says how far it is at each tenth of a large file. Invoke-WebRequest has only its progress bar,
# which the launcher's page cannot show.
function Save-Url([string]$url, [string]$path, [long]$size) {
    $request = [Net.HttpWebRequest]::Create($url)
    $request.UserAgent = 'forge-game-launcher'
    $response = $request.GetResponse()
    try {
        $in = $response.GetResponseStream()
        $out = [IO.File]::Create($path)
        try {
            $buffer = New-Object byte[] 1MB
            $done = 0L; $next = 1
            while (($n = $in.Read($buffer, 0, $buffer.Length)) -gt 0) {
                $out.Write($buffer, 0, $n); $done += $n
                if ($size -ge 50MB -and $done -ge $size * $next / 10 -and $next -lt 10) {
                    Write-Host "  $([math]::Round($done / 1MB)) of $([math]::Round($size / 1MB)) MB"
                    while ($done -ge $size * $next / 10) { $next++ }
                }
            }
        } finally { $out.Dispose() }
    } finally { $response.Dispose() }
}

if ($Build) {
    # Back to a build already in the shared folder: its files are checked against the sha256s recorded with them.
    $folder = Join-Path $PinRoot $Build
    $assets = @(Get-Content -LiteralPath (Join-Path $folder 'assets.txt') | ForEach-Object {
        $name, $size, $time, $digest = $_ -split ' '
        New-Object PSObject -Property @{ name = $name; digest = $digest }
    })
} else {
    $published = Invoke-RestMethod "https://api.github.com/repos/Card-Forge/forge/releases/tags/$Release" -Headers @{ 'User-Agent' = 'forge-game-launcher' }
    $installer = $published.assets | Where-Object name -match '^forge-installer-(.+)\.tar\.bz2$' | Select-Object -First 1
    if (-not $installer) { throw "Release $Release has no forge-installer-*.tar.bz2." }
    $Build = [regex]::Match($installer.name, '^forge-installer-(.+)\.tar\.bz2$').Groups[1].Value
    if ($Release -eq 'daily-snapshots') { Show-DailyCheck $installer.updated_at "Forge $Build" }
    $folder = Join-Path $PinRoot $Build
    $assets = @($published.assets | Where-Object { $_.name -eq $installer.name -or $_.name -match '^forge-android-.*\.apk$' -or $_.name -in 'assets.zip', 'build.txt', 'version.txt' })
    New-Item -ItemType Directory -Force $folder | Out-Null
    $download = Join-Path $GameDir 'download'
    New-Item -ItemType Directory -Force $download | Out-Null
    foreach ($a in $assets) {
        $target = Join-Path $folder $a.name
        $want = $a.digest -replace '^sha256:', ''
        if ((Test-Path -LiteralPath $target) -and (Get-Sha256 $target) -eq $want) { Write-Host "Already in the shared folder: $($a.name)"; continue }
        Write-Host "Downloading $($a.name), $([math]::Round($a.size / 1MB)) MB"
        $local = Join-Path $download $a.name
        Save-Url $a.browser_download_url $local $a.size
        if ((Get-Sha256 $local) -ne $want) { Remove-Item -LiteralPath $local; throw "$($a.name) does not match GitHub's sha256." }
        Move-Item -LiteralPath $local $target -Force
    }
    $lines = $assets | ForEach-Object { "$($_.name) $($_.size) $($_.updated_at) $($_.digest)" }
    [IO.File]::WriteAllText((Join-Path $folder 'assets.txt'), (($lines -join "`n") + "`n"))
}

function Asset([string]$pattern) {
    $a = $assets | Where-Object name -match $pattern | Select-Object -First 1
    if (-not $a) { return $null }
    $path = Join-Path $folder $a.name
    $want = $a.digest -replace '^sha256:', ''
    if (-not (Test-Path -LiteralPath $path)) { throw "Missing $path" }
    if ((Get-Sha256 $path) -ne $want) { throw "$path does not match the sha256 recorded for it." }
    return [ordered]@{ name = $a.name; sha256 = $want }
}
$installerPin = Asset '^forge-installer-.*\.tar\.bz2$'
if (-not $installerPin) { throw "No installer in $folder" }
$apkPin = Asset '^forge-android-.*\.apk$'

# The bridge the server bundles has to be built for this Forge version. A snapshot of a version and its release go together.
function Npm-View([string]$spec, [string]$field) {
    $ErrorActionPreference = 'Continue'
    $view = (& npm.cmd view $spec $field --json 2>$null | Out-String)
    $code = $LASTEXITCODE; $ErrorActionPreference = 'Stop'
    if ($code -or -not $view.Trim()) { return $null }
    return $view | ConvertFrom-Json
}
function Fits($bridge) { $bridge -and ($bridge.forge -replace '-SNAPSHOT.*$', '') -eq ($Build -replace '-SNAPSHOT.*$', '') }
if ($Server -eq 'auto') {
    $tags = Npm-View '@olaservo/forge-mcp-server' 'dist-tags'
    $Server = @('latest', 'next' | ForEach-Object { $tags.$_ } | Where-Object { $_ -and (Fits (Npm-View "@olaservo/forge-mcp-server@$_" 'forgeAgentBridge')) })[0]
    if (-not $Server) { if ($old) { $Server = $old.server } else { throw "npm has no forge-mcp-server with a bridge for Forge $Build." } }
}
$bridge = Npm-View "@olaservo/forge-mcp-server@$Server" 'forgeAgentBridge'
if (-not $bridge) { throw "npm has no forge-mcp-server $Server." }
if (-not (Fits $bridge)) { throw "forge-mcp-server $Server bundles a bridge built for Forge $($bridge.forge), not $Build." }

# Not named $fastAgent: PowerShell names ignore case, and that is the -FastAgent parameter, a string.
$seatRunner = if ($old -and $old.fastAgent) { $old.fastAgent } else {
    [ordered]@{ version = '0.11.5'; eventLoop = [ordered]@{ commit = 'ccff3c43d6517177d13a8bfa9496abc8c0088fa2'; sha256 = '661b4283fffae0444d6c37ef3814b608d433afb9c482614bc168f74eb6135ec2' } }
}
if ($FastAgent) { $seatRunner = [ordered]@{ version = $FastAgent; eventLoop = $seatRunner.eventLoop } }
$pin = [ordered]@{
    forge = $Build
    installer = $installerPin
    apk = $apkPin
    server = $Server
    bridge = [ordered]@{ name = "forge-agent-bridge-$($bridge.version)-forge-$($bridge.forge).jar"; sha256 = $bridge.sha256 }
    fastAgent = $seatRunner
    moved = [ordered]@{ at = (Get-Date).ToString('s'); by = $env:COMPUTERNAME }
}

# Install on this PC first. A build that will not unpack, or a server that will not install, stops here.
$check = ($pin | ConvertTo-Json -Depth 5) | ConvertFrom-Json
$check | Add-Member -NotePropertyName offline -NotePropertyValue $false
if ([string]$check.fastAgent.version -notmatch '^\d+\.\d+\.\d+$' -or -not $check.fastAgent.eventLoop.commit -or -not $check.fastAgent.eventLoop.sha256) {
    throw 'The new pin would name no fast-agent version or event loop. pin.json is as it was.'
}
$forge = Install-Forge $check $PinRoot $GameDir
$pkg = Install-Server $check $GameDir
$jar = Join-Path $pkg "bridge\$($pin.bridge.name)"
if ((Get-Sha256 $jar) -ne $pin.bridge.sha256) { throw "$jar does not match the sha256 npm records." }

# The launcher's own files next to the pin, so a PC that has never run it can start from the shared folder.
foreach ($f in 'Forge game.cmd', 'bootstrap.ps1', 'pin.psm1') {
    $from = Join-Path $pkg "launcher\$f"
    if (Test-Path -LiteralPath $from) { Copy-Item -LiteralPath $from (Join-Path $PinRoot $f) -Force }
    else { Write-Host "forge-mcp-server $Server has no launcher\$f. A PC with the launcher already installed still starts." -ForegroundColor Yellow }
}

$text = $pin | ConvertTo-Json -Depth 5
[IO.File]::WriteAllText("$pinPath.new", $text)
Move-Item -LiteralPath "$pinPath.new" $pinPath -Force
Write-Host ''
if ($old) { Write-Host "Moved from Forge $($old.forge) and forge-mcp-server $($old.server)." }
Write-Host "pin.json now names Forge $Build and forge-mcp-server $Server, installed here in $forge." -ForegroundColor Green
if ($apkPin) {
    Write-Host "Phone or tablet: press Update Now when Forge offers $Build. The app is also in $(Join-Path $folder $apkPin.name)."
    Write-Host 'Android will not install an older daily over a newer one without uninstalling Forge first.'
}
