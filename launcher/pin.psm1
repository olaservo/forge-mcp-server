# What play.ps1, move.ps1 and bootstrap.ps1 share: reading the pin, and installing what it names.
# Windows PowerShell 5.1.
$ErrorActionPreference = 'Stop'

function Stop-Here([string]$text) { throw $text }

# Get-FileHash fails to load when Windows PowerShell inherits PowerShell 7's module path, so this uses .NET.
function Get-Sha256([string]$path) {
    $stream = [IO.File]::OpenRead($path)
    try { -join ([Security.Cryptography.SHA256]::Create().ComputeHash($stream) | ForEach-Object { $_.ToString('x2') }) }
    finally { $stream.Dispose() }
}

# The pin from the shared folder, copied to $GameDir when it is read. When the shared folder cannot be reached,
# the copy from the last time it could.
function Read-Pin([string]$PinRoot, [string]$GameDir) {
    $cached = Join-Path $GameDir 'pin.json'
    # Join-Path stops on a drive letter that is not there, such as a mapped drive that did not come back.
    if ($PinRoot -and (Test-Path -LiteralPath ([IO.Path]::Combine($PinRoot, 'pin.json')))) {
        $text = [IO.File]::ReadAllText(([IO.Path]::Combine($PinRoot, 'pin.json')))
        $pin = $text | ConvertFrom-Json
        New-Item -ItemType Directory -Force $GameDir | Out-Null
        [IO.File]::WriteAllText($cached, $text)
        $pin | Add-Member -NotePropertyName offline -NotePropertyValue $false
        return $pin
    }
    if (Test-Path -LiteralPath $cached) {
        $pin = [IO.File]::ReadAllText($cached) | ConvertFrom-Json
        $pin | Add-Member -NotePropertyName offline -NotePropertyValue $true
        return $pin
    }
    Stop-Here "No pin.json in '$PinRoot', and none saved in $GameDir from an earlier start."
}

