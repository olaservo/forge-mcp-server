# Hosts a Forge game on this PC, or sends an agent's seat to one hosted elsewhere. Windows PowerShell 5.1.
# It plays on the Forge build that pin.json names, and uses this package's server and bridge for the host and the seats.
# bootstrap.ps1 starts it. -NoInstall skips copying the launcher and the desktop shortcut, for a run from a checkout.
# -CheckOnly starts a host on another port and an agent's seat that loads its skill and stops before any model call.
#   -Agent <name> checks that agent. Without it the check uses Haiku.
# -Agents lists the agents the launcher offers and where each one's key comes from, then stops. agents.md describes them.
# It asks its questions on a page in the browser, which page.ps1 serves on this PC. -Typed asks them in this window.
# -Page does nothing. An earlier launcher needed it for the page, and its bootstrap.ps1 and shortcut still pass it.
param([string]$PinRoot, [string]$GameDir = 'C:\tools\forge-game', [int]$Port = 36743, [switch]$NoInstall, [switch]$CheckOnly, [switch]$Typed, [switch]$Page, [switch]$Agents, [switch]$AddHost, [string]$Agent)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Import-Module (Join-Path $PSScriptRoot 'pin.psm1') -Force

$pkg = Split-Path $PSScriptRoot
$package = [IO.File]::ReadAllText((Join-Path $pkg 'package.json')) | ConvertFrom-Json
$settingsPath = Join-Path $env:USERPROFILE '.forge-seat\launcher.json'
$copilotSession = Join-Path $env:USERPROFILE '.forge-seat\copilot.json'
$helperSession = Join-Path $env:USERPROFILE '.forge-seat\helper.json'
$reportsDir = Join-Path $GameDir 'reports'
$agentsPath = Join-Path $env:USERPROFILE '.forge-seat\agents.json'
$skillsDir = Join-Path $env:USERPROFILE '.forge-seat\skills'
$PACKS = 'glimpse', '1-2-1', 'pancake'
$TABLES = 'rochester', 'double-rochester', 'grid', 'winston', 'winchester', 'solomon', 'backdraft', 'glide', 'twisted', 'shared-sealed'
# The providers of fast-agent 0.10.82, as a model string names them, and google-vertex, which 0.11 adds.
$PROVIDERS = 'anthropic', 'anthropic-vertex', 'openai', 'responses', 'openresponses', 'codexresponses', 'google', 'google-vertex', 'hf', 'openrouter', 'xai', 'metaai', 'deepseek', 'zai', 'moonshot', 'groq', 'aliyun', 'azure', 'bedrock', 'tensorzero', 'tencent-eval', 'copilot', 'generic'
$started = New-Object System.Collections.ArrayList

# With the page open, it shows these lines too.
function Say([string]$text, [string]$color) {
    if ($color) { Write-Host $text -ForegroundColor $color } else { Write-Host $text }
    if ($web) { [void]$web.log.Add($text) }
}

# The last lines of a log that explains a failure, in the window and on the page.
function Say-Tail([string[]]$paths, [int]$count) {
    $lines = @($paths | Where-Object { Test-Path -LiteralPath $_ } | ForEach-Object { Get-Content -LiteralPath $_ -Tail $count })
    if ($lines) { Say (($lines | ForEach-Object { [string]$_ }) -join "`n") }
}
. (Join-Path $PSScriptRoot 'page.ps1')

