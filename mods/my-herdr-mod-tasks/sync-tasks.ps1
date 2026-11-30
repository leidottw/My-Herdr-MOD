# Windows agent hook. Reads the event from stdin and publishes only to its own terminal.
param(
    [Parameter(Mandatory)][ValidateSet('codex', 'claude', 'agy')][string] $Agent,
    [Parameter(Mandatory)][ValidateSet('start', 'update', 'resume', 'stop')][string] $Event
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'read-tasks.ps1')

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

function Get-TerminalLabels([string] $Terminal) {
    $report = Invoke-TaskHc @('get', '--json', '--', $Terminal)
    if (-not $report) { return $null }
    $info = ConvertFrom-TaskJson $report
    if ($info.terminal) { $info = $info.terminal }
    return $info.labels
}

function Get-HookContext([string] $Agent) {
    if ($Agent -ceq 'agy') {
        $message = "IMPORTANT: The user tracks your progress in Herdr's Tasks sidebar. For any work taking 2 or more steps, always keep a concise checklist up to date using update_steps as you start and finish each step (include completed steps). Herdr syncs update_steps automatically. Skip only for trivial single-step replies."
        return @{injectSteps = @(@{systemMessage = @{systemMessage = $message}})}
    }
    $context = if ($Agent -ceq 'codex') {
        "IMPORTANT: The user tracks your progress in Herdr's Tasks sidebar. For any work taking 2 or more steps, always maintain your plan using update_plan as you start and finish each step (include completed steps). Herdr syncs update_plan automatically. Skip only for trivial single-step replies."
    } else {
        "IMPORTANT: The user tracks your progress in Herdr's Tasks sidebar. For any work taking 2 or more steps, always create and maintain your task list using TaskCreate and TaskUpdate (or TodoWrite) as you start and finish each step (include completed steps). Herdr syncs those tools automatically. Skip only for trivial single-step replies."
    }
    return @{hookSpecificOutput = @{
        hookEventName = 'SessionStart'
        additionalContext = $context
    }}
}

function Get-ClaudeTaskFallback($Data, $Labels) {
    $current = [Collections.Generic.List[object]]::new()
    $raw = if ($Labels -and $Labels.'herdr.tasks') { $Labels.'herdr.tasks' } else { '' }
    if ($raw) {
        try {
            $parsed = ConvertFrom-TaskJson $raw
            if ($parsed -is [array]) {
                foreach ($item in $parsed) {
                    if ($null -ne $item) { $current.Add(@{title = $item.title; status = $item.status}) }
                }
            }
        } catch {}
    }
    $input = $Data.tool_input
    if (-not $input) { return $null }
    if ($Data.tool_name -ceq 'TaskCreate') {
        $title = $input.subject
        if (-not $title) { $title = $input.title }
        if ($title -isnot [string] -or [string]::IsNullOrWhiteSpace($title)) { return $null }
        $title = $title.Trim()
        $status = if ($input.status -is [string] -and $input.status) { $input.status } else { 'pending' }
        $exists = $false
        foreach ($row in $current) {
            if ($row.title -ceq $title) { $exists = $true; break }
        }
        if (-not $exists) { $current.Add(@{title = $title; status = $status}) }
        return ,(ConvertTo-TaskRows $current.ToArray())
    }
    if ($Data.tool_name -ceq 'TaskUpdate') {
        $subject = if ($input.subject -is [string]) { $input.subject.Trim() } else { '' }
        $status = if ($input.status -is [string]) { $input.status } else { '' }
        $index = -1
        $parsedId = 0
        if ($null -ne $input.taskId -and [int]::TryParse("$($input.taskId)", [ref]$parsedId) -and
            $parsedId -ge 1 -and $parsedId -le $current.Count) {
            $index = $parsedId - 1
        } elseif ($subject) {
            for ($i = 0; $i -lt $current.Count; $i++) {
                if ($current[$i].title -ceq $subject) { $index = $i; break }
            }
        }
        if ($index -lt 0) { return $null }
        if ($status -ceq 'deleted') {
            $current.RemoveAt($index)
        } else {
            if ($subject) { $current[$index].title = $subject }
            if ($status) { $current[$index].status = $status }
        }
        return ,(ConvertTo-TaskRows $current.ToArray())
    }
    return $null
}

