# The launcher's questions as a page in the browser. play.ps1 loads this and calls Ask-GamePage. Its Ask-Game is for -Typed.
# The page is served on 127.0.0.1 only, under a path with a random token, so another site's page cannot post to it.
# A second thread answers the browser. The launcher's own thread goes on as it does after the typed questions.

$web = $null

function Start-Page([string]$infoJson) {
    $probe = New-Object Net.Sockets.TcpListener ([Net.IPAddress]::Loopback), 0
    $probe.Start(); $port = $probe.LocalEndpoint.Port; $probe.Stop()
    $bytes = New-Object byte[] 16
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $token = -join ($bytes | ForEach-Object { $_.ToString('x2') })
    $listener = New-Object Net.HttpListener
    $listener.Prefixes.Add("http://127.0.0.1:$port/")
    $listener.Start()
    $script:web = [hashtable]::Synchronized(@{
        token = $token; url = "http://127.0.0.1:$port/$token/"; listener = $listener
        html = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'page.html')); qr = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'qr.js'))
        info = $infoJson; phase = 'choose'; choice = $null; started = $started; stopped = $false; launcher = $PID
        ask = $null; keyAnswer = $null; draft = $null; review = '[]'
        tiles = (Read-Tiles); lastTile = (Join-Path $GameDir 'last-tile.txt')
        log = [Collections.ArrayList]::Synchronized((New-Object Collections.ArrayList))
    })
    $serve = {
        param($web)
        while ($web.listener.IsListening) {
            try { $ctx = $web.listener.GetContext() } catch { break }
            try {
                $req = $ctx.Request; $status = 404; $type = 'text/plain; charset=utf-8'; $body = ''; $bytes = $null
                $prefix = "/$($web.token)/"
                if ($req.Url.AbsolutePath.StartsWith($prefix)) {
                    $what = "$($req.HttpMethod) $($req.Url.AbsolutePath.Substring($prefix.Length))"
                    if ($what -eq 'GET ') {
                        # Another colour of frame each time the page loads.
                        $last = ''
                        try { $last = [IO.File]::ReadAllText($web.lastTile).Trim() } catch { }
                        $tile = 'white', 'blue', 'black', 'red', 'green', 'artifact' | Where-Object { $_ -ne $last } | Get-Random
                        try { [IO.File]::WriteAllText($web.lastTile, $tile) } catch { }
                        $status = 200; $type = 'text/html; charset=utf-8'; $body = $web.html.Replace('__TILE__', $tile)
                    }
                    elseif ($what -match '^GET tile/([a-z]+)$' -and $web.tiles.ContainsKey($Matches[1])) { $status = 200; $type = 'image/png'; $bytes = $web.tiles[$Matches[1]] }
                    elseif ($what -eq 'GET qr.js') { $status = 200; $type = 'text/javascript; charset=utf-8'; $body = $web.qr }
                    elseif ($what -eq 'GET state') {
                        $status = 200; $type = 'application/json; charset=utf-8'
                        $log = ConvertTo-Json -InputObject ([string[]]$web.log.ToArray()) -Compress
                        if (-not $log -or $log -notmatch '^\[') { $log = '[]' }
                        $ask = if ($web.ask) { $web.ask } else { 'null' }
                        $draft = if ($web.draft) { $web.draft } else { 'null' }
                        $body = '{"phase":"' + $web.phase + '","log":' + $log + ',"ask":' + $ask + ',"draft":' + $draft + ',"review":' + $web.review + ',"info":' + $web.info + '}'
                    }
                    elseif ($what -eq 'POST start' -and $web.phase -eq 'choose' -and $req.ContentLength64 -lt 4096) {
                        $web.choice = (New-Object IO.StreamReader $req.InputStream, ([Text.Encoding]::UTF8)).ReadToEnd()
                        $status = 200
                    }
                    elseif ($what -eq 'POST key' -and $web.phase -eq 'key' -and $req.ContentLength64 -lt 4096) {
                        $web.keyAnswer = (New-Object IO.StreamReader $req.InputStream, ([Text.Encoding]::UTF8)).ReadToEnd()
                        $status = 200
                    }
                    elseif ($what -eq 'POST stop') {
                        # Before a game starts this ends the launcher. After, it stops what the launcher started, and the launcher ends by itself.
                        if ($web.phase -eq 'choose') { $web.choice = '{"mode":"quit"}' }
                        $web.stopped = $true
                        foreach ($p in @($web.started.ToArray())) { if (-not $p.HasExited) { & taskkill.exe /T /F /PID $p.Id 2>&1 | Out-Null } }
                        # The copilot chat in the launcher window is the launcher's own node child. Windows keeps a parent's id on a
                        # process after the parent has gone, so one older than the launcher is not its child.
                        $since = (Get-Process -Id $web.launcher).StartTime
                        foreach ($p in @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $($web.launcher) AND Name = 'node.exe'")) { if ($p.CreationDate -gt $since) { & taskkill.exe /T /F /PID $p.ProcessId 2>&1 | Out-Null } }
                        $status = 200
                    }
                }
                $out = if ($bytes) { $bytes } else { [Text.Encoding]::UTF8.GetBytes($body) }
                $ctx.Response.StatusCode = $status
                $ctx.Response.ContentType = $type
                $ctx.Response.Headers['Cache-Control'] = 'no-store'
                $ctx.Response.OutputStream.Write($out, 0, $out.Length)
            } catch { } finally { try { $ctx.Response.Close() } catch { } }
        }
    }
    $ps = [PowerShell]::Create()
    [void]$ps.AddScript($serve).AddArgument($script:web)
    [void]$ps.BeginInvoke()
}

