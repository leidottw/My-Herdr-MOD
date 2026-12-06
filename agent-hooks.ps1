# Manage only this project's entries in the agents' JSON settings.

$agyGroup = 'my-herdr-mod-tasks'
$utf8 = [Text.UTF8Encoding]::new($false)

function ConvertTo-ConfigValue($Value) {
    if ($Value -is [pscustomobject]) {
        $map = [ordered]@{}
        foreach ($property in $Value.PSObject.Properties) {
            $map.Add($property.Name, (ConvertTo-ConfigValue $property.Value))
        }
        return $map
    }
    if ($Value -is [array]) {
        $items = [Collections.Generic.List[object]]::new()
        foreach ($item in $Value) { $items.Add((ConvertTo-ConfigValue $item)) }
        return ,$items.ToArray()
    }
    return $Value
}

function Read-ConfigObject([string] $Path) {
    if (-not [IO.File]::Exists($Path)) { return [ordered]@{} }
    $parameters = @{InputObject = '{"value":' + [IO.File]::ReadAllText($Path) + '}'}
    if ((Get-Command ConvertFrom-Json).Parameters.ContainsKey('DateKind')) { $parameters.DateKind = 'String' }
    $object = (ConvertFrom-Json @parameters).value
    if ($object -isnot [pscustomobject]) { throw "Expected a JSON object in $Path" }
    return ConvertTo-ConfigValue $object
}

function Write-ConfigObject([string] $Path, $Value) {
    $parent = Split-Path -Parent $Path
    $null = [IO.Directory]::CreateDirectory($parent)
    $temporary = Join-Path $parent ('.my-herdr-mod-' + [Guid]::NewGuid().ToString('N') + '.tmp')
    try {
        [IO.File]::WriteAllText($temporary, (ConvertTo-Json -InputObject $Value -Depth 100) + "`n", $utf8)
        if ([IO.File]::Exists($Path)) {
            [IO.File]::Replace($temporary, $Path, [NullString]::Value)
        } else {
            [IO.File]::Move($temporary, $Path)
        }
    } finally {
        [IO.File]::Delete($temporary)
    }
}

function Test-ConfigEqual($Left, $Right) {
    if ($Left -is [Collections.IDictionary] -or $Right -is [Collections.IDictionary]) {
        if ($Left -isnot [Collections.IDictionary] -or $Right -isnot [Collections.IDictionary] -or
            $Left.Count -ne $Right.Count) { return $false }
        foreach ($key in $Left.Keys) {
            if (-not $Right.Contains($key) -or -not (Test-ConfigEqual $Left[$key] $Right[$key])) { return $false }
        }
        return $true
    }
    if ($Left -is [array] -or $Right -is [array]) {
        if ($Left -isnot [array] -or $Right -isnot [array] -or $Left.Length -ne $Right.Length) { return $false }
        for ($i = 0; $i -lt $Left.Length; $i++) {
            if (-not (Test-ConfigEqual $Left[$i] $Right[$i])) { return $false }
        }
        return $true
    }
    if ($null -eq $Left -or $null -eq $Right) { return $null -eq $Left -and $null -eq $Right }
    return $Left -ceq $Right
}

function Get-AgentHookHandler([string] $Agent, [string] $Event, [string] $Script) {
    # One ASCII argument works through cmd.exe, PowerShell, and direct exec, even
    # when the script is installed under a path with spaces or Unicode.
    $code = "& '" + $Script.Replace("'", "''") + "' -Agent $Agent -Event $Event"
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($code))
    $arguments = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-EncodedCommand', $encoded)
    return [ordered]@{type = 'command'; timeout = 10; command = 'powershell.exe ' + ($arguments -join ' ')}
}

function Get-AgentHookRules([string] $Agent, [string] $Script) {
    $start = Get-AgentHookHandler $Agent 'start' $Script
    $update = Get-AgentHookHandler $Agent 'update' $Script
    if ($Agent -eq 'agy') {
        return [ordered]@{
            SessionStart = @($start)
            PreInvocation = @((Get-AgentHookHandler $Agent 'resume' $Script))
            PostToolUse = @([ordered]@{matcher = '^(update_steps|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content)$'; hooks = @($update)})
            Stop = @((Get-AgentHookHandler $Agent 'stop' $Script))
        }
    }
    $matcher = if ($Agent -eq 'codex') { '^update_plan$' } else { '^(TodoWrite|TaskCreate|TaskUpdate)$' }
    $rules = [ordered]@{
        SessionStart = [ordered]@{hooks = @($start)}
        PostToolUse = [ordered]@{matcher = $matcher; hooks = @($update)}
    }
    if ($Agent -eq 'claude') {
        # Ensures built-in task tools remain exposed on newer Claude Code models.
        $rules.env = [ordered]@{CLAUDE_CODE_ENABLE_TODO_TOOLS = '1'}
    }
    return $rules
}