# Windows command-line quoting for one argument, as Java, node and uv read it.
function Quote([string]$arg) {
    if ($arg -and $arg -notmatch '[\s"]') { return $arg }
    $out = '"'; $slashes = 0
    foreach ($c in $arg.ToCharArray()) {
        if ($c -eq '\') { $slashes++; continue }
        if ($c -eq '"') { $out += '\' * (2 * $slashes + 1) + '"' } else { $out += '\' * $slashes + $c }
        $slashes = 0
    }
    return $out + '\' * (2 * $slashes) + '"'
}

function Read-Settings {
    if (Test-Path -LiteralPath $settingsPath) { return [IO.File]::ReadAllText($settingsPath) | ConvertFrom-Json }
    return New-Object PSObject
}

function Save-Settings($settings) {
    New-Item -ItemType Directory -Force (Split-Path $settingsPath) | Out-Null
    [IO.File]::WriteAllText($settingsPath, ($settings | ConvertTo-Json -Depth 5))
}

function Set-Setting($settings, [string]$name, $value) {
    if ($settings.PSObject.Properties[$name]) { $settings.$name = $value } else { $settings | Add-Member -NotePropertyName $name -NotePropertyValue $value }
}

# The agents that can take a seat, the copilot chat's model, and what is wrong with agents.json. Haiku and DeepSeek are always there.
# agents.md describes the file. The launcher reads it and never writes it.
function Read-Agents {
    $found = @{
        agents = @(
            (New-Object PSObject -Property @{ name = 'Haiku'; model = 'anthropic.claude-haiku-5-5'; note = 'Claude Haiku 5.5' }),
            (New-Object PSObject -Property @{ name = 'DeepSeek'; model = 'hf.deepseek-ai/DeepSeek-V4.1-Flash-1214:morph'; note = 'DeepSeek V4.1 Flash, through Hugging Face' })
        )
        copilotModel = 'claude-haiku-5-5'; helperModel = 'hf.deepseek-ai/DeepSeek-V4.1-Flash-1214:morph'; fixModel = 'hf.moonshotai/Kimi-K3.1-Pro:modal'; fixMode = 'merge'; keys = $null; problems = @()
    }
    if (-not (Test-Path -LiteralPath $agentsPath)) { return $found }
    try { $file = [IO.File]::ReadAllText($agentsPath) | ConvertFrom-Json } catch { $found.problems += "$agentsPath is not JSON: $($_.Exception.Message)"; return $found }
    if ($file -isnot [Management.Automation.PSCustomObject]) { $found.problems += 'agents.json has to be one object with agents, copilot and keys in it.'; return $found }
    foreach ($a in @($file.agents)) {
        if (-not $a) { continue }
        $name = ([string]$a.name).Trim(); $model = ([string]$a.model).Trim(); $note = ([string]$a.note).Trim()
        if ($name -notmatch '^[A-Za-z][A-Za-z0-9 ]{0,15}$') { $found.problems += "agents.json: the name '$name' has to be 1 to 16 letters, digits and spaces, and start with a letter."; continue }
        if ($model -cnotmatch '^[a-z][a-z0-9-]*\.[^\s"]{1,150}$') { $found.problems += "agents.json: $name needs a model as fast-agent writes it, provider.model, such as anthropic.claude-haiku-5-5."; continue }
        # A model id with a dot in it and no provider in front, such as gpt-6.1-terra, would pass as provider gpt-6.
        if ($PROVIDERS -cnotcontains ($model -split '\.', 2)[0]) { $found.problems += "agents.json: $name's model starts with '$(($model -split '\.', 2)[0])', which is not a fast-agent provider. The providers are $($PROVIDERS -join ', ')."; continue }
        $entry = New-Object PSObject -Property @{ name = $name; model = $model; note = $(if ($note.Length -gt 120) { $note.Substring(0, 120) } else { $note }) }
        $same = @($found.agents | Where-Object { $_.name -eq $name })
        $found.agents = if ($same.Count) { @($found.agents | ForEach-Object { if ($_.name -eq $name) { $entry } else { $_ } }) } else { @($found.agents) + $entry }
    }
    if ($file.copilot -is [string]) { $found.problems += 'agents.json: copilot has to be an object, such as { "model": "claude-haiku-5-5" }.' }
    elseif ($file.copilot -and $file.copilot.model) {
        $m = ([string]$file.copilot.model).Trim()
        if ($m -match '^claude-[\w.\-]{1,60}$') { $found.copilotModel = $m } else { $found.problems += "agents.json: the copilot's model is an Anthropic API model id, such as claude-haiku-5-5. It is not '$m'." }
    }
    if ($file.helper -and $file.helper.model) {
        $m = ([string]$file.helper.model).Trim()
        if ($m -cmatch '^[a-z][a-z0-9-]*\.[^\s"]{1,150}$' -and $PROVIDERS -ccontains ($m -split '\.', 2)[0]) { $found.helperModel = $m }
        else { $found.problems += "agents.json: the helper's model is written as fast-agent writes it, provider.model, such as anthropic.claude-haiku-5-5. It is not '$m'." }
    }
    if ($file.helper -and $file.helper.fixModel) {
        $m = ([string]$file.helper.fixModel).Trim()
        if ($m -cmatch '^[a-z][a-z0-9-]*\.[^\s"]{1,150}$' -and $PROVIDERS -ccontains ($m -split '\.', 2)[0]) { $found.fixModel = $m }
        else { $found.problems += "agents.json: the helper's fixModel is written as fast-agent writes it, provider.model. It is not '$m'." }
    }
    if ($file.helper -and $file.helper.fixMode) {
        if ([string]$file.helper.fixMode -cin 'off', 'pr', 'merge', 'ship') { $found.fixMode = [string]$file.helper.fixMode }
        else { $found.problems += "agents.json: the helper's fixMode is off, pr, merge or ship. It is not '$($file.helper.fixMode)'." }
    }
    if ($file.keys -is [Management.Automation.PSCustomObject]) {
        # What is not a full path to a file is left out and never shown: it may be a key.
        $found.keys = New-Object PSObject
        foreach ($k in $file.keys.PSObject.Properties) {
            $path = if ($k.Value -is [Management.Automation.PSCustomObject]) { if ($k.Value.env -is [string]) { $k.Value.env } elseif ($k.Value.dpapi -is [string]) { $k.Value.dpapi } }
            if ($path -match '^([A-Za-z]:[\\/]|\\\\)') { $found.keys | Add-Member -NotePropertyName $k.Name -NotePropertyValue $k.Value }
            else { $found.problems += "agents.json: keys.$($k.Name) has to name a file by its full path, as { `"env`": `"C:\\path\\.env`" } or { `"dpapi`": `"C:\\path\\file.dpapi`" }. A key itself does not belong in this file." }
        }
    } elseif ($file.keys) { $found.problems += 'agents.json: keys has to be an object with one entry for each key name.' }
    return $found
}

# The environment variable fast-agent reads a model's key from, or '' for a provider that needs none.
function Get-KeyName([string]$model) {
    $provider = ($model -split '\.', 2)[0]
    switch ($provider) {
        'hf' { return 'HF_TOKEN' }
        'responses' { return 'OPENAI_API_KEY' }
        'codexresponses' { return 'CODEX_API_KEY' }
        'metaai' { return 'META_AI_API_KEY' }
        { $_ -in 'generic', 'anthropic-vertex', 'google-vertex' } { return '' }
    }
    return ($provider.ToUpper() -replace '-', '_') + '_API_KEY'
}

# Whether a path is a file. Test-Path throws on a path with characters Windows does not allow.
function Test-File([string]$path) { try { return [bool](Test-Path -LiteralPath $path -PathType Leaf) } catch { return $false } }

# Where a key comes from: the .env or DPAPI file that agents.json or launcher.json names for it.
function Get-KeySource($settings, [string]$name) {
    # A launcher before agents.json kept the Anthropic key under anthropicKey.
    $sources = @($agentKeys, $settings.keys | ForEach-Object { if ($_) { $_.$name } })
    if ($name -eq 'ANTHROPIC_API_KEY') { $sources += $settings.anthropicKey }
    foreach ($source in $sources) {
        # A DPAPI file that is gone is no source, so the launcher asks for the key again.
        if ($source -and ($source.env -or ($source.dpapi -and (Test-File $source.dpapi)))) { return $source }
    }
    return $null
}

# The value of NAME=value in a .env file, with or without "export" and quotes. '' when the file or the name is missing.
function Read-EnvFile([string]$path, [string]$name) {
    if (-not (Test-File $path)) { return '' }
    $start = "^\s*(export\s+)?$name\s*="
    $line = Get-Content -LiteralPath $path | Where-Object { $_ -match $start } | Select-Object -First 1
    if (-not $line) { return '' }
    $value = ($line -replace $start, '').Trim()
    if ($value -match '^"(.*)"$' -or $value -match "^'(.*)'$") { return $Matches[1] }
    return $value
}

# The key in a DPAPI file, or '' when this Windows user on this PC cannot read it.
function Read-Dpapi([string]$path) {
    try {
        $secure = Get-Content -LiteralPath $path | ConvertTo-SecureString
        return (New-Object System.Management.Automation.PSCredential('key', $secure)).GetNetworkCredential().Password
    } catch { return '' }
}

# A key for a seat or the copilot chat: its environment variable, or its source, or one pasted on the page once and kept
# encrypted for this Windows user. Without the page it is pasted in this window.
function Get-Key($settings, [string]$name, [string]$who) {
    $set = [Environment]::GetEnvironmentVariable($name)
    if ($set) { return $set }
    $source = Get-KeySource $settings $name
    if ($source -and $source.env) {
        $value = Read-EnvFile $source.env $name
        if (-not $value) { throw "No $name in $($source.env)" }
        return $value
    }
    if ($source -and $source.dpapi) {
        # A file made on another PC or by another Windows user cannot be read here.
        $value = Read-Dpapi $source.dpapi
        if ($value) { return $value }
        Say "$($source.dpapi) cannot be read by this Windows user on this PC." 'Yellow'
        # The key typed after an earlier such start is in the launcher's own file.
        $own = if ($settings.keys) { $settings.keys.$name }
        if ($own -and $own.dpapi -and $own.dpapi -ne $source.dpapi -and (Test-File $own.dpapi)) { $value = Read-Dpapi $own.dpapi; if ($value) { return $value } }
    }
    $file = Join-Path $env:USERPROFILE ".forge-seat\$($name.ToLower()).dpapi"
    if ($web) {
        # Not through Say: the page shows the question itself.
        Write-Host "`n$who needs $name. The page in the browser asks for it."
        $secure = New-Object Security.SecureString
        foreach ($c in (Read-PageKey $name $who $file).ToCharArray()) { $secure.AppendChar($c) }
    } else {
        $secure = Read-Host "`n$who needs $name. Paste the key here. It is kept encrypted for this Windows user in $file. Or press Enter to go on without one, for a provider fast-agent is signed in to" -AsSecureString
    }
    Assert-NotStopped
    if (-not $secure.Length) { Say "No key given, so $who starts without $name."; return '' }
    $secure | ConvertFrom-SecureString | Set-Content -LiteralPath $file
    $keys = if ($settings.keys) { $settings.keys } else { New-Object PSObject }
    Set-Setting $keys $name (New-Object PSObject -Property @{ dpapi = $file })
    Set-Setting $settings 'keys' $keys
    Save-Settings $settings
    return (New-Object System.Management.Automation.PSCredential('key', $secure)).GetNetworkCredential().Password
}

# Whether a key is there without asking for it.
function Test-Key($settings, [string]$name) {
    if (-not $name -or [Environment]::GetEnvironmentVariable($name)) { return $true }
    $source = Get-KeySource $settings $name
    if ($source -and $source.env) { return [bool](Read-EnvFile $source.env $name) }
    return [bool]$source
}

# What -Agents says about a key, without showing it.
function Describe-Key($settings, [string]$name) {
    if (-not $name) { return 'needs no key' }
    if ([Environment]::GetEnvironmentVariable($name)) { return "$name is set in the environment" }
    $source = Get-KeySource $settings $name
    if ($source -and $source.env) {
        if (Read-EnvFile $source.env $name) { return "$name comes from $($source.env)" }
        return "$name is not in $($source.env)"
    }
    if ($source) { return "$name is kept encrypted in $($source.dpapi)" }
    return "$name is not set yet. The launcher asks for it the first time."
}

# The personal skills a seat gets from $skillsDir, and what the server says about the ones it leaves out.
# This package's server reads the folder, so the names are the ones it serves. The launcher never makes the folder.
function Read-PersonalSkills {
    $found = @{ there = [bool](Test-Path -LiteralPath $skillsDir -PathType Container); names = @(); notes = @(); problem = '' }
    if (-not $found.there) { return $found }
    $module = 'file:///' + ((Join-Path $pkg 'dist\skills.js') -replace '\\', '/' -replace ' ', '%20')
    $list = 'import(process.argv[1]).then(async m => { const s = await m.loadSkillFolders({ bundled: process.argv[2], personal: process.argv[3], log: l => console.error(l) }); s.personal().forEach(n => console.log(n)); s.close(); })'
    $before = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try { $out = @(& node.exe -e $list $module (Join-Path $pkg 'skills') $skillsDir 2>&1); $code = $LASTEXITCODE } catch { $out = @(); $code = 1 }
    $ErrorActionPreference = $before
    if ($code) { $found.problem = "$skillsDir could not be read with this package's server, so the seats get no personal skills."; return $found }
    $found.names = @($out | Where-Object { $_ -isnot [Management.Automation.ErrorRecord] } | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ })
    $found.notes = @($out | Where-Object { $_ -is [Management.Automation.ErrorRecord] } | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ -like 'skills: *' } | ForEach-Object { $_.Substring(8) })
    return $found
}

# A game with the last one's answers. One saved before agents.json names Haiku.
function New-Game($last) {
    $game = New-Object PSObject -Property @{ mode = 'host'; agentDeck = ''; format = '1-2-1'; cube = $ourCubes[0]; agentPlays = $true; agent = $roster[0].name; copilot = ''; copilotKind = 'codex'; openForge = $false; helper = $true; address = ''; port = $Port }
    if ($last) {
        foreach ($p in $last.PSObject.Properties) { if ($game.PSObject.Properties[$p.Name]) { $game.($p.Name) = $p.Value } }
        if ($last.PSObject.Properties['haiku']) { $game.agentPlays = [bool]$last.haiku }
        if ($game.copilotKind -eq 'haiku') { $game.copilotKind = 'chat' }
        # A launcher up to 0.7.0-rc.11 could save the cube as an object when the shared folder was away.
        if ($game.cube -isnot [string]) { $game.cube = if ($game.cube.value -is [string]) { $game.cube.value } else { $ourCubes[0] } }
    }
    if (@($roster | ForEach-Object { $_.name }) -notcontains $game.agent) { $game.agent = $roster[0].name }
    if ($game.agentDeck -and $deckIds -cnotcontains $game.agentDeck) { $game.agentDeck = '' }
    if (-not $ourCubes.Count -and $game.format -ne 'constructed') { $game.format = 'constructed' }
    # Table options are deliberately reset even when repeating the last game.
    $game | Add-Member -NotePropertyMembers @{ strategy = 'Default'; clock = 0 }
    return $game
}

# This PC's network adapters by their hardware address, as AA-BB-CC-DD-EE-FF, without VPN tunnels and virtual switches.
function Get-MacAddresses {
    $found = @()
    foreach ($nic in [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
        if ($nic.NetworkInterfaceType -notin 'Ethernet', 'Wireless80211', 'GigabitEthernet') { continue }
        if ($nic.Description -match 'Virtual|VPN|TAP|WireGuard|Hyper-V|VMware|Tailscale|ZeroTier|Bluetooth') { continue }
        $bytes = $nic.GetPhysicalAddress().GetAddressBytes()
        if ($bytes.Length -eq 6) { $found += (($bytes | ForEach-Object { $_.ToString('X2') }) -join '-') }
    }
    return @($found | Select-Object -Unique)
}

# hosts.json in the shared folder names the PCs whose helper may give a bug to a fixing agent: { "hosts": [ { "name": "PC", "mac": ["AA-BB-CC-DD-EE-FF"] } ] }.
function Read-KnownHosts([string]$root) {
    if (-not $root) { return @() }
    $path = [IO.Path]::Combine($root, 'hosts.json')
    if (-not (Test-Path -LiteralPath $path)) { return @() }
    try { return @(([IO.File]::ReadAllText($path) | ConvertFrom-Json).hosts | Where-Object { $_ }) } catch { return @() }
}

# A PC is known by an adapter's hardware address. The name is for people.
function Test-KnownHost([string]$root) {
    $mine = @(Get-MacAddresses)
    foreach ($h in (Read-KnownHosts $root)) { foreach ($m in @($h.mac)) { if ($mine -contains ([string]$m).ToUpper().Replace(':', '-')) { return $true } } }
    return $false
}

# Home-network addresses: adapters with an IPv4 gateway, skipping VPN tunnels and virtual switches.
function Get-LanAddresses {
    $found = @()
    foreach ($nic in [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
        if ($nic.OperationalStatus -ne 'Up' -or $nic.NetworkInterfaceType -notin 'Ethernet', 'Wireless80211', 'GigabitEthernet') { continue }
        if ($nic.Description -match 'Virtual|VPN|TAP|WireGuard|Hyper-V|VMware|Tailscale|ZeroTier') { continue }
        $ip = $nic.GetIPProperties()
        if (-not ($ip.GatewayAddresses | Where-Object { $_.Address.AddressFamily -eq 'InterNetwork' })) { continue }
        foreach ($a in $ip.UnicastAddresses) {
            $s = $a.Address.IPAddressToString
            if ($s -match '^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)') { $found += $s }
        }
    }
    return $found
}

function Test-Listening([int]$p) { [bool](Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue) }

function Ask-Number([string]$prompt, [string[]]$items, [int]$default) {
    for ($i = 0; $i -lt $items.Count; $i++) { Say ('  {0,2}  {1}' -f ($i + 1), $items[$i]) }
    while ($true) {
        $answer = (Read-Host "$prompt [$default]").Trim()
        if (-not $answer) { return $default - 1 }
        $n = 0
        if ([int]::TryParse($answer, [ref]$n) -and $n -ge 1 -and $n -le $items.Count) { return $n - 1 }
    }
}

function Ask-YesNo([string]$prompt, [bool]$default) {
    $hint = if ($default) { 'Y/n' } else { 'y/N' }
    while ($true) {
        $answer = (Read-Host "$prompt [$hint]").Trim().ToLower()
        if (-not $answer) { return $default }
        if ($answer -in 'y', 'yes') { return $true }
        if ($answer -in 'n', 'no') { return $false }
    }
}

# Who plays besides the people, the copilot, and whether Forge opens here.
function Describe-Extras($game) {
    $parts = @()
    if ($game.format -ne 'pod') { $parts += if ($game.agentPlays) { "$($game.agent) plays" } else { 'two people play' } }
    $parts += if (-not $game.copilot) { 'no copilot' } else { "a copilot for $($game.copilot) ($(if ($game.copilotKind -eq 'chat') { "$copilotModel, in this window" } else { 'Codex' }))" }
    $parts += if ($game.openForge) { 'Forge opens on this PC' } else { 'Forge does not open on this PC' }
    if ($game.helper) { $parts += 'a helper answers in the chat' }
    $text = $parts -join ', '
    return $text.Substring(0, 1).ToUpper() + $text.Substring(1) + '.'
}

function Describe($game) {
    if ($game.mode -eq 'join') { return "send $($game.agent) to $(if ($game.format -eq 'constructed') { 'Constructed' } else { 'a draft' }) at $($game.address):$($game.port)" }
    $what = switch ($game.format) { 'booster' { 'booster draft, pod of 8' } 'pod' { "booster draft for two people and six $($game.agent) agents, then tables" } default { $game.format } }
    $text = if ($game.format -eq 'constructed') { 'host Constructed' } else { "host $what, $($game.cube)" }
    if ($game.format -eq 'constructed' -and $game.agentPlays -and $game.agentDeck) { $text += ", agent deck $($game.agentDeck)" }
    if ($game.format -ne 'pod') { $text += if ($game.agentPlays) { ", $($game.agent) plays" } else { ', two people' } }
    if ($game.copilot) { $text += ", copilot for $($game.copilot) ($(if ($game.copilotKind -eq 'chat') { "$copilotModel, in this window" } else { 'Codex' }))" }
    if ($game.openForge) { $text += ', Forge opens on this PC' }
    return $text
}

# The first sentence of a two-player draft's rules, from the drafter skill.
function Get-Summary([string]$variant) {
    $file = Join-Path $pkg "skills\forge-drafter\drafts\$variant.md"
    if (-not (Test-Path -LiteralPath $file)) { return '' }
    $line = Get-Content -LiteralPath $file -Encoding UTF8 | Where-Object { $_ -and $_ -notmatch '^#' } | Select-Object -First 1
    return ([string]$line -replace '(?<=\.)\s.*$', '')
}

function Format-Line([int]$number, [string]$name, [string]$summary) { '  {0,4}  {1,-17} {2}' -f $number, $name, $summary }

# Use fixed guidance, never a prompt supplied by a page, chat or saved game.
function Seat-Strategy([string]$style, [int]$number) {
    if (!$style -or $style -ceq 'Default') { return '' }
    if ($style -ceq 'Varied') {
        if ($number -lt 1 -or $number -gt 6) { throw 'Varied strategy needs a pod seat.' }
        $style = @('Aggressive','Patient','Synergy')[($number - 1) % 3]
    }
    $guide = switch -CaseSensitive ($style) {
        'Aggressive' { 'Favor early pressure and efficient attacks. Look for ways to finish the game.' }
        'Patient' { 'Favor efficient trades, defense and card advantage. Plan for a long game.' }
        'Synergy' { 'Favor cards that work together. Sequence plays to make the most of those interactions.' }
        default { throw 'Unknown strategy.' }
    }
    return " Strategy for this seat this game only. $guide Apply it to picks, deck building and play when possible. Adapt to the deck and board. Use only your seat's information, keep private cards out of chat and follow all game rules."
}

function Pick-Clock($game) {
    if (!$game.clock) { return }
    if ($game.mode -ne 'host' -or $game.format -notin 'booster','pod' -or [string]$game.clock -notin '30','60','120') {
        throw 'Pick clocks are for hosted booster drafts only.'
    }
    return '--timer', [string]$game.clock
}

# Which agent takes the seats.
function Ask-Agent($game) {
    if ($roster.Count -lt 2) { return }
    Say "`nWhich agent?"
    $names = @($roster | ForEach-Object { $_.name })
    $game.agent = $names[(Ask-Number 'Number' @($roster | ForEach-Object { '{0,-16} {1}' -f $_.name, $_.model }) ([Array]::IndexOf($names, $game.agent) + 1))]
}

# Deck IDs are the same ones the agent can give forge_lobby_deck. Keep an empty
# choice for players who want the agent to pick its own deck.
function Ask-AgentDeck($game) {
    if ($game.format -ne 'constructed' -or ($game.mode -eq 'host' -and -not $game.agentPlays)) { return }
    if (-not $deckIds.Count) { $game.agentDeck = ''; return }
    while ($true) {
        $default = if ($game.agentDeck) { $game.agentDeck } else { 'agent chooses' }
        $q = (Read-Host "Deck for $($game.agent) - type part of a name, or 0 to let the agent choose [$default]").Trim()
        if (-not $q) { return }
        if ($q -eq '0') { $game.agentDeck = ''; return }
        $found = @($deckIds | Where-Object { $_.IndexOf($q, [StringComparison]::OrdinalIgnoreCase) -ge 0 })
        if (!$found.Count) { Say 'No matching deck. Try another name.'; continue }
        $i = Ask-Number 'Deck' (@('Search again') + $found) 2
        if ($i) { $game.agentDeck = $found[$i - 1]; return }
    }
}

function Ask-Game($last, [string]$forge) {
    $game = New-Game $last
    Say ''
    if ($last) { Say "  Enter  Same as last time: $(Describe $game)" }
    Say '      1  Host a game here'
    Say '      2  Send an agent to a draft on another PC'
    if ($canMove) { Say "      3  Move every PC to today's Forge build$(if ($daily) { ", $daily" })" }
    Say '      4  Send an agent to a Constructed game on another PC'
    Say '      P  Choose on a page in the browser'
    while ($true) {
        $answer = (Read-Host "`nWhich one?").Trim()
        if (-not $answer -and $last) { return $game }
        if ($answer -eq 'p') { return Ask-GamePage $last $forge }
        if ($answer -in '1', '2', '4' -or ($answer -eq '3' -and $canMove)) { break }
    }
    if ($answer -eq '3') { $game.mode = 'move'; return $game }
    if ($answer -in '2', '4') {
        $game.mode = 'join'
        if ($answer -eq '4') { $game.format = 'constructed' }
        elseif ($game.format -eq 'constructed') { $game.format = '1-2-1' }
        do {
            $a = (Read-Host "Address of the host$(if ($game.address) { " [$($game.address)]" })").Trim()
            if ($a) { $game.address = $a }
        } until ($game.address)
        while ($true) {
            $p = (Read-Host "Port [$($game.port)]").Trim()
            $n = 0
            if (-not $p) { break }
            if ([int]::TryParse($p, [ref]$n) -and $n -ge 1 -and $n -le 65535) { $game.port = $n; break }
        }
        Ask-Agent $game
        Ask-AgentDeck $game
        return $game
    }
    $game.mode = 'host'
    $formats = @($PACKS) + @($TABLES) + 'booster', 'pod', 'constructed'
    Say "`nWhat to play?"
    Say '  For two players, drafted in Forge:'
    foreach ($f in $PACKS) { Say (Format-Line ([Array]::IndexOf($formats, $f) + 1) $f (Get-Summary $f)) }
    Say '  For two players, drafted on a web page. The lobby chat gives each player the address:'
    foreach ($f in $TABLES) { Say (Format-Line ([Array]::IndexOf($formats, $f) + 1) $f (Get-Summary $f)) }
    Say '  Booster draft in a pod of 8:'
    Say (Format-Line ($formats.Count - 2) 'booster' 'Forge drafts the empty seats.')
    Say (Format-Line ($formats.Count - 1) 'pod' 'Two people and six agents, then matches of two at tables.')
    Say '  Play with existing decks:'
    Say (Format-Line $formats.Count 'Constructed' 'Each player chooses a legal deck before readying.')
    $default = [Array]::IndexOf($formats, $game.format) + 1
    while ($true) {
        $answer = (Read-Host "Number [$default]").Trim()
        $n = 0
        if (-not $answer) { break }
        if ([int]::TryParse($answer, [ref]$n) -and $n -ge 1 -and $n -le $formats.Count) { $game.format = $formats[$n - 1]; break }
    }
    if ($game.format -ne 'constructed') {
        if (-not $ourCubes.Count) { throw 'A draft needs an installed cube. Choose Constructed to play with existing decks.' }
        # The listed cubes are the ones in the shared folder. Forge's own cubes can be named.
        $cubes = @($ourCubes)
        if ($cubes -notcontains $game.cube) { $cubes += $game.cube }
        Say "`nWhich cube? Or type the name of another cube in Forge."
        for ($i = 0; $i -lt $cubes.Count; $i++) { Say ('  {0,2}  {1}' -f ($i + 1), $cubes[$i]) }
        while ($true) {
            $answer = (Read-Host "Number or name [$([Array]::IndexOf($cubes, $game.cube) + 1)]").Trim()
            $n = 0
            if (-not $answer) { break }
            if ([int]::TryParse($answer, [ref]$n) -and $n -ge 1 -and $n -le $cubes.Count) { $game.cube = $cubes[$n - 1]; break }
            if (Test-Path -LiteralPath (Join-Path $forge "res\draft\$answer.draft")) { $game.cube = $answer; break }
            Say "Forge has no cube named $answer." 'Yellow'
        }
    }
    # The rest keeps its last answers unless asked for.
    Say "`n$(Describe-Extras $game)"
    if (-not (Ask-YesNo 'Change any of that?' $false)) { Ask-AgentDeck $game; return $game }
    if ($game.format -ne 'pod') { $game.agentPlays = Ask-YesNo "`nShould an agent play?" ([bool]$game.agentPlays) }
    if ($game.format -eq 'pod' -or $game.agentPlays) {
        Ask-Agent $game
        $styles = @('Default','Aggressive','Patient','Synergy')
        if ($game.format -eq 'pod') { $styles += 'Varied' }
        $game.strategy = $styles[(Ask-Number 'Strategy for this game only' $styles 1)]
    }
    if ($game.format -in 'booster','pod') {
        $game.clock = @(0,30,60,120)[(Ask-Number 'Pick clock for everyone (Forge takes the first card on timeout)' @('Off','30 seconds','60 seconds','120 seconds') 1)]
    }
    Ask-AgentDeck $game
    $c = (Read-Host "Lobby name of a player who wants a copilot, or - for none [$(if ($game.copilot) { $game.copilot } else { 'none' })]").Trim()
    if ($c -eq '-') { $game.copilot = '' } elseif ($c) { $game.copilot = $c }
    if ($game.copilot) {
        while ($true) {
            $k = (Read-Host "Copilot: C for Codex on this PC, W for $copilotModel in this window, paid per question [$(if ($game.copilotKind -eq 'chat') { 'W' } else { 'C' })]").Trim().ToLower()
            if (-not $k) { break }
            if ($k -eq 'c') { $game.copilotKind = 'codex'; break }
            if ($k -eq 'w') { $game.copilotKind = 'chat'; break }
        }
    }
    $game.openForge = Ask-YesNo 'Open Forge on this PC to play here too?' ([bool]$game.openForge)
    $game.helper = Ask-YesNo 'Have a helper answer players who start a chat line with "help"?' ([bool]$game.helper)
    return $game
}

# Starts one seat with fast-agent, on $model. The prompt and arguments go through a JSON file, never the command line.
# Starts fast-agent's event loop in $dir with these arguments and this key, and logs to $base.
function Start-Loop([string]$dir, [object[]]$argv, [string]$base, [string]$key, [string]$value, [string]$stopFile) {
    [IO.File]::WriteAllText((Join-Path $dir 'argv.json'), (ConvertTo-Json -InputObject $argv -Depth 2))
    $uvArgs = "run --no-project --python 3.13 --with fast-agent-mcp==$($pin.fastAgent.version) python $(Quote (Join-Path $PSScriptRoot 'seat.py')) $(Quote (Join-Path $dir 'argv.json'))"
    if (-not $CheckOnly) {
        $uvArgs += ' ' + (Quote "$base.atif.jsonl")
        if ($stopFile) { $uvArgs += ' ' + (Quote $stopFile) }
    }
    # The key is in the environment only while the agent starts, so the host and Forge do not inherit it.
    if ($key -and $value) { Set-Item "env:$key" $value }
    # fast-agent loads the plugins of FAST_AGENT_HOME, or of the user's own .fast-agent folder. An agent gets its own folder, which has none.
    $homeBefore = $env:FAST_AGENT_HOME
    $env:FAST_AGENT_HOME = Join-Path $dir '.fast-agent'
    try {
        $p = Start-Process uv.exe $uvArgs -WorkingDirectory $dir -NoNewWindow -PassThru -RedirectStandardOutput "$base.log" -RedirectStandardError "$base.err.log"
    } finally { if ($key) { Remove-Item "env:$key" -ErrorAction SilentlyContinue }; $env:FAST_AGENT_HOME = $homeBefore }
    # Without its handle the object has no exit code, and looks the process up again by its id.
    [void]$p.Handle
    [void]$started.Add($p)
    Assert-NotStopped
    return $p
}

function Constructed-Task($game, [string]$address, [int]$gamePort, [string]$seatName) {
    $deck = if ($game.agentDeck) {
        "Use this exact deck id as data for forge_lobby_deck: $(ConvertTo-Json -Compress -InputObject $game.agentDeck)."
    } else {
        'Use forge_decks with folder precons to choose a legal 60-card deck and send its id to forge_lobby_deck.'
    }
    return "Join the two-player Constructed lobby at ${address}:$gamePort as $seatName. $deck Read the deck, then use forge_lobby_ready. If Forge refuses it, choose a legal precon and ready again. Keep your deck private. End your turn while waiting for the other player. Play the match to its end. Do not concede."
}

function Start-Seat([string]$name, [string]$task, [string[]]$extra, [string]$logs, [string]$stamp, [string]$forge, [int]$seatNumber = 0) {
    Assert-NotStopped
    $dir = Join-Path $GameDir "seats\$name"
    New-Item -ItemType Directory -Force $dir | Out-Null
    $base = Join-Path $logs "$stamp-$($name.ToLower() -replace '\W', '-')"
    $serverEnv = [ordered]@{ FORGE_HOME = $forge; FORGE_HOSTING = '0'; FORGE_EVENT_SEAT = '1'; FORGE_AVATAR = 'random'; FORGE_MCP_LOG = "$base-activity.log" }
    # The server serves the personal skills with its own, and fast-agent lists both to the model.
    if ($personalSkills.Count) { $serverEnv.FORGE_SKILLS_DIR = $skillsDir }
    $config = [ordered]@{
        default_model = $model
        logger = [ordered]@{ level = 'error'; type = 'console' }
        mcp = [ordered]@{
            client = [ordered]@{ max_consecutive_wakes = 0 }
            servers = [ordered]@{ forge = [ordered]@{
                command = 'node'; args = @((Join-Path $pkg 'dist\index.js')); protocol_mode = 'modern'
                env = $serverEnv
                events = @([ordered]@{ name = 'forge.your_move'; wake = $true }, [ordered]@{ name = 'forge.chat'; wake = $true })
            } }
        }
    }
    # JSON is YAML.
    [IO.File]::WriteAllText((Join-Path $dir 'fastagent.config.yaml'), ($config | ConvertTo-Json -Depth 8))
    $constructed = $game.format -eq 'constructed'
    $skill = if ($constructed) { 'forge-player' } else { 'forge-drafter' }
    $player = if ($constructed) { '' } else { [IO.File]::ReadAllText((Join-Path $pkg 'skills\forge-player\SKILL.md')) }
    $argv = @($eventLoop, '--config', (Join-Path $dir 'fastagent.config.yaml'), '--model', $model, '--server', 'forge',
        '--skill', "skill://forge/$skill/SKILL.md",
        '--wake-prompt', 'This seat already receives move and chat events. Act on the newest state if asked. When waiting, end your turn immediately. Do not poll.',
        '--usage', "$base.usage.json") + $extra
    $mine = if ($personalSkills.Count) { " The owner of this PC added skills of their own to the forge server: $($personalSkills -join ', '). Before you draft or play, read each one whose description fits." } else { '' }
    $task += Seat-Strategy $game.strategy $seatNumber
    # A check sends no opening prompt, so the model is never called.
    if (-not $CheckOnly) { $argv += '--start', "$player`n`n$task This seat is already subscribed to forge.your_move and forge.chat. When waiting, end your turn immediately. Never probe or poll for changes. The forge-player skill is above, so you do not need to load it.$mine", '--export', "$base.jsonl" }
    return Start-Loop $dir $argv $base $keyName $seatKey
}

$HELPER_PROMPT = 'A player asked for help in the Forge chat. Read the chat with forge_helper_chat and find the newest line that begins with "help" and that you have not answered. ' +
    'Find the cause with forge_helper_logs: host.log.err has the host''s own lines, such as a deck it refused and why, and host.log has who joined and left. ' +
    'Answer that player with forge_helper_say and their name in `to`, in one or two short lines: what happened, and what to do next. ' +
    'If the logs do not show the cause, say so and say what you read. Never say what cards another player holds, drafted or plans. Then end your turn.'
$REPORT_PROMPT = ' For a feature idea, show the local syntax "request: launcher Remember my last decks" and never file it as a bug. After you have answered: if the cause looks like a fault in the host, the server, the launcher or the draft''s web page, and not the player''s own mistake, a rule of the game or Forge''s own app, write it down with forge_helper_report. That tool tells the players what happens next.'

# The helper answers players who start a chat line with "help". It reads the host's chat and this game's logs through the server's helper mode, and has no seat.
function Start-Helper([string]$logs, [string]$stamp, [string]$stopFile) {
    Assert-NotStopped
    $dir = Join-Path $GameDir 'seats\Helper'
    New-Item -ItemType Directory -Force $dir | Out-Null
    $base = Join-Path $logs "$stamp-helper"
    $config = [ordered]@{
        default_model = $helperModel
        logger = [ordered]@{ level = 'error'; type = 'console' }
        mcp = [ordered]@{
            client = [ordered]@{ max_consecutive_wakes = 0 }
            servers = [ordered]@{ forge = [ordered]@{
                command = 'node'; args = @((Join-Path $pkg 'dist\index.js'), 'helper'); protocol_mode = 'modern'
                env = [ordered]@{ FORGE_HELPER_SESSION = $helperSession; FORGE_HELPER_LOGS = (Join-Path $logs "$stamp-"); FORGE_HELPER_REPORTS = $reportsDir; FORGE_HELPER_FIXES = $(if ($fixOn) { '1' } else { '0' }); FORGE_MCP_LOG = "$base-activity.log" }
                events = @(, [ordered]@{ name = 'forge.help'; wake = $true })
            } }
        }
    }
    [IO.File]::WriteAllText((Join-Path $dir 'fastagent.config.yaml'), ($config | ConvertTo-Json -Depth 8))
    # Each question starts from an empty conversation, so a long evening costs no more per question than a short one.
    $argv = @($eventLoop, '--config', (Join-Path $dir 'fastagent.config.yaml'), '--model', $helperModel, '--server', 'forge', '--fresh', '--wake-prompt', ($HELPER_PROMPT + $REPORT_PROMPT), '--usage', "$base.usage.json")
    # A check stops before the first wake-up, so the model is never called.
    if ($CheckOnly) { $argv += '--stop-on', 'kind=none', '--stop-count', '0' }
    return Start-Loop $dir $argv $base $helperKeyName $helperKey $stopFile
}

# Waits for $proc to end. With the copilot chat it runs in this window meanwhile, and closing it ends the game.
function Wait-Game($proc) {
    if (-not $chatCopilot) { $proc.WaitForExit(); return }
    Assert-NotStopped
    $env:FORGE_COPILOT_SESSION = $copilotSession
    $env:ANTHROPIC_API_KEY = $chatKey
    $env:FORGE_COPILOT_MODEL = $copilotModel
    $chatArgs = @((Join-Path $pkg 'dist\index.js'), 'copilot-chat')
    if ($variant) { $chatArgs += '--variant', $variant }
    $ErrorActionPreference = 'Continue'
    # Stop on the page ends this node as well: it is the launcher's only direct node child.
    & node.exe @chatArgs
    $ErrorActionPreference = 'Stop'
    $env:ANTHROPIC_API_KEY = $null
}

# After a seat has ended with a problem: the end of its log, and where a key the provider refused comes from.
function Say-SeatProblem($seat, [string]$log) {
    if (-not $seat.ExitCode -or ($web -and $web.stopped)) { return }
    Say "`n$seatName stopped with a problem. Its log ends:" 'Yellow'
    Say-Tail $log 3
    if ($keyName -and (Select-String -LiteralPath $log -Pattern 'Error code: 40[13]' -Quiet)) {
        $source = Get-KeySource $settings $keyName
        $again = if (-not [Environment]::GetEnvironmentVariable($keyName) -and $source -and $source.dpapi) { ' Delete that file and start again to give another one.' } else { '' }
        Say "The provider refused the key. $(Describe-Key $settings $keyName).$again" 'Yellow'
    }
}

# Each game gets a private review. Diagnostics must never prevent play or change the game's exit status.
function Invoke-GameReview([string]$mode) {
    $ErrorActionPreference = 'Continue'
    try {
        $params = @((Join-Path $pkg 'dist\postgame-cli.js'), $mode, $logs, $stamp)
        if ($mode -eq 'begin') { $params += [string]$PID }
        $lines = @(& node.exe @params 2>$null)
        if ($web -and $mode -eq 'finish' -and $lines.Count -gt 1 -and -not $LASTEXITCODE) {
            # Keep the path in the log. The current game's summary gets a separate panel above it.
            Say $lines[0]
            $summary = [string[]]$lines[1..($lines.Count - 1)]
            $web.review = ConvertTo-Json -InputObject $summary -Compress
            $summary | ForEach-Object { Write-Host $_ }
        } else { $lines | ForEach-Object { Say ([string]$_) } }
        if ($LASTEXITCODE) { Say "Game review $mode failed. The logs are still in $logs." 'Yellow' }
    } catch { Say "Game review $mode failed. The logs are still in $logs." 'Yellow' }
}

$reviewGame = $false
$exitCode = 0
$helper = $null
$helperStop = $null
$moved = $false
try {
    $settings = Read-Settings
    $read = Read-Agents
    $roster = @($read.agents); $copilotModel = $read.copilotModel; $helperModel = $read.helperModel; $fixModel = $read.fixModel; $fixMode = $read.fixMode; $agentKeys = $read.keys
    foreach ($problem in $read.problems) { Say $problem 'Yellow' }
    if ($AddHost) {
        if (-not $PinRoot -or -not (Test-Path -LiteralPath $PinRoot)) { throw 'Adding this PC to the known hosts needs the shared folder. Start "Forge game.cmd" in the shared folder with -AddHost.' }
        $mine = @(Get-MacAddresses)
        if (-not $mine.Count) { throw 'This PC has no network adapter with a hardware address.' }
        $hosts = @(Read-KnownHosts $PinRoot | Where-Object { $_.name -ne $env:COMPUTERNAME }) + (New-Object PSObject -Property ([ordered]@{ name = $env:COMPUTERNAME; mac = $mine }))
        [IO.File]::WriteAllText(([IO.Path]::Combine($PinRoot, 'hosts.json')), (ConvertTo-Json -InputObject ([ordered]@{ hosts = $hosts }) -Depth 4))
        Say "$env:COMPUTERNAME is now a known host, by $($mine -join ' and '). Its helper may give a bug to a fixing agent."
        return
    }
    if ($Agents) {
        Say "Agents the launcher offers. Each takes a seat with fast-agent.$(if (Test-Path -LiteralPath $agentsPath) { " With the ones in ${agentsPath}:" } else { " There is no $agentsPath yet, so only the two that are built in:" })"
        foreach ($a in $roster) { Say ('  {0,-16} {1}   {2}' -f $a.name, $a.model, (Describe-Key $settings (Get-KeyName $a.model))) }
        Say "Copilot in the launcher window: $copilotModel   $(Describe-Key $settings 'ANTHROPIC_API_KEY')"
        $known = Test-KnownHost $PinRoot
        Say "This PC: $env:COMPUTERNAME, $(@(Get-MacAddresses) -join ' and '). $(if ($known) { "A known host: a bug the helper writes down goes to a fixing agent, $fixModel, mode $fixMode." } elseif ($PinRoot) { 'Not a known host, so nothing here fixes code. Start "Forge game.cmd" with -AddHost to make it one.' } else { 'The shared folder was not named, so the known hosts were not read.' })"
        Say "Helper in the chat: $helperModel   $(if (Test-Key $settings (Get-KeyName $helperModel)) { Describe-Key $settings (Get-KeyName $helperModel) } else { "$(Get-KeyName $helperModel) is not set yet. A game is hosted without a helper until it is." })"
        $personal = Read-PersonalSkills
        if (-not $personal.there) { Say "Personal skills for the seats: none. There is no $skillsDir folder." }
        elseif ($personal.problem) { Say "Personal skills for the seats: $($personal.problem)" 'Yellow' }
        elseif ($personal.names.Count) { Say "Personal skills for the seats, from ${skillsDir}: $($personal.names -join ', ')" }
        else { Say "Personal skills for the seats: none in $skillsDir. A skill is a folder there with a SKILL.md in it." }
        foreach ($note in $personal.notes) { Say "  $note" 'Yellow' }
        if ($read.problems.Count) { exit 1 }
        return
    }
    if ($Agent -and @($roster | ForEach-Object { $_.name }) -notcontains $Agent) { throw "No agent named $Agent. The launcher offers: $(@($roster | ForEach-Object { $_.name }) -join ', ')." }
    $pin = Read-Pin $PinRoot $GameDir
    if ($pin.offline -and $PinRoot) { Say "The shared folder '$PinRoot' cannot be reached. Using the pin saved here, Forge $($pin.forge)." 'Yellow' }
    if ($pin.offline -and -not $PinRoot) { Say "This PC does not know where the shared folder is, so it uses the pin saved here, Forge $($pin.forge). Start `"Forge game.cmd`" in the shared folder once to follow it again." 'Yellow' }
    if ($pin.server -ne $package.version) { Say "pin.json names forge-mcp-server $($pin.server), and this launcher is $($package.version). The game uses $($package.version)." 'Yellow' }
    $bridgeJar = Join-Path $pkg "bridge\forge-agent-bridge-$($package.forgeAgentBridge.version)-forge-$($package.forgeAgentBridge.forge).jar"
    if (-not (Test-Path -LiteralPath $bridgeJar)) { throw "Missing the bridge jar $bridgeJar" }
    if ((Get-Sha256 $bridgeJar) -ne $package.forgeAgentBridge.sha256) { throw "$bridgeJar does not match the sha256 in package.json." }

    $java = (Get-Command java.exe -ErrorAction SilentlyContinue).Source
    if (-not $java) { $java = @(Get-ChildItem 'C:\Program Files\Eclipse Adoptium\*\bin\java.exe' -ErrorAction SilentlyContinue | Sort-Object { $_.VersionInfo.ProductMajorPart } -Descending | ForEach-Object FullName)[0] }
    if (-not $java) { throw 'Java is not installed. Forge needs Java 17 or newer.' }
    if ((Get-Item $java).VersionInfo.ProductMajorPart -lt 17) { throw "Java here is older than 17 ($java). Forge needs 17 or newer." }

    $forge = Install-Forge $pin $PinRoot $GameDir
    $forgeJar = @(Get-ChildItem -LiteralPath $forge -Filter 'forge-gui-desktop-*-jar-with-dependencies.jar' | ForEach-Object FullName)[0]
    if (-not $forgeJar) { throw "No Forge desktop jar in $forge" }

    if (-not $NoInstall) {
        # The launcher of this version for next time, and the shortcut to it.
        foreach ($f in 'Forge game.cmd', 'bootstrap.ps1', 'pin.psm1') {
            $from = Join-Path $PSScriptRoot $f; $to = Join-Path $GameDir $f
            if (-not (Test-Path -LiteralPath $to) -or (Get-Sha256 $from) -ne (Get-Sha256 $to)) { Copy-Item -LiteralPath $from $to -Force }
        }
        if ($PinRoot -and $PinRoot.TrimEnd('\') -ne $GameDir.TrimEnd('\')) { [IO.File]::WriteAllText((Join-Path $GameDir 'pin-root.txt'), $PinRoot) }
        $lnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Forge game.lnk'
        if (-not (Test-Path -LiteralPath $lnk)) {
            $s = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
            $s.TargetPath = Join-Path $GameDir 'Forge game.cmd'; $s.WorkingDirectory = $GameDir; $s.Save()
            Say 'Put a "Forge game" shortcut on the desktop. Use it next time.' 'Green'
        }
        # An earlier launcher made a second shortcut for the page, which "Forge game" opens now.
        $lnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Forge game page.lnk'
        if (Test-Path -LiteralPath $lnk) {
            $s = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
            if ($s.TargetPath -eq (Join-Path $GameDir 'Forge game.cmd') -and $s.Arguments -eq '-Page') { Remove-Item -LiteralPath $lnk -Force }
        }
    }

    if (-not $pin.offline) {
        # Each Forge build is about 470 MB. The pinned one and the one before it stay.
        $gone = @(Remove-OldInstalls $GameDir 'forge' @($pin.forge)) + @(Remove-OldInstalls $GameDir 'server' @($pin.server, $package.version, (Split-Path (Split-Path (Split-Path (Split-Path $pkg))) -Leaf)))
        if ($gone.Count) { Say "Removed from this PC, since the pin has moved on: $($gone -join ', ')." }
    }

    $ourCubes = @()
    $saved = Join-Path $GameDir 'our-cubes.txt'
    if ($PinRoot -and (Test-Path -LiteralPath ([IO.Path]::Combine($PinRoot, 'res\draft')))) {
        $ourCubes = @(Get-ChildItem -LiteralPath ([IO.Path]::Combine($PinRoot, 'res\draft')) -Filter *.draft | ForEach-Object { $_.BaseName } | Sort-Object)
        [IO.File]::WriteAllLines($saved, [string[]]$ourCubes)
    } elseif (Test-Path -LiteralPath $saved) { $ourCubes = @([IO.File]::ReadAllLines($saved) | Where-Object { $_ }) }
    # With no cubes in the shared folder, the first one Forge ships with.
    if (-not $ourCubes.Count -and (Test-Path -LiteralPath (Join-Path $forge 'res\draft'))) { $ourCubes = @(Get-ChildItem -LiteralPath (Join-Path $forge 'res\draft') -Filter *.draft | ForEach-Object { $_.BaseName } | Sort-Object | Select-Object -First 1) }
    $deckIds = @()
    if (-not $CheckOnly) {
        try {
            $catalog = & node.exe (Join-Path $pkg 'dist\launcher-decks.js') $forge
            if ($LASTEXITCODE) { throw 'Could not list agent decks.' }
            $deckIds = @((ConvertFrom-Json -InputObject $catalog).ids)
        } catch { Say "Agent deck list unavailable. The agent can choose in Forge. $_" 'Yellow' }
    } elseif (-not $ourCubes.Count) { throw "No cubes in $forge\res\draft" }
    Say "`nForge $($pin.forge), forge-mcp-server $($package.version)." 'Cyan'
    # Forge's newest daily, which a phone that updated today is on.
    $canMove = -not $CheckOnly -and $PinRoot -and -not $pin.offline -and $pin.forge -match '-SNAPSHOT-'
    $daily = ''
    if ($canMove) {
        try {
            [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
            # GitHub serves the file as bytes.
            $content = (Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 'https://github.com/Card-Forge/forge/releases/download/daily-snapshots/version.txt').Content
            $daily = $(if ($content -is [byte[]]) { [Text.Encoding]::ASCII.GetString($content) } else { [string]$content }).Trim()
            if ($daily -notmatch '^[0-9.]+-SNAPSHOT-[0-9.]+$') { $daily = '' }
        } catch { $daily = '' }
    }
    if ($daily -and $daily -ne $pin.forge) {
        Say "Forge's daily is now $daily. A phone or tablet that took today's update is on it. Every player needs the same build, so choose 3 to move every PC to it." 'Yellow'
    } else {
        Say 'Every player needs this Forge build. A phone or tablet gets it with Update Now on the day the pin moves. After that, press Update Later.'
    }
    if ($CheckOnly) {
        $game = New-Object PSObject -Property @{ mode = 'host'; format = '1-2-1'; cube = $ourCubes[0]; agentPlays = $true; agent = $(if ($Agent) { $Agent } else { $roster[0].name }); copilot = 'Tester'; openForge = $false; helper = $true }
        $Port = 36753
        $copilotSession = Join-Path $GameDir 'check-copilot.json'
        $helperSession = Join-Path $GameDir 'check-helper.json'
    } else {
        $game = $null
        if (-not $Typed) {
            try { $game = Ask-GamePage $settings.last $forge }
            catch {
                if ($web) { try { $web.listener.Stop() } catch { } }
                $web = $null
                Say "The page did not open: $($_.Exception.Message) The questions are in this window." 'Yellow'
            }
        }
        if (-not $game) { $game = Ask-Game $settings.last $forge }
        if ($game.mode -eq 'quit') { return }
        if ($game.mode -eq 'move') {
            Set-PagePhase 'moving'
            $ErrorActionPreference = 'Continue'
            $moveArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $PSScriptRoot 'move.ps1'), '-PinRoot', $PinRoot, '-Server', 'auto', '-GameDir', $GameDir)
            # With the page open, the move's lines go to it as well.
            if ($web) { & powershell.exe @moveArgs 2>&1 | ForEach-Object { Say ([string]$_) } } else { & powershell.exe @moveArgs }
            $code = $LASTEXITCODE; $ErrorActionPreference = 'Stop'
            if ($code) { throw 'The pin was not moved.' }
            Say "`nStart Forge game again to play on the new build. Other PCs get it the next time they start." 'Green'
            $moved = $true
            return
        }
        Set-Setting $settings 'last' ($game | Select-Object -Property * -ExcludeProperty clock,strategy)
        Save-Settings $settings
        Set-PagePhase 'starting'
    }

    $logs = if ($settings.logs) { $settings.logs } else { Join-Path $GameDir 'logs' }
    New-Item -ItemType Directory -Force $logs | Out-Null
    # ATIF creates new files exclusively. A quick restart needs a new prefix.
    $stamp = Get-Date -Format 'yyyy-MM-dd_HHmmssfff'
    $needsSeat = $game.mode -eq 'join' -or $game.format -eq 'pod' -or $game.agentPlays
    $chatCopilot = $game.mode -eq 'host' -and $game.copilot -and $game.copilotKind -eq 'chat'
    $seatName = $game.agent
    $seatLog = $seatName.ToLower() -replace '\W', '-'
    # The helper is left out when what it needs is missing: a hosted game does not wait on it.
    $helperOn = $game.mode -eq 'host' -and $game.helper
    $helperKeyName = Get-KeyName $helperModel
    if ($helperOn -and -not (Get-Command uv.exe -ErrorAction SilentlyContinue)) {
        if (-not $needsSeat) { Say 'No helper in the chat: it needs uv. Install it with: winget install astral-sh.uv' 'Yellow' }
        $helperOn = $false
    }
    if ($helperOn -and -not $CheckOnly -and -not (Test-Key $settings $helperKeyName) -and $helperKeyName -ne $(if ($needsSeat) { Get-KeyName @($roster | Where-Object { $_.name -eq $seatName })[0].model })) {
        Say "No helper in the chat: $helperModel needs $helperKeyName, which this PC does not have yet." 'Yellow'
        $helperOn = $false
    }
    # A known host's helper gives a bug it writes down to a fixing agent. What that needs is checked here, and said when it is missing.
    $fixOn = $false
    $fixKeyName = Get-KeyName $fixModel
    if ($helperOn -and -not $CheckOnly -and $fixMode -ne 'off' -and (Test-KnownHost $PinRoot)) {
        $missing = @('git.exe', 'gh.exe') | Where-Object { -not (Get-Command $_ -ErrorAction SilentlyContinue) }
        $ErrorActionPreference = 'Continue'
        if (-not $missing) { & gh.exe auth status 2>&1 | Out-Null; if ($LASTEXITCODE) { $missing = @('a GitHub sign-in (gh auth login)') } }
        $ErrorActionPreference = 'Stop'
        if (-not $missing -and -not (Test-Key $settings $fixKeyName) -and $fixKeyName -ne $helperKeyName) { $missing = @("$fixKeyName for $fixModel") }
        if ($missing) { Say "This PC is a known host, but nothing here fixes code: it lacks $($missing -join ' and ')." 'Yellow' } else { $fixOn = $true }
    }
    if ($needsSeat -or $helperOn) {
        if (-not (Get-Command uv.exe -ErrorAction SilentlyContinue)) { throw 'An agent''s seat needs uv. Install it with: winget install astral-sh.uv' }
        $eventLoop = Get-EventLoop $pin $GameDir
        $env:PYTHONUTF8 = '1'
    }
    if ($needsSeat) {
        $model = @($roster | Where-Object { $_.name -eq $seatName })[0].model
        $keyName = Get-KeyName $model
        $seatKey = if (-not $keyName) { '' } elseif ($CheckOnly) { 'not-used-in-a-check' } else { Get-Key $settings $keyName $seatName }
        Assert-NotStopped
        Say "$seatName plays on $model, with fast-agent $($pin.fastAgent.version)."
        $personal = Read-PersonalSkills
        $personalSkills = @($personal.names)
        $leftOut = if ($personal.notes.Count) { ' Some were left out, and play.ps1 -Agents says why.' } else { '' }
        if ($personalSkills.Count) { Say "Personal skills for $(if ($game.format -eq 'pod') { 'the seats' } else { $seatName }), from ${skillsDir}: $($personalSkills -join ', ').$leftOut" }
        elseif ($personal.problem) { Say $personal.problem 'Yellow' }
        elseif ($leftOut) { Say "No personal skills from $skillsDir.$leftOut" 'Yellow' }
    }
    if ($helperOn) {
        $helperKey = if (-not $helperKeyName) { '' } elseif ($CheckOnly) { 'not-used-in-a-check' } elseif ($needsSeat -and $helperKeyName -eq $keyName) { $seatKey } else { Get-Key $settings $helperKeyName 'The helper' }
        Assert-NotStopped
    }
    if ($chatCopilot) {
        $chatKey = if ($CheckOnly) { 'not-used-in-a-check' } else { Get-Key $settings 'ANTHROPIC_API_KEY' 'The copilot' }
        if (-not $chatKey) { throw 'The copilot in this window needs ANTHROPIC_API_KEY.' }
        Assert-NotStopped
    }
    $variant = if ($PACKS -contains $game.format -or $TABLES -contains $game.format) { $game.format } else { '' }
    $rules = ''
    if ($variant) {
        $module = 'file:///' + ((Join-Path $pkg 'dist\draft-rules.js') -replace '\\', '/' -replace ' ', '%20')
        $ErrorActionPreference = 'Continue'
        $rules = (& node.exe -e 'import(process.argv[1]).then(m => console.log(m.draftRules(process.argv[2])))' $module $variant 2>$null | Out-String).Trim()
        $ErrorActionPreference = 'Stop'
        if (-not $rules) { Say "The rules of $variant could not be read from this package, so the lobby and the agent are not told them." 'Yellow' }
    }

    if ($game.mode -eq 'join') {
        $address = $game.address; $gamePort = [int]$game.port
        Say "`nLooking for the host at ${address}, port $gamePort..."
        $found = $false
        for ($i = 0; $i -lt 60 -and -not $found; $i++) {
            Assert-NotStopped
            $c = New-Object Net.Sockets.TcpClient
            try { $found = $c.ConnectAsync($address, $gamePort).Wait(2000) -and $c.Connected } catch { } finally { $c.Dispose() }
            if (-not $found) { if ($i -eq 0) { Say 'Nothing answers yet. Start the host there. This keeps looking for a few minutes.' }; Start-Sleep 2 }
        }
        if (-not $found) { throw "No answer from $address, port $gamePort. Is the host window at READY, and does its firewall allow Java?" }
        $task = if ($game.format -eq 'constructed') { Constructed-Task $game $address $gamePort $seatName }
        else { "Join the Forge lobby at ${address}:$gamePort as $seatName and ready up. The host runs a draft there. The other player is a person, who may join after you and may take a while on a pick or a turn, so end your turn and wait for the next event. Draft, build your deck from the pool, ready again, and play the match to its end. Do not concede." }
        $reviewGame = -not $CheckOnly
        if ($reviewGame) { Invoke-GameReview 'begin' }
        $seat = Start-Seat $seatName $task @('--stop-on', 'kind=game_over', '--max-turns', '600', '--finish', 'The match is over. Say good game in chat, then leave the lobby with forge_disconnect.') $logs $stamp $forge
        Set-PagePhase 'sent'
        Say "`n$seatName is taking its seat. Leave this window open until the match is over. Close it to take $seatName out.`nLogs: $(Join-Path $logs "$stamp-$seatLog.*")"
        $seat.WaitForExit()
        Say-SeatProblem $seat (Join-Path $logs "$stamp-$seatLog.log")
        Say "`n$seatName has left."
        return
    }

    # Host here.
    $gamePort = $Port
    if (Test-Listening $gamePort) { throw "Port $gamePort is in use. Close the other Forge host first." }
    $seats = 2
    $event = @('--draft', '--cube', $game.cube)
    switch ($game.format) {
        'constructed' { $event = @() }
        'booster' { $event += '--pod', '8' }
        'pod' {
            $seats = 8; $event += '--pod', '8', '--tables', '4'
            foreach ($t in 10..13) { if (Test-Listening ($gamePort + $t)) { throw "Port $($gamePort + $t) is in use, and a table needs it. Close what uses it first." } }
        }
        default {
            $event += '--variant', $variant; if ($rules) { $event += '--rules', $rules }
            # A phone drops Forge's connection while its browser is in front. Ten minutes to open Forge again when the draft ends.
            if ($TABLES -contains $variant) { $event += '--grace', '600' }
        }
    }
    $event += @(Pick-Clock $game)
    $hostArgs = @('-Djava.awt.headless=true', '-Dforge.agent.promptTiming=true', '-Dfile.encoding=UTF-8', '-Dio.netty.tryReflectionSetAccessible=true', '-Xmx2048m',
        '-cp', "$bridgeJar;$forgeJar", 'forge.agent.MatchHost', '--port', "$gamePort", '--seats', "$seats", '--games', '1') + $event
    if ($game.copilot) { $hostArgs += '--copilot', $game.copilot, '--copilot-session', $copilotSession }
    if ($helperOn) { $hostArgs += '--helper-session', $helperSession }
    $hostArgs += '--exit-with-parent'
    $hostLog = Join-Path $logs "$stamp-host.log"
    $reviewGame = -not $CheckOnly
    if ($reviewGame) { Invoke-GameReview 'begin' }
    $server = Start-Process $java (($hostArgs | ForEach-Object { Quote $_ }) -join ' ') -WorkingDirectory $forge -NoNewWindow -PassThru -RedirectStandardOutput $hostLog -RedirectStandardError "$hostLog.err"
    [void]$server.Handle
    [void]$started.Add($server)
    Say "`nStarting the host. Loading cards takes about 40 seconds. If Windows asks about Java, allow it on private networks."
    $waited = 0
    while (-not (Select-String -LiteralPath $hostLog -Pattern '^MATCH_HOST_READY' -Quiet)) {
        Assert-NotStopped
        if ($server.HasExited) { Say-Tail "$hostLog.err", $hostLog 8; throw "The host stopped. Its log: $hostLog" }
        # A bridge up to 0.1.12-rc.4 stays up with no ready line when the Forge build lacks something it calls.
        if (++$waited -gt 300) { Say-Tail "$hostLog.err", $hostLog 8; throw "The host is not ready after five minutes. Its log: $hostLog" }
        Start-Sleep 1
    }
    $lan = @(Get-LanAddresses)
    $where = if ($lan.Count) { $lan -join ' or ' } else { 'this PC''s address' }
    $Host.UI.RawUI.WindowTitle = "Forge game | join $(if ($lan.Count) { $lan[0] } else { '127.0.0.1' }):$gamePort | keep open"
    Set-PagePhase 'ready'
    Say "`nREADY: $(Describe $game)." 'Green'
    Say "Forge $($pin.forge). In Forge: Online Multiplayer, Join, address $where, port $gamePort. On this PC: 127.0.0.1. $(if ($game.format -eq 'constructed') { 'Choose your Constructed deck in the lobby, then press Ready.' } else { 'Then press Ready.' })"
    if (@(Get-NetConnectionProfile -ErrorAction SilentlyContinue | Where-Object NetworkCategory -eq 'Public').Count) {
        Say 'Windows calls a network here Public. If nobody can join, Java has to be allowed on public networks too.' 'Yellow'
    }
    $blocked = @(Get-NetFirewallApplicationFilter -Program $java -ErrorAction SilentlyContinue | Get-NetFirewallRule | Where-Object { $_.Enabled -eq 'True' -and $_.Direction -eq 'Inbound' -and $_.Action -eq 'Block' })
    if ($blocked.Count) { Say "Windows Firewall has a rule that blocks Java here ($java), so other devices may not be able to join." 'Yellow' }
    if ($chatCopilot) {
        Say "Copilot: the host watches $($game.copilot). Ask $copilotModel below, in this window."
    } elseif ($game.copilot) {
        Say "Copilot: the host watches $($game.copilot) and writes $copilotSession. Ask Codex on this PC."
        $codexConfig = Join-Path $env:USERPROFILE '.codex\config.toml'
        if (-not ((Test-Path -LiteralPath $codexConfig) -and ([IO.File]::ReadAllText($codexConfig) -match '"copilot"\s*\]'))) {
            Say 'Codex has no Forge copilot yet. Add it once with:' 'Yellow'
            Say "  codex mcp add forge_copilot -- node $(Join-Path $GameDir 'server\current\node_modules\@olaservo\forge-mcp-server\dist\index.js') copilot"
        }
    }
    if ($variant -and $TABLES -contains $variant) {
        Say 'The draft is on a web page. The lobby chat gives each player the address.'
        $ready = Select-String -LiteralPath $hostLog -Pattern '^MATCH_HOST_READY.* table=(\d+)' | Select-Object -First 1
        if ($ready) { Say "On a phone or tablet, open $(if ($lan.Count) { $lan[0] } else { '127.0.0.1' }):$($ready.Matches[0].Groups[1].Value) in the browser. It asks for the code at the end of the chat's address only when the host cannot tell whose seat it is." }
        # The page shows that address as a QR code, when this PC has an address on the home network.
        if ($ready -and $lan.Count) { Set-PageDraft @($lan | ForEach-Object { "http://${_}:$($ready.Matches[0].Groups[1].Value)/" }) }
    }
    if ($helperOn) {
        $helperStop = Join-Path $logs "$stamp-helper.stop"
        $helper = Start-Helper $logs $stamp $helperStop
        Say "A helper reads the lobby chat, on $helperModel. A player who starts a chat line with `"help`" gets an answer from this game's logs."
        Say 'For a suggestion, type "request: launcher Remember my last decks". A host owner reviews suggestions under reports\requests.'
    }
    if ($fixOn) {
        $fixKey = if (-not $fixKeyName) { '' } elseif ($fixKeyName -eq $helperKeyName) { $helperKey } else { Get-Key $settings $fixKeyName 'The fixing agent' }
        $fixArgs = "-NoProfile -ExecutionPolicy Bypass -File $(Quote (Join-Path $PSScriptRoot 'fixer.ps1')) -Reports $(Quote $reportsDir) -Work $(Quote (Join-Path $GameDir 'fix')) -Model $fixModel -FastAgent $($pin.fastAgent.version) -PinRoot $(Quote $PinRoot) -Mode $fixMode -Session $(Quote $helperSession)"
        # The key is in the environment only while the fixer starts. It is not among the processes Stop ends: a fix under way is finished.
        if ($fixKeyName -and $fixKey) { Set-Item "env:$fixKeyName" $fixKey }
        try { [void](Start-Process powershell.exe $fixArgs -WindowStyle Hidden -PassThru) } finally { if ($fixKeyName) { Remove-Item "env:$fixKeyName" -ErrorAction SilentlyContinue } }
        Say "This PC is a known host. A bug the helper writes down goes to a fixing agent, $fixModel, mode $fixMode, which keeps going after the game ends. Reports and its logs: $reportsDir"
    }
    Assert-NotStopped
    if ($game.openForge -and -not $CheckOnly) { Start-Process (Join-Path $forge 'forge.exe') -WorkingDirectory $forge }

    if ($game.format -eq 'pod') {
        Say "`nSix $seatName agents are taking their seats. The draft starts when both of you have joined and pressed Ready."
        Say "After the draft, build your deck, leave the lobby, and join a table at ${where}:"
        Say "   port $($gamePort + 10)   table 1, an agent waits there"
        Say "   port $($gamePort + 11)   table 2, an agent waits there"
        Say "   port $gamePort   the draft lobby, to play each other"
        Say 'At a table, choose your drafted deck and press Ready. After a match you can leave and join another one.'
        Say 'The other four agents play at tables 3 and 4 and leave when they are done.'
        foreach ($n in 1..6) {
            $t = switch ($n) { 1 { 1 } 2 { 2 } { $_ -in 3, 4 } { 3 } default { 4 } }
            if ($n -le 2) {
                $stay = 'The other player there is a person, who may join long after you, so end your turn and wait for the next event. When a match is over, send quit once, call forge_lobby_ready with ready true straight away, and end your turn. Do both in the same turn, because nothing wakes you when the next person sits down, and the match starts only if you are ready. Your deck stays set. Never leave the table.'
                $extra = @('--max-turns', '1500')
            } else {
                $stay = 'The other player there is another agent.'
                $extra = @('--max-turns', '1500', '--stop-on', 'kind=game_over', '--finish', 'The match is over. Send quit if you have not, then leave the lobby with forge_disconnect.')
            }
            $task = "Join the Forge lobby at 127.0.0.1:$gamePort as $seatName $n and ready up. The host runs a booster draft there for two people and six agents. The people may join after you and may take a while on a pick or a turn, so end your turn and wait for the next event.`n`nDraft. When your pool arrives, do not build your deck in the draft lobby and do not ready there. Leave with forge_disconnect, then join your table with forge_connect at 127.0.0.1 port $($gamePort + 9 + $t) under the same name. Your pool comes with you. Build your deck there with forge_draft_deck, ready up and end your turn. Do this in the turn the pool arrives in. $stay Play each match to its end and do not concede."
            [void](Start-Seat "$seatName $n" $task $extra $logs $stamp $forge $n)
            Start-Sleep 3
        }
        Say "`nLeave this window open while you play. Close it when you are both done.`nLogs: $(Join-Path $logs "$stamp-*")"
        Wait-Game $server
    } elseif ($game.agentPlays) {
        if ($game.format -eq 'constructed') {
            $task = Constructed-Task $game '127.0.0.1' $gamePort $seatName
        } else {
            $task = "Join the Forge lobby at 127.0.0.1:$gamePort as $seatName and ready up. The host runs a draft there"
            $task += if ($variant) { ": $variant, from the cube $($game.cube). $rules" } else { '.' }
            $task += ' The other player is a person, who may join after you and may take a while on a pick or a turn, so end your turn and wait for the next event. Draft, build your deck from the pool, ready again, and play the match to its end. Do not concede.'
        }
        $extra = if ($CheckOnly) { @('--stop-on', 'kind=game_over', '--stop-count', '0') } else { @('--stop-on', 'kind=game_over', '--max-turns', '600', '--finish', 'The match is over. Say good game in chat, then leave the lobby with forge_disconnect.') }
        $seat = Start-Seat $seatName $task $extra $logs $stamp $forge
        Say "`n$seatName is taking its seat. You can join before or after it. Leave this window open while you play.`nLogs: $(Join-Path $logs "$stamp-*")"
        if ($CheckOnly) { $seat.WaitForExit() } else { Wait-Game $seat }
        if ($CheckOnly) {
            $out = Get-Content -LiteralPath (Join-Path $logs "$stamp-$seatLog.log") -Raw -ErrorAction SilentlyContinue
            if ($seat.ExitCode) { Say-Tail (Join-Path $logs "$stamp-$seatLog.err.log") 15; throw "The seat check for $seatName failed with exit code $($seat.ExitCode)." }
            if ($helperOn) {
                if (-not $helper.WaitForExit(120000)) { throw 'The helper did not stop in the check.' }
                if ($helper.ExitCode) { Say-Tail (Join-Path $logs "$stamp-helper.err.log") 15; throw "The helper check failed with exit code $($helper.ExitCode)." }
            }
            # The copilot chat reads the watched seat's view. /view asks no model.
            $env:FORGE_COPILOT_SESSION = $copilotSession
            $ErrorActionPreference = 'Continue'
            $chat = ('/view' | & node.exe (Join-Path $pkg 'dist\index.js') copilot-chat 2>&1 | Out-String)
            $ErrorActionPreference = 'Stop'
            if ($chat -notmatch 'Copilot > Tester is in no draft or game') { Say $chat; throw 'The copilot chat check failed.' }
            Say "Check passed: the host was ready, $seatName's seat started on $model and stopped before any model call, the helper started on $helperModel and stopped the same way, and the copilot chat read the view.`n$out" 'Green'
        } else {
            Say-SeatProblem $seat (Join-Path $logs "$stamp-$seatLog.log")
            Say "`n$seatName has left. The host stops now."
        }
    } else {
        Say "`nLeave this window open while you play. Close it to stop the host.`nLog: $hostLog"
        Wait-Game $server
        Say "`nThe host has ended."
    }
} catch {
    Say "`n$($_.Exception.Message)" 'Yellow'
    $exitCode = 1
} finally {
    # taskkill writes to stderr for a process that has just ended, which would end this block under 'Stop'.
    $ErrorActionPreference = 'Continue'
    $env:ANTHROPIC_API_KEY = $null
    if ($keyName) { Remove-Item "env:$keyName" -ErrorAction SilentlyContinue }
    $env:FORGE_COPILOT_SESSION = $null
    $env:FORGE_COPILOT_MODEL = $null
    # Give the helper a bounded chance to close its trace before the process tree goes away.
    if ($helper -and -not $CheckOnly -and -not $helper.HasExited) {
        New-Item -ItemType File -Path $helperStop -ErrorAction Continue | Out-Null
        if (-not $helper.WaitForExit(5000)) { Write-Warning 'Helper still running. Its live event journal is in the game logs.' }
    }
    foreach ($p in $started) { if (-not $p.HasExited) { & taskkill.exe /T /F /PID $p.Id 2>&1 | Out-Null } }
    if ($helperStop) { Remove-Item -LiteralPath $helperStop -ErrorAction SilentlyContinue }
    if ($reviewGame) { Invoke-GameReview 'finish' }
    Set-PagePhase $(if ($exitCode -and -not ($web -and $web.stopped)) { 'failed' } elseif ($moved) { 'moved' } else { 'ended' })
    Stop-Page
}
exit $exitCode