# Pictures for the page's frame, one for each colour: PNG files in launcher-tiles in the pin folder, with the colour in the name,
# such as beta-blue.png. A copy is kept in -GameDir for when the pin folder cannot be reached. Without them the page draws its own.
function Read-Tiles {
    $tiles = @{}
    $local = Join-Path $GameDir 'launcher-tiles'
    try {
        $shared = if ($PinRoot) { [IO.Path]::Combine($PinRoot, 'launcher-tiles') } else { $null }
        if ($shared -and (Test-Path -LiteralPath $shared)) {
            New-Item -ItemType Directory -Force $local | Out-Null
            foreach ($f in Get-ChildItem -LiteralPath $shared -Filter *.png -File) {
                $to = Join-Path $local $f.Name
                if (-not (Test-Path -LiteralPath $to) -or (Get-Item -LiteralPath $to).Length -ne $f.Length) { Copy-Item -LiteralPath $f.FullName $to -Force }
            }
        }
    } catch { }
    if (-not (Test-Path -LiteralPath $local)) { return $tiles }
    foreach ($f in Get-ChildItem -LiteralPath $local -Filter *.png -File | Where-Object { $_.Length -le 1MB }) {
        foreach ($colour in 'white', 'blue', 'black', 'red', 'green', 'artifact') {
            if ($f.BaseName -match "(^|[^a-z])$colour([^a-z]|`$)" -and -not $tiles.ContainsKey($colour)) { $tiles[$colour] = [IO.File]::ReadAllBytes($f.FullName) }
        }
    }
    return $tiles
}

# Sets what the page shows as the launcher's step: choose, starting, key, ready, sent, moving, moved, ended or failed.
function Set-PagePhase([string]$phase) { if ($web) { $web.phase = $phase } }

# Gives the page the addresses of a draft's web page. It shows the first as a QR code for a phone or tablet, and the rest as text.
function Set-PageDraft([string[]]$urls) {
    if (-not $web) { return }
    $json = ConvertTo-Json -InputObject $urls -Compress
    if ($json -match '^\[') { $web.draft = $json }
}

# Ends the launcher's step when Stop was pressed on the page. The page's thread has stopped what was already started,
# and this keeps the launcher from starting more.
function Assert-NotStopped { if ($web -and $web.stopped) { throw 'Stopped from the page.' } }

# Asks on the page for a key and waits for the answer. Returns the key, or '' when the person goes on without one.
# The key is never added to the lines the page shows.
function Read-PageKey([string]$name, [string]$who, [string]$file) {
    $before = $web.phase
    $web.keyAnswer = $null
    $web.ask = ConvertTo-Json -Compress @{ name = $name; who = $who; file = $file }
    $web.phase = 'key'
    try {
        while ($null -eq $web.keyAnswer) { Assert-NotStopped; Start-Sleep -Milliseconds 200 }
        try { return ([string]($web.keyAnswer | ConvertFrom-Json).key).Trim() } catch { return '' }
    } finally { $web.keyAnswer = $null; $web.ask = $null; $web.phase = $before }
}

function Stop-Page {
    if (-not $web) { return }
    # The browser asks once a second. Leave it time to read the last lines.
    Start-Sleep 3
    try { $web.listener.Stop() } catch { }
}

