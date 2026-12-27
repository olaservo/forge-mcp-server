# Run the actual typed questions and page validator without starting Forge or a model.
param([string]$launcher, [string]$scratch)
$ErrorActionPreference = 'Stop'
$pkg = Split-Path $launcher
$ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $launcher 'play.ps1'), [ref]$null, [ref]$null)
foreach ($fn in $ast.FindAll({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst]}, $true)) {
    . ([scriptblock]::Create($fn.Extent.Text))
}
. (Join-Path $launcher 'page.ps1')
$PACKS = @('1-2-1')
$TABLES = @('winston')
$formats = @('1-2-1', 'winston', 'booster', 'pod', 'constructed')
$roster = @(@{name = 'Tester'})
$Port = 36743
$ourCubes = @('Alpha')
$deckIds = @('constructed/First', 'precons/Goblin Mob')
$answers = New-Object 'System.Collections.Generic.Queue[string]'
function Read-Host($prompt) {
    if (!$answers.Count) { throw "Unexpected prompt $prompt" }
    return $answers.Dequeue()
}
function Say($text, $color) {}
function Start-Loop($dir, $argv) { return $argv }
function Check($condition, $label) { if (!$condition) { throw "Launcher check failed: $label" } }
$game = New-Game $null
$reply = Read-PageChoice '{"mode":"host","format":"constructed","agentPlays":true,"agent":"Tester","agentDeck":"constructed/First","cube":"missing"}' $game $formats $scratch
Check ($reply.format -eq 'constructed' -and $reply.agentDeck -eq 'constructed/First' -and $reply.cube -eq 'Alpha') 'Constructed ignores the cube'
Check ((Describe $reply) -notmatch 'Alpha|draft') 'summary'
Check ((Read-PageChoice '{"mode":"host","format":"constructed","agentPlays":true,"agent":"Tester","agentDeck":"missing"}' $game $formats $scratch) -is [string]) 'unknown deck'
Check ((Read-PageChoice '{"mode":"host","format":"winston","cube":"missing"}' $game $formats $scratch) -is [string]) 'draft needs a cube'
$join = Read-PageChoice '{"mode":"join","format":"constructed","agent":"Tester","address":"localhost","port":36743}' (New-Game $null) $formats $scratch
Check ($join.format -eq 'constructed' -and !$join.agentDeck) 'page join'
$human = Read-PageChoice '{"mode":"host","format":"constructed","agentPlays":false}' (New-Game $null) $formats $scratch
Check ($human.format -eq 'constructed' -and !$human.agentPlays) 'two people'

foreach ($a in '1','5','n','goblin','') { $answers.Enqueue($a) }
$game = Ask-Game $null $scratch
Check ($game.format -eq 'constructed' -and $game.agentDeck -eq 'precons/Goblin Mob' -and !$answers.Count) 'typed deck search'
$GameDir = $scratch
$task = Constructed-Task $game '127.0.0.1' $Port 'Tester'
$seat = Start-Seat 'Tester' $task @() $scratch 'test' $scratch
Check ($seat -contains 'skill://forge/forge-player/SKILL.md' -and $seat -notcontains 'skill://forge/forge-drafter/SKILL.md') 'Constructed seat skill'
Check ($task -match 'precons/Goblin Mob' -and $task -match 'forge_lobby_deck' -and $task -notmatch 'draft') 'submit existing deck'
foreach ($a in '4','localhost','','0') { $answers.Enqueue($a) }
$join = Ask-Game $game $scratch
Check ($join.mode -eq 'join' -and $join.format -eq 'constructed' -and !$join.agentDeck) 'typed remote seat'
foreach ($a in '1','2','','n') { $answers.Enqueue($a) }
$game = Ask-Game $join $scratch
Check ($game.format -eq 'winston' -and $game.cube -eq 'Alpha' -and !$answers.Count) 'switch back to draft'
$seat = Start-Seat 'Tester' 'draft' @() $scratch 'test' $scratch
Check ($seat -contains 'skill://forge/forge-drafter/SKILL.md') 'draft skill'
$logLines = @($ast.FindAll({ param($node) $node -is [Management.Automation.Language.CommandAst] -and $node.GetCommandName() -eq 'Say' -and $node.Extent.Text.Contains('Logs: ') }, $true))
Check ($logLines.Count -eq 3) 'find log path messages'
$logMessages = @()
function Say($text, $color) { $script:logMessages += $text }
$logs = 'C:/traces/launcher'; $stamp = '2026-12-25_2154'; $seatLog = 'tester'; $seatName = 'Tester'
foreach ($line in $logLines) { . ([scriptblock]::Create($line.Extent.Text)) }
$shownLogs = @($logMessages | ForEach-Object { if ($_ -match 'Logs: ([^\r\n]+)') { $Matches[1] } })
Check ($shownLogs.Count -eq 3) 'capture log path messages'
Check (@($shownLogs | Where-Object { $_ -match '/' }).Count -eq 0) 'log paths use Windows separators'
Check ($shownLogs -contains 'C:\traces\launcher\2026-12-25_2154-tester.*' -and $shownLogs -contains 'C:\traces\launcher\2026-12-25_2154-*') 'log path patterns'
Write-Host 'Constructed, remote seats and draft checks passed.'
