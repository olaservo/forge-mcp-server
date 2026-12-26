# Runs a fixing agent on each problem report the chat helper writes, one at a time. play.ps1 starts it on a known host,
# with the model's key in its environment. It keeps going after the game ends until no report is waiting.
#   fixer.ps1 -Reports <folder> -Work <folder> -Model <provider.model> -FastAgent <version> [-PinRoot <folder>]
#             [-Mode pr|merge|ship] [-Base main] [-Session <helper session file>] [-Minutes 60] [-Once] [-Fixer <script>]
# -Once handles the reports that wait and ends. -Fixer names a script to run in place of the agent: it gets the task
# file and the result file as its two arguments.
param([Parameter(Mandatory)][string]$Reports, [Parameter(Mandatory)][string]$Work, [string]$Model, [string]$FastAgent, [string]$PinRoot,
    [ValidateSet('pr', 'merge', 'ship')][string]$Mode = 'merge', [string]$Base = 'main', [string]$Session, [int]$Minutes = 60, [switch]$Once, [string]$Fixer)
$ErrorActionPreference = 'Stop'
$REPOS = 'forge-mcp-server', 'forge-agent-bridge'
$OWNER = 'olaservo'

function Note([string]$text) { Add-Content -LiteralPath (Join-Path $Reports 'fixer.log') -Value "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $text" -Encoding UTF8 }

# One line in the game's chat, through the host's helper port. Without a host it is only logged.
function Say-InChat([string]$text) {
    Note "says: $text"
    if (-not $Session -or -not (Test-Path -LiteralPath $Session)) { return }
    try {
        $s = [IO.File]::ReadAllText($Session) | ConvertFrom-Json
        $body = [Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -Compress @{ text = $text }))
        Invoke-RestMethod -Method Post -Uri "$($s.url)/say" -Headers @{ Authorization = "Bearer $($s.token)" } -ContentType 'application/json' -Body $body -TimeoutSec 10 | Out-Null
    } catch { Note "could not say it in chat: $($_.Exception.Message)" }
}

# Whether a host that could bring another report is up: its helper port answers.
function Test-Host {
    if (-not $Session -or -not (Test-Path -LiteralPath $Session)) { return $false }
    try {
        $s = [IO.File]::ReadAllText($Session) | ConvertFrom-Json
        Invoke-RestMethod -Uri "$($s.url)/lobby" -Headers @{ Authorization = "Bearer $($s.token)" } -TimeoutSec 5 | Out-Null
        return $true
    } catch { return $false }
}

function Get-Waiting {
    @(Get-ChildItem -LiteralPath $Reports -Filter '*.report.md' -ErrorAction SilentlyContinue | Sort-Object Name |
        Where-Object { -not (Test-Path -LiteralPath ($_.FullName -replace '\.report\.md$', '.taken')) })
}

function Invoke-Fix($report) {
    $stem = $report.FullName -replace '\.report\.md$', ''
    $result = "$stem.result.md"; $task = "$stem.task.md"
    [IO.File]::WriteAllText("$stem.taken", "$PID $(Get-Date -Format s)")
    $title = (@(Get-Content -LiteralPath $report.FullName -Encoding UTF8 -TotalCount 1) -join '') -replace '^#\s*', ''
    Note "taking $($report.Name): $title"
    foreach ($repo in $REPOS) {
        if (-not (Test-Path -LiteralPath (Join-Path $Work "$repo\.git"))) {
            # gh writes its progress to stderr, which would end this script under 'Stop'.
            $ErrorActionPreference = 'Continue'
            & gh.exe repo clone "$OWNER/$repo" (Join-Path $Work $repo) 2>&1 | ForEach-Object { Note "clone $repo`: $_" }
            $ErrorActionPreference = 'Stop'
            if (-not (Test-Path -LiteralPath (Join-Path $Work "$repo\.git"))) { Say-InChat "A fix for `"$title`" could not start: the code could not be fetched on the host PC."; return }
        }
    }
    $lines = @(
        "Report file: $($report.FullName)",
        "Work folder: $Work, with the clones $(@($REPOS | ForEach-Object { Join-Path $Work $_ }) -join ' and ')",
        "Base branch: $Base",
        "Branch to create: fix/$($report.Name -replace '\.report\.md$', '')",
        "Mode: $Mode",
        "Pin folder: $(if ($PinRoot) { $PinRoot } else { 'not known on this PC, so do not ship' })",
        "Result file to write: $result",
        '', 'Read the report file first, then follow your instructions.')
    [IO.File]::WriteAllText($task, ($lines -join "`n"))
    if ($Fixer) {
        $exe = 'powershell.exe'; $arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$Fixer`" `"$task`" `"$result`""
    } else {
        $exe = 'uv.exe'
        $arguments = "run --no-project --python 3.13 --with fast-agent-mcp==$FastAgent fast-agent go --instruction `"$(Join-Path $PSScriptRoot 'fixer.md')`" --model $Model --shell --prompt-file `"$task`" --results `"$stem.history.json`" --atif2-output `"$stem.fixer.atif.jsonl`""
    }
    # fast-agent loads the plugins of FAST_AGENT_HOME, or of the user's own .fast-agent folder. The fixer gets its own folder, which has none.
    $env:FAST_AGENT_HOME = Join-Path $Work '.fast-agent'; $env:PYTHONUTF8 = '1'
    $p = Start-Process $exe $arguments -WorkingDirectory $Work -WindowStyle Hidden -PassThru -RedirectStandardOutput "$stem.fixer.log" -RedirectStandardError "$stem.fixer.err.log"
    [void]$p.Handle
    if (-not $p.WaitForExit($Minutes * 60000)) {
        Note "stopping the fixer after $Minutes minutes"
        & taskkill.exe /T /F /PID $p.Id 2>&1 | Out-Null
    }
    Note "the fixer ended with exit code $($p.ExitCode)"
    $first = if (Test-Path -LiteralPath $result) { @(Get-Content -LiteralPath $result -Encoding UTF8 | Where-Object { $_.Trim() })[0] }
    if ($first) {
        $first = ($first -replace '\s+', ' ').Trim()
        Say-InChat $(if ($first.Length -gt 400) { $first.Substring(0, 400) } else { $first })
    } else {
        Say-InChat "The fix for `"$title`" ended with no result. Its log is on the host PC, beside the report."
    }
}

New-Item -ItemType Directory -Force $Reports, $Work | Out-Null
# One fixer for a work folder: two would work in the same clones.
$mutex = New-Object Threading.Mutex($false, ('Global\ForgeGameFixer-' + ($Work.ToLower() -replace '[^a-z0-9]', '-')))
$mine = $false
try { $mine = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $mine = $true }
if (-not $mine) { exit 0 }
try {
    Note "watching $Reports, mode $Mode, base $Base$(if ($Model) { ", model $Model" })"
    while ($true) {
        $waiting = Get-Waiting
        if ($waiting.Count) { Invoke-Fix $waiting[0]; continue }
        # Nothing waits. Without a host that could bring another report, this is done.
        if ($Once -or -not (Test-Host)) { break }
        Start-Sleep 5
    }
    Note 'done'
} catch {
    Note "stopped on an error: $($_.Exception.Message)"
    exit 1
} finally { $mutex.ReleaseMutex() }