# Points $link at $target, a folder. A junction needs no admin rights.
function Set-Junction([string]$link, [string]$target) {
    if (Test-Path -LiteralPath $link) {
        if ((Get-Item -LiteralPath $link -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
            if ((Get-Item -LiteralPath $link -Force).Target -eq $target) { return }
            cmd /c rmdir "$link" | Out-Null
        } else { Stop-Here "$link is a folder, not a junction. Move it away first." }
    }
    cmd /c mklink /J "$link" "$target" | Out-Null
    if ($LASTEXITCODE) { Stop-Here "Could not make the junction $link." }
}

# Forge $pin.forge unpacked in $GameDir\forge\<build>, with our cubes and drafts from $PinRoot\res, and
# $GameDir\forge\current pointing at it. Returns the folder.
function Install-Forge($pin, [string]$PinRoot, [string]$GameDir) {
    if (-not $pin.forge) { Stop-Here 'pin.json names no Forge build.' }
    $dir = Join-Path $GameDir "forge\$($pin.forge)"
    if (-not (Test-Path -LiteralPath (Join-Path $dir 'unpacked.txt'))) {
        if ($pin.offline) { Stop-Here "Forge $($pin.forge) is not installed here, and the shared folder '$PinRoot' cannot be reached to install it." }
        # What is left of a build that Remove-OldInstalls could not take away whole.
        if (Test-Path -LiteralPath $dir) { cmd /c rmdir /s /q "$dir" | Out-Null }
        $tar = [IO.Path]::Combine($PinRoot, "$($pin.forge)\$($pin.installer.name)")
        if (-not (Test-Path -LiteralPath $tar)) { Stop-Here "Missing $tar" }
        $download = Join-Path $GameDir 'download'
        New-Item -ItemType Directory -Force $download | Out-Null
        $local = Join-Path $download $pin.installer.name
        Write-Host "Copying Forge $($pin.forge) from the shared folder, about 300 MB."
        Copy-Item -LiteralPath $tar $local -Force
        try {
            if ((Get-Sha256 $local) -ne $pin.installer.sha256) { Stop-Here "$($pin.installer.name) does not match the sha256 in pin.json." }
            Write-Host 'Unpacking it. This happens once per Forge build and takes a few minutes.'
            $partial = "$dir.partial"
            if (Test-Path -LiteralPath $partial) { Remove-Item -LiteralPath $partial -Recurse -Force }
            New-Item -ItemType Directory -Force $partial | Out-Null
            # A native command's stderr would stop the script under 'Stop'. Its exit code decides here.
            $ErrorActionPreference = 'Continue'
            & "$env:SystemRoot\System32\tar.exe" -xf $local -C $partial 2>&1 | Out-Host
            $code = $LASTEXITCODE; $ErrorActionPreference = 'Stop'
            if ($code) { Stop-Here 'Forge could not be unpacked.' }
            Set-Content -LiteralPath (Join-Path $partial 'unpacked.txt') $pin.forge
            Rename-Item -LiteralPath $partial (Split-Path $dir -Leaf)
        } finally { Remove-Item -LiteralPath $local -Force -ErrorAction SilentlyContinue }
    }
    $res = if ($PinRoot) { [IO.Path]::Combine($PinRoot, 'res') } else { $null }
    if ($res -and (Test-Path -LiteralPath $res)) {
        foreach ($d in Get-ChildItem -LiteralPath $res -Directory) {
            New-Item -ItemType Directory -Force (Join-Path $dir "res\$($d.Name)") | Out-Null
            Copy-Item (Join-Path $d.FullName '*') (Join-Path $dir "res\$($d.Name)") -Force
        }
    }
    Set-Junction (Join-Path $GameDir 'forge\current') $dir
    return $dir
}

# The npm package of forge-mcp-server $pin.server in $GameDir\server\<version>, and $GameDir\server\current
# pointing at it. Returns the package folder.
function Install-Server($pin, [string]$GameDir) {
    $dir = Join-Path $GameDir "server\$($pin.server)"
    $pkg = Join-Path $dir 'node_modules\@olaservo\forge-mcp-server'
    # npm writes the package before its dependencies, so the marker is what says the install finished. An install
    # from before the marker is used as it is when the shared folder is away, and otherwise run once more.
    $marker = Join-Path $dir 'installed.txt'
    $there = Test-Path -LiteralPath (Join-Path $pkg 'package.json')
    if (-not (Test-Path -LiteralPath $marker) -and -not ($there -and $pin.offline)) {
        if ($pin.offline) { Stop-Here "forge-mcp-server $($pin.server) is not installed here, and the shared folder cannot be reached." }
        if (-not (Get-Command npm.cmd -ErrorAction SilentlyContinue)) { Stop-Here 'Node.js is not installed. Install Node 24 or newer from https://nodejs.org.' }
        $spec = if ($pin.serverPackage) { $pin.serverPackage } else { "@olaservo/forge-mcp-server@$($pin.server)" }
        Write-Host $(if ($there) { "Checking the install of forge-mcp-server $($pin.server)." } else { "Installing forge-mcp-server $($pin.server)." })
        New-Item -ItemType Directory -Force $dir | Out-Null
        $ErrorActionPreference = 'Continue'
        & npm.cmd install --prefix $dir --no-audit --no-fund --loglevel error $spec 2>&1 | Out-Host
        $code = $LASTEXITCODE; $ErrorActionPreference = 'Stop'
        if ($code -and -not $there) { Stop-Here "npm could not install $spec." }
        if ($code) { Write-Host "npm could not check $spec. Using the copy that is here." -ForegroundColor Yellow }
        else { Set-Content -LiteralPath $marker $pin.server }
    }
    Set-Junction (Join-Path $GameDir 'server\current') $dir
    return $pkg
}

# Removes the Forge builds or server versions the launcher installed in $GameDir\$kind ('forge' or 'server'), except
# the ones named in $keep and the newest of the others, which is the one to go back to. Returns the names it removed.
function Remove-OldInstalls([string]$GameDir, [string]$kind, [string[]]$keep) {
    $root = Join-Path $GameDir $kind
    $marker = if ($kind -eq 'forge') { 'unpacked.txt' } else { 'node_modules\@olaservo\forge-mcp-server\package.json' }
    if (-not (Test-Path -LiteralPath $root)) { return @() }
    $others = @(Get-ChildItem -LiteralPath $root -Directory | Where-Object {
        -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -and $keep -notcontains $_.Name -and (Test-Path -LiteralPath (Join-Path $_.FullName $marker))
    } | Sort-Object CreationTime -Descending)
    $removed = @()
    foreach ($d in $others | Select-Object -Skip 1) {
        # A Forge or a host that is running has its jar open. Leave that one alone.
        $busy = $false
        $jars = if ($kind -eq 'forge') { $d.FullName } else { Join-Path $d.FullName 'node_modules\@olaservo\forge-mcp-server\bridge' }
        foreach ($jar in Get-ChildItem -LiteralPath $jars -Filter *.jar -ErrorAction SilentlyContinue) {
            try { [IO.File]::Open($jar.FullName, 'Open', 'ReadWrite', 'None').Dispose() } catch { $busy = $true; break }
        }
        if ($busy) { continue }
        # The marker goes first, so a folder that is only partly removed does not count as installed.
        Remove-Item -LiteralPath (Join-Path $d.FullName $marker) -Force
        # rmdir removes a junction inside the folder without touching what it points at.
        # Its messages stay inside cmd. As an error record here, one would end the launcher under 'Stop'.
        cmd /c "rmdir /s /q `"$($d.FullName)`" >nul 2>&1"
        $removed += $d.Name
    }
    return $removed
}

# fast-agent's event loop example at the pinned commit, checked against its sha256. It is not in the PyPI package.
function Get-EventLoop($pin, [string]$GameDir) {
    $loop = $pin.fastAgent.eventLoop
    $path = Join-Path $GameDir "fast-agent\$($loop.commit)\event_loop.py"
    if ((Test-Path -LiteralPath $path) -and (Get-Sha256 $path) -eq $loop.sha256) { return $path }
    New-Item -ItemType Directory -Force (Split-Path $path) | Out-Null
    $url = "https://raw.githubusercontent.com/evalstate/fast-agent/$($loop.commit)/examples/mcp/events/event_loop.py"
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    # Without its progress bar the download is many times faster.
    $ProgressPreference = 'SilentlyContinue'
    # raw.githubusercontent.com answers 503 now and then, and the next request goes through.
    for ($attempt = 1; ; $attempt++) {
        try { Invoke-WebRequest -UseBasicParsing $url -OutFile $path; break }
        catch {
            if ($attempt -ge 4) { Stop-Here "GitHub did not send event_loop.py after $attempt tries: $($_.Exception.Message) Start the game again in a minute." }
            Start-Sleep -Seconds (3 * $attempt)
        }
    }
    if ((Get-Sha256 $path) -ne $loop.sha256) { Remove-Item -LiteralPath $path; Stop-Here "event_loop.py from $url does not match the sha256 in pin.json." }
    return $path
}

Export-ModuleMember -Function Get-Sha256, Read-Pin, Set-Junction, Install-Forge, Install-Server, Remove-OldInstalls, Get-EventLoop