function Edit-AgentHookSettings([string] $Agent, [string] $Path, $Settings, $Before, $After) {
    if ($Agent -eq 'agy') {
        $present = $Settings[$agyGroup]
        $former = @("$legacyPrefix-herdr-tasks", "herdr-$previousPrefix-tasks")
        $oldGroups = @($former | Where-Object { $null -ne $Settings[$_] })
        $managed = @($oldGroups | Where-Object { Test-ConfigEqual $Settings[$_] $Before })
        if ($null -ne $Before -and $null -eq $present -and $oldGroups.Count -and -not $managed.Count) {
            throw "The previous agy hook group has local changes in $Path"
        }
        foreach ($group in $managed) { $Settings.Remove($group) }
        if ($null -ne $present -and -not (Test-ConfigEqual $present $Before) -and -not (Test-ConfigEqual $present $After)) {
            throw "Hook group $agyGroup has local changes in $Path"
        }
        if ($After) { $Settings[$agyGroup] = $After } else { $Settings.Remove($agyGroup) }
        return
    }

    if (-not $Settings.Contains('hooks')) { $Settings['hooks'] = [ordered]@{} }
    $hooks = $Settings['hooks']
    if ($hooks -isnot [Collections.IDictionary]) { throw "Expected a hooks object in $Path" }
    $events = @($Before.Keys) + @($After.Keys) | Where-Object { $_ -and $_ -cne 'allow' -and $_ -cne 'env' } | Select-Object -Unique
    foreach ($event in $events) {
        if ($hooks.Contains($event) -and $hooks[$event] -isnot [array]) { throw "Expected a list of $event hooks in $Path" }
        $oldGroup = if ($Before) { $Before[$event] }
        $newGroup = if ($After) { $After[$event] }
        $groups = [Collections.Generic.List[object]]::new()
        foreach ($group in $hooks[$event]) {
            if (($oldGroup -and (Test-ConfigEqual $group $oldGroup)) -or
                ($newGroup -and (Test-ConfigEqual $group $newGroup))) { continue }
            $groups.Add($group)
        }
        if ($newGroup) { $groups.Add($newGroup) }
        if ($groups.Count) { $hooks[$event] = $groups.ToArray() } else { $hooks.Remove($event) }
    }
    if (-not $hooks.Count) { $Settings.Remove('hooks') }

    $oldAllow = if ($Before) { $Before['allow'] }
    $newAllow = if ($After) { $After['allow'] }
    if ($oldAllow -or $newAllow) {
        if (-not $Settings.Contains('permissions')) { $Settings['permissions'] = [ordered]@{} }
        $permissions = $Settings['permissions']
        if ($permissions -isnot [Collections.IDictionary] -or
            ($permissions.Contains('allow') -and $permissions['allow'] -isnot [array])) {
            throw "Expected a permissions.allow list in $Path"
        }
        $allow = [Collections.Generic.List[object]]::new()
        foreach ($rule in $permissions['allow']) {
            if ($rule -cne $oldAllow -and $rule -cne $newAllow) { $allow.Add($rule) }
        }
        if ($newAllow) { $allow.Add($newAllow) }
        if ($allow.Count) { $permissions['allow'] = $allow.ToArray() } else { $permissions.Remove('allow') }
        if (-not $permissions.Count) { $Settings.Remove('permissions') }
    }

    $oldEnv = if ($Before) { $Before['env'] }
    $newEnv = if ($After) { $After['env'] }
    if ($oldEnv -or $newEnv) {
        if (-not $Settings.Contains('env')) { $Settings['env'] = [ordered]@{} }
        $envMap = $Settings['env']
        if ($envMap -isnot [Collections.IDictionary]) { throw "Expected an env object in $Path" }
        $envKeys = @()
        if ($oldEnv) { $envKeys += @($oldEnv.Keys) }
        if ($newEnv) { $envKeys += @($newEnv.Keys) }
        foreach ($key in ($envKeys | Where-Object { $_ } | Select-Object -Unique)) {
            $oldVal = if ($oldEnv -and $oldEnv.Contains($key)) { $oldEnv[$key] } else { $null }
            $newVal = if ($newEnv -and $newEnv.Contains($key)) { $newEnv[$key] } else { $null }
            if ($null -ne $newVal) {
                $envMap[$key] = $newVal
            } elseif ($null -ne $oldVal -and $envMap.Contains($key) -and $envMap[$key] -ceq $oldVal) {
                $envMap.Remove($key)
            }
        }
        if (-not $envMap.Count) { $Settings.Remove('env') }
    }
}

