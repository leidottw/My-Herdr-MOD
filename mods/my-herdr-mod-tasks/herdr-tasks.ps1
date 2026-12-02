# Publish this terminal's task list for agents without a built-in task tool.
# Reads a JSON array of {title, status} from stdin.

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'read-tasks.ps1')
[Console]::InputEncoding = [Text.Encoding]::UTF8
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
if (-not $env:HC_TERMINAL_ID) {
    [Console]::Error.WriteLine('HC_TERMINAL_ID is not set; run this inside a Herdr terminal.')
    exit 1
}
$tasks = $null
try { $tasks = ConvertTo-TaskRows (ConvertFrom-TaskJson ([Console]::In.ReadToEnd())) } catch {}
if ($null -eq $tasks) {
    [Console]::Error.WriteLine('Expected a JSON array on stdin, e.g. [{"title":"Fix bug","status":"in_progress"}]; status is pending, in_progress, or completed.')
    exit 1
}
$value = ConvertTo-Json -InputObject $tasks -Depth 6 -Compress
if ($null -eq (Invoke-TaskHc @('label', '--', $env:HC_TERMINAL_ID, "herdr.tasks=$value"))) {
    [Console]::Error.WriteLine('hc label failed.')
    exit 1
}
[Console]::WriteLine("Herdr Tasks updated ($($tasks.Count) tasks).")
