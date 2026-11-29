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

function Get-HookContext([string] $Agent, [string] $TaskFile) {
    $context = 'For multi-step work, keep a concise task list up to date as you work. Include relevant completed tasks, and skip the list for simple requests.'
    if ($Agent -eq 'agy') {
        $file = ConvertTo-Json -InputObject $TaskFile -Compress
        $message = "$context Store the full list at $file as a JSON array of {title, status} objects. Use pending, in_progress, or completed for status. Rewrite the file when the tasks change, using the file-writing tool with IsArtifact=false. Use [] to clear an obsolete list. Herdr reads the file automatically."
        return @{injectSteps = @(@{systemMessage = @{systemMessage = $message}})}
    }
    $tool = if ($Agent -eq 'codex') { 'update_plan' } else { 'your native task tools' }
    return @{hookSpecificOutput = @{
        hookEventName = 'SessionStart'
        additionalContext = "$context Use $tool. Herdr syncs it automatically."
    }}
}

function Get-HookTasks([string] $Agent, [string] $Event, $Data, [string] $Session, [string] $TaskFile) {
    if ($Agent -eq 'codex') {
        if ($Event -eq 'update') { return ,(ConvertTo-TaskRows $Data.tool_input.plan) }
        return ,(Get-CodexPlan $Data.transcript_path)
    }
    if ($Agent -eq 'claude') {
        if ($Event -eq 'update' -and $Data.tool_name -ceq 'TodoWrite') {
            $rows = ConvertTo-TaskRows $Data.tool_input.todos
            if ($null -ne $rows) { return ,$rows }
        }
        return ,(Get-TaskSnapshot @{app = 'claude'; session = $Session}).tasks
    }
    if ($Event -eq 'update') {
        $target = $Data.toolCall.args.TargetFile
        if ($Data.error -or $target -isnot [string] -or -not [IO.Path]::IsPathRooted($target) -or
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
    if ($Event -eq 'resume') {
        if ($Data.invocationNum -ne 0 -or (Get-TerminalLabels $Terminal).'herdr.tasks.session' -eq $session) { return @{} }
        $Event = 'start'
    }
    $tasks = Get-HookTasks $Agent $Event $Data $session $taskFile
    if ($Event -eq 'start') {
        if ($Agent -eq 'agy' -and $null -eq $tasks) { $tasks = @() }
        $value = if ($null -ne $tasks) { ConvertTo-Json -InputObject $tasks -Depth 6 -Compress } else { '' }
        $null = Invoke-TaskHc @('label', '--', $Terminal, "herdr.tasks.session=$session", "herdr.tasks=$value")
        return Get-HookContext $Agent $taskFile
    }
    if ($null -ne $tasks) {
        $value = ConvertTo-Json -InputObject $tasks -Depth 6 -Compress
        $labels = Get-TerminalLabels $Terminal
        if ($labels.'herdr.tasks.session' -eq $session -and $labels.'herdr.tasks' -cne $value) {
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