function Set-AgentHooks([string] $HerdrHome, [string] $State, [bool] $Enable, [bool] $CheckOnly = $false) {
    $registry = Join-Path $State 'agent-hooks.json'
    $before = Read-ConfigObject $registry
    $after = [ordered]@{}
    if ($Enable) {
        $script = Join-Path $HerdrHome "mods/$layout-tasks/sync-tasks.ps1"
        if (-not $CheckOnly -and -not [IO.File]::Exists($script)) { throw 'Run install or sync before enabling agent hooks.' }
        $codex = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME '.codex' }
        $claude = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $HOME '.claude' }
        $paths = [ordered]@{
            codex = Join-Path $codex 'hooks.json'
            claude = Join-Path $claude 'settings.json'
            agy = Join-Path $HOME '.gemini/config/hooks.json'
        }
        foreach ($agent in $paths.Keys) {
            if (-not $before.Contains($agent) -and -not (Get-Command $agent -ErrorAction SilentlyContinue)) { continue }
            $path = if ($before.Contains($agent)) { $before[$agent].path } else {
                $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($paths[$agent])
            }
            $after[$agent] = [ordered]@{path = $path; rules = (Get-AgentHookRules $agent $script)}
        }
        if (-not $after.Count) { throw 'No Codex, Claude Code, or agy CLI found on PATH.' }
    }
    if (-not $before.Count -and -not $after.Count) { return }

    $changes = Get-AgentHookChanges $before $after
    if ($CheckOnly) { return }
    if ($changes.Count) {
        # Store only rule changes. Recovery re-reads the settings and preserves
        # unrelated edits made since the first attempt.
        $pending = Join-Path $State 'agent-hooks-pending.json'
        Write-ConfigObject $pending ([ordered]@{before = $before; after = $after})
        Complete-AgentHookChanges $State
    } elseif (-not (Test-ConfigEqual $after $before)) {
        Save-AgentHookRegistry $State $after
    }
    if ($Enable) { Write-Output "Tasks hooks enabled for: $($after.Keys -join ', ')" }
    else { Write-Output 'Tasks hooks disabled.' }
}

function Get-AgentHookChanges($Before, $After) {
    $changes = [Collections.Generic.List[object]]::new()
    foreach ($agent in (@($before.Keys) + @($after.Keys) | Select-Object -Unique)) {
        $old, $new = $before[$agent], $after[$agent]
        $path = if ($old) { $old.path } else { $new.path }
        $settings = Read-ConfigObject $path
        $original = ConvertTo-Json -InputObject $settings -Depth 100 -Compress
        Edit-AgentHookSettings $agent $path $settings $old.rules $new.rules
        if ($original -cne (ConvertTo-Json -InputObject $settings -Depth 100 -Compress)) {
            $changes.Add(@{path = $path; settings = $settings})
        }
    }

    return ,$changes.ToArray()
}

function Save-AgentHookRegistry([string] $State, $Registry) {
    $path = Join-Path $State 'agent-hooks.json'
    if ($Registry.Count) { Write-ConfigObject $path $Registry } else { [IO.File]::Delete($path) }
}

function Complete-AgentHookChanges([string] $State) {
    $pending = Join-Path $State 'agent-hooks-pending.json'
    if (-not [IO.File]::Exists($pending)) { return }
    $plan = Read-ConfigObject $pending
    foreach ($change in (Get-AgentHookChanges $plan.before $plan.after)) {
        Write-ConfigObject $change.path $change.settings
    }
    Save-AgentHookRegistry $State $plan.after
    [IO.File]::Delete($pending)
}