function Get-HookTasks([string] $Agent, [string] $Event, $Data, [string] $Session, [string] $TaskFile, [string] $Terminal, [ref] $LabelsRef) {
    if ($Agent -eq 'codex') {
        if ($Event -eq 'update') { return ,(ConvertTo-TaskRows $Data.tool_input.plan) }
        return ,(Get-CodexPlan $Data.transcript_path)
    }
    if ($Agent -eq 'claude') {
        if ($Event -eq 'update' -and $Data.tool_name -ceq 'TodoWrite') {
            $rows = ConvertTo-TaskRows $Data.tool_input.todos
            if ($null -ne $rows) { return ,$rows }
        }
        $rows = (Get-TaskSnapshot @{app = 'claude'; session = $Session}).tasks
        if ($Event -eq 'update' -and $null -eq $rows -and $Data.tool_name -cin @('TaskCreate', 'TaskUpdate')) {
            if ($null -eq $LabelsRef.Value) { $LabelsRef.Value = Get-TerminalLabels $Terminal }
            return ,(Get-ClaudeTaskFallback $Data $LabelsRef.Value)
        }
        return ,$rows
    }
    if ($Event -eq 'update') {
        if ($Data.error) { return $null }
        if ($Data.toolCall.name -ceq 'update_steps') {
            return ,(ConvertTo-TaskRows $Data.toolCall.args.steps)
        }
        $target = $Data.toolCall.args.Path
        if ($target -isnot [string] -or -not $target) { $target = $Data.toolCall.args.TargetFile }
        if ($target -isnot [string] -or -not [IO.Path]::IsPathRooted($target) -or
            [IO.Path]::GetFullPath($target) -ne [IO.Path]::GetFullPath($TaskFile)) { return $null }
    }
    return ,(ConvertTo-TaskRows (Read-TaskJson $TaskFile))
}

function Invoke-TaskHook([string] $Agent, [string] $Event, $Data, [string] $Terminal) {
    $session = if ($Agent -eq 'agy') { $Data.conversationId } else { $Data.session_id }
    if (-not (Test-TaskSession $session) -or $Data.agent_id) { return @{} }
    $taskFile = ''
    if ($Agent -eq 'agy') {
        $directory = $Data.artifactDirectoryPath
        if (-not $directory -or -not [IO.Path]::IsPathRooted($directory)) { return @{} }
        $taskFile = Join-Path $directory 'herdr-tasks.json'
    }
    $labels = $null
    if ($Event -eq 'resume') {
        $labels = Get-TerminalLabels $Terminal
        if ($Data.invocationNum -ne 0 -or $labels.'herdr.tasks.session' -eq $session) { return @{} }
        $Event = 'start'
    }
    $tasks = Get-HookTasks $Agent $Event $Data $session $taskFile $Terminal ([ref]$labels)
    if ($Event -eq 'start') {
        if ($Agent -eq 'agy' -and $null -eq $tasks) { $tasks = @() }
        $value = if ($null -ne $tasks) { ConvertTo-Json -InputObject $tasks -Depth 6 -Compress } else { '' }
        $null = Invoke-TaskHc @('label', '--', $Terminal, "herdr.tasks.session=$session", "herdr.tasks=$value")
        return Get-HookContext $Agent
    }
    if ($null -ne $tasks) {
        $value = ConvertTo-Json -InputObject $tasks -Depth 6 -Compress
        if ($null -eq $labels) { $labels = Get-TerminalLabels $Terminal }
        $bound = $labels.'herdr.tasks.session'
        if (-not $bound) {
            $null = Invoke-TaskHc @('label', '--', $Terminal, "herdr.tasks.session=$session", "herdr.tasks=$value")
        } elseif ($bound -eq $session -and $labels.'herdr.tasks' -cne $value) {
            $null = Invoke-TaskHc @('label', '--', $Terminal, "herdr.tasks=$value")
        }
    }
    return @{}
}

[Console]::InputEncoding = [Text.Encoding]::UTF8
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$result = @{}
if ($env:HC_TERMINAL_ID) {
    try {
        $data = ConvertFrom-TaskJson ([Console]::In.ReadToEnd())
        $result = Invoke-TaskHook $Agent $Event $data $env:HC_TERMINAL_ID
    } catch {
        # A transient task file or Core error should never interrupt the agent.
    }
}
[Console]::WriteLine((ConvertTo-Json -InputObject $result -Depth 10 -Compress))
