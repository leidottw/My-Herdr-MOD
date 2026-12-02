# Read the task records for one Windows agent session. Also used by sync-tasks.ps1.
param([string] $Context)

function ConvertFrom-TaskJson([string] $Json) {
    # Encapsulating arrays preserves empty and one-element arrays in PowerShell 5.1.
    $wrapper = ConvertFrom-Json -InputObject ('{"value":' + $Json + '}') -ErrorAction Stop
    return ,$wrapper.value
}

function Read-TaskJson([string] $Path) {
    try {
        return ,(ConvertFrom-TaskJson ([IO.File]::ReadAllText($Path)))
    } catch {
        return $null
    }
}

function Test-TaskSession($Value) {
    return $Value -is [string] -and $Value -match '\A[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\z'
}

function ConvertTo-TaskRows($Items) {
    if ($Items -isnot [array]) { return $null }
    $rows = [Collections.Generic.List[object]]::new()
    foreach ($item in $Items) {
        if ($null -eq $item) { continue }
        $title = $item.step
        if (-not $title) { $title = $item.subject }
        if (-not $title) { $title = $item.content }
        if (-not $title) { $title = $item.title }
        if ($title -isnot [string] -or [string]::IsNullOrWhiteSpace($title) -or $item.status -isnot [string]) { continue }
        $status = switch -CaseSensitive ($item.status) {
            'pending' { 'pending' }
            'in_progress' { 'in_progress' }
            'inProgress' { 'in_progress' }
            'completed' { 'completed' }
            'done' { 'completed' }
            'skipped' { 'completed' }
            'failed' { 'pending' }
        }
        if ($status) {
            $title = $title.Trim()
            $rows.Add(@{ title = $title.Substring(0, [Math]::Min(1000, $title.Length)); status = $status })
        }
    }
    if ($Items.Length -gt 0 -and $rows.Count -eq 0) { return $null }
    return ,$rows.ToArray()
}

function Invoke-TaskHc([string[]] $Arguments) {
    $hc = Get-Command hc -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $hc) { return $null }
    $start = [Diagnostics.ProcessStartInfo]::new($hc.Source)
    # Windows PowerShell's native argument binding drops embedded JSON quotes.
    $start.Arguments = ($Arguments | ForEach-Object {
        '"' + ($_ -creplace '(\\*)"', '$1$1\"' -creplace '(\\+)$', '$1$1') + '"'
    }) -join ' '
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.StandardOutputEncoding = [Text.Encoding]::UTF8
    $process = [Diagnostics.Process]::Start($start)
    try {
        $output = $process.StandardOutput.ReadToEndAsync()
        $null = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit(3000)) {
            $process.Kill()
            return $null
        }
        if ($process.ExitCode -eq 0) { return $output.GetAwaiter().GetResult() }
        return $null
    } finally {
        $process.Dispose()
    }
}

function Get-CodexPlan([string] $Path) {
    if (-not $Path -or -not [IO.File]::Exists($Path)) { return $null }
    $file = [IO.File]::Open($Path, 'Open', 'Read', 'ReadWrite, Delete')
    try {
        $offset = [Math]::Max(0, $file.Length - 8MB)
        $file.Position = $offset
        $reader = [IO.StreamReader]::new($file)
        if ($offset) { $null = $reader.ReadLine() }
        $latest = $null
        while ($null -ne ($line = $reader.ReadLine())) {
            if ($line -cnotmatch 'plan') { continue }
            try {
                $payload = (ConvertFrom-TaskJson $line).payload
                if ($payload.type -cin @('plan_update', 'planUpdate')) {
                    $plan = $payload.plan
                } elseif ($payload.type -ceq 'function_call' -and $payload.name -ceq 'update_plan') {
                    $plan = (ConvertFrom-TaskJson $payload.arguments).plan
                } else { continue }
                $rows = ConvertTo-TaskRows $plan
                if ($null -ne $rows) { $latest = $rows }
            } catch {
                # A rollout may end with a partially written record.
                continue
            }
        }
        return ,$latest
    } finally {
        $file.Dispose()
    }
}

function Get-TaskSnapshot($Request) {
    $session = $Request.session
    if (-not (Test-TaskSession $session)) {
        $argv = @($Request.argv)
        for ($i = 0; $i -lt $argv.Count; $i++) {
            if ($argv[$i] -isnot [string]) { continue }
            $flag, $value = $argv[$i] -split '=', 2
            if ($flag -cnotin @('resume', '--resume', '-r', '--session-id')) { continue }
            if (-not $value) { $value = $argv[$i + 1] }
            if (Test-TaskSession $value) { $session = $value; break }
        }
    }

    if ($Request.app -ceq 'claude') {
        $root = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $HOME '.claude' }
        if (-not (Test-TaskSession $session) -and "$($Request.pid)" -match '^[1-9][0-9]*$') {
            $session = (Read-TaskJson (Join-Path $root "sessions/$($Request.pid).json")).sessionId
        }
        if (-not (Test-TaskSession $session)) { return @{source = 'unlinked'; tasks = $null} }
        $listDir = if ($env:CLAUDE_CODE_TASK_LIST_ID) { Join-Path $root "tasks/$($env:CLAUDE_CODE_TASK_LIST_ID)" } else { $null }
        $tasks = if ($listDir -and [IO.Directory]::Exists($listDir)) { $listDir } else { Join-Path $root "tasks/$session" }
        if ([IO.Directory]::Exists($tasks)) {
            $records = @(Get-ChildItem -LiteralPath $tasks -Filter '*.json' -File |
                Where-Object { $_.BaseName -match '^[0-9]' } |
                Sort-Object @{Expression = { $_.BaseName.Length }}, BaseName |
                ForEach-Object { Read-TaskJson $_.FullName })
        } else {
            $records = Read-TaskJson (Join-Path $root "todos/$session-agent-$session.json")
        }
        return @{source = 'Claude Code'; tasks = (ConvertTo-TaskRows $records)}
    }

    if ($Request.app -cne 'codex') { return @{source = 'unsupported'; tasks = $null} }
    if (-not (Test-TaskSession $session)) { return @{source = 'unlinked'; tasks = $null} }
    $root = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME '.codex' }
    $sessions = Join-Path $root 'sessions'
    $rollouts = @(Get-ChildItem -LiteralPath $sessions -Recurse -File -Filter "rollout-*-$session.jsonl" -ErrorAction SilentlyContinue)
    if ($rollouts.Count -ne 1) { return @{source = 'unlinked'; tasks = $null} }
    return @{source = 'Codex'; tasks = (Get-CodexPlan $rollouts[0].FullName)}
}

if ($Context) {
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $result = Get-TaskSnapshot (ConvertFrom-TaskJson $Context)
    [Console]::WriteLine((ConvertTo-Json -InputObject $result -Depth 10 -Compress))
}