# One answer from the page as a game, or the reason it is not one.
function Read-PageChoice([string]$json, $game, [string[]]$formats, [string]$forge) {
    try { $c = $json | ConvertFrom-Json } catch { return 'The page sent something that is not JSON.' }
    if ($c.mode -notin 'host', 'join', 'move', 'quit') { return 'The page named no choice.' }
    $game.mode = [string]$c.mode
    if ($c.mode -in 'move', 'quit') { return $game }
    $names = @($roster | ForEach-Object { $_.name })
    $game.clock = 0
    $game.strategy = 'Default'
    if ($c.mode -eq 'join' -or $c.agentPlays -or $c.format -eq 'pod') {
        $styles = @('Default','Aggressive','Patient','Synergy')
        if ($c.mode -eq 'host' -and $c.format -eq 'pod') { $styles += 'Varied' }
        if ($null -ne $c.strategy) {
            if ($styles -cnotcontains [string]$c.strategy) { return 'Choose an available agent strategy.' }
            $game.strategy = [string]$c.strategy
        }
    }
    if ($null -ne $c.clock -and [string]$c.clock -ne '0') {
        if ($c.mode -ne 'host' -or $c.format -notin 'booster','pod' -or [string]$c.clock -notin '30','60','120') {
            return 'Choose an available pick clock for a booster draft.'
        }
        $game.clock = [int]$c.clock
    }
    $constructed = $c.format -eq 'constructed'
    if ($constructed -and ($c.mode -eq 'join' -or $c.agentPlays)) {
        $id = [string]$c.agentDeck
        if ($id -and $deckIds -cnotcontains $id) { return 'Choose an agent deck from this PC.' }
        $game.agentDeck = $id
    }
    if ($c.mode -eq 'join') {
        if ($names -notcontains [string]$c.agent) { return 'Choose which agent plays.' }
        $address = ([string]$c.address).Trim(); $n = 0
        if ($address -notmatch '^[\w.:\-]{1,253}$') { return 'Type the address of the host.' }
        if (-not ([int]::TryParse([string]$c.port, [ref]$n) -and $n -ge 1 -and $n -le 65535)) { return 'The port is a number from 1 to 65535.' }
        $game.address = $address; $game.port = $n; $game.agent = [string]$c.agent
        if ($constructed) { $game.format = 'constructed' }
        elseif ($game.format -eq 'constructed') { $game.format = '1-2-1' }
        return $game
    }
    if ($formats -notcontains [string]$c.format) { return 'Choose what to play.' }
    if (-not $constructed) {
        $cube = ([string]$c.cube).Trim()
        if ($cube -notmatch '^[^\\/:*?"<>|\x00-\x1f]{1,120}$' -or -not (Test-Path -LiteralPath (Join-Path $forge "res\draft\$cube.draft"))) { return "Forge has no cube named $cube." }
        $game.cube = $cube
    }
    $copilot = ([string]$c.copilot).Trim()
    if ($copilot -match '[\x00-\x1f]' -or $copilot.Length -gt 40) { return 'The copilot''s player name is too long.' }
    $game.format = [string]$c.format
    if ($game.format -ne 'pod') { $game.agentPlays = [bool]$c.agentPlays }
    if ($game.format -eq 'pod' -or $game.agentPlays) {
        if ($names -notcontains [string]$c.agent) { return 'Choose which agent plays.' }
        $game.agent = [string]$c.agent
    }
    $game.copilot = $copilot
    if ($c.copilotKind -in 'codex', 'chat') { $game.copilotKind = [string]$c.copilotKind }
    $game.openForge = [bool]$c.openForge
    $game.helper = [bool]$c.helper
    return $game
}

function Ask-GamePage($last, [string]$forge) {
    $game = New-Game $last
    $formats = @($PACKS) + @($TABLES) + 'booster', 'pod', 'constructed'
    $list = @()
    foreach ($f in $PACKS) { $list += @{ id = $f; kind = 'forge'; summary = (Get-Summary $f) } }
    foreach ($f in $TABLES) { $list += @{ id = $f; kind = 'web'; summary = (Get-Summary $f) } }
    $list += @{ id = 'booster'; kind = 'booster'; summary = 'Packs of 15 passed around a pod of 8.' }
    $cubes = @($ourCubes)
    if ($game.cube -and $cubes -notcontains $game.cube) { $cubes += $game.cube }
    # Each agent with where its key comes from, and what to give an agent on this PC to change them.
    $offered = @($roster | ForEach-Object { @{ name = $_.name; model = $_.model; note = $_.note; key = (Get-KeyName $_.model); keySet = (Test-Key $settings (Get-KeyName $_.model)) } })
    $personal = Read-PersonalSkills
    $info = @{
        personalSkills = @($personal.names); skillsProblem = [bool]($personal.problem -or $personal.notes.Count)
        forge = $pin.forge; server = $package.version; daily = $daily; canMove = [bool]$canMove; formats = $list; cubes = $cubes; deckIds = @($deckIds); game = $game
        agents = $offered; fastAgent = $pin.fastAgent.version; copilotModel = $copilotModel; copilotKeySet = (Test-Key $settings 'ANTHROPIC_API_KEY')
        helperModel = $helperModel; helperKey = (Get-KeyName $helperModel); helperKeySet = (Test-Key $settings (Get-KeyName $helperModel))
        fixes = [bool]($fixMode -ne 'off' -and (Test-KnownHost $PinRoot)); fixModel = $fixModel; fixMode = $fixMode
        agentsFile = $agentsPath; agentsGuide = (Join-Path $PSScriptRoot 'agents.md'); problems = @($read.problems)
    }
    Start-Page (ConvertTo-Json -InputObject $info -Depth 5 -Compress)
    # Not through Say: the page does not need to show its own address.
    Write-Host "`nChoose on the page: $($web.url)"
    Write-Host 'It is open in the browser. Leave this window open. Closing it stops the game.'
    Start-Process $web.url
    while ($true) {
        while (-not $web.choice) { Start-Sleep -Milliseconds 200 }
        $answer = Read-PageChoice $web.choice $game $formats $forge
        if ($answer -isnot [string]) { $web.log.Clear(); return $answer }
        Say $answer 'Yellow'
        $web.choice = $null
    }
}
