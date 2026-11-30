# Windows PowerShell 5.1 and PowerShell 7 installer for My Herdr MOD.
param(
    [Parameter(Mandatory, Position = 0)]
    [ValidateSet('install', 'sync', 'update', 'status', 'uninstall', 'enable-hooks', 'disable-hooks')]
    [string] $Command,
    [Alias('Home')][string] $HerdrHome,
    [ValidatePattern('\A(?:[0-9a-f]{40}|[0-9a-f]{64})\z')][string] $Revision,
    [switch] $Background
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'agent-hooks.ps1')

$layout = 'my-herdr-mod'
$stateName = ".$layout"
$previousPrefix = 'task-workspace'
$previousStateName = ".herdr-$previousPrefix"
$legacyPrefix = 'leidottw'
$legacyLayout = "$legacyPrefix-workspace"
$legacyStateName = ".$legacyPrefix-herdr-mods"
$currentEntries = @("mods/$layout-agents", "mods/$layout-tabs", "mods/$layout-tasks", "layouts/$layout.json")
$previousEntries = @("mods/$previousPrefix-agents", "mods/$previousPrefix-tabs", "mods/$previousPrefix-tasks", "layouts/$previousPrefix.json")
$legacyEntries = @("mods/$legacyPrefix-agents", "mods/$legacyPrefix-tabs", "mods/$legacyPrefix-tasks", "layouts/$legacyLayout.json")
$metadata = @('gpui-kit.d.ts', 'jsconfig.json')

function Get-PathKind([string] $Path) {
    try { $item = Get-Item -LiteralPath $Path -Force } catch [Management.Automation.ItemNotFoundException] { return $null }
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Unsupported file type: $Path" }
    if ($item.PSIsContainer) { return 'directory' }
    return 'file'
}

function New-DeploymentDirectory([string] $Path) {
    $kind = Get-PathKind $Path
    if ($null -eq $kind) { $null = [IO.Directory]::CreateDirectory($Path) }
    elseif ($kind -ne 'directory') { throw "Expected a directory: $Path" }
}

function Move-DeploymentPath([string] $Source, [string] $Destination) {
    if ((Get-PathKind $Source) -eq 'directory') { [IO.Directory]::Move($Source, $Destination) }
    else { [IO.File]::Move($Source, $Destination) }
}

function ConvertTo-ManifestString([string] $Value) {
    # Match the existing installer's ASCII JSON fingerprint, including Unicode escapes.
    $encoded = [Text.StringBuilder]::new('"')
    foreach ($character in $Value.ToCharArray()) {
        $code = [int]$character
        $escaped = switch ($code) {
            8 { '\b' }
            9 { '\t' }
            10 { '\n' }
            12 { '\f' }
            13 { '\r' }
            34 { '\"' }
            92 { '\\' }
            default { if ($code -lt 32 -or $code -gt 126) { '\u{0:x4}' -f $code } else { $character } }
        }
        $null = $encoded.Append($escaped)
    }
    return $encoded.Append('"').ToString()
}

function Get-FingerprintRecords([string] $Path, [string] $Relative, [bool] $Mod) {
    $kind = Get-PathKind $Path
    if (-not $kind) { throw "Path disappeared while reading: $Path" }
    $digest = if ($kind -eq 'directory') { 'directory' } else { (Get-FileHash -LiteralPath $Path).Hash.ToLowerInvariant() }
    '[' + (ConvertTo-ManifestString $Relative) + ', "' + $digest + '"]'
    if ($kind -eq 'directory') {
        # UTF-32 keys keep the deployed manifest's code-point order.
        $encoding = [Text.UTF32Encoding]::new($true, $false)
        $names = [Collections.Generic.SortedList[string, string]]::new([StringComparer]::Ordinal)
        foreach ($item in (Get-ChildItem -LiteralPath $Path -Force)) {
            $key = [BitConverter]::ToString($encoding.GetBytes($item.Name))
            $names.Add($key, $item.Name)
        }
        foreach ($name in $names.Values) {
            $child = Join-Path $Path $name
            if ($Mod -and -not $Relative -and $name -cin $metadata -and (Get-PathKind $child) -eq 'file') { continue }
            Get-FingerprintRecords $child "$Relative/$name" $Mod
        }
    }
}

function Get-EntryFingerprint([string] $Path, [string] $Entry) {
    if (-not (Get-PathKind $Path)) { return $null }
    $records = @(Get-FingerprintRecords $Path '' ($Entry.StartsWith('mods/')))
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $encoded = [Text.Encoding]::ASCII.GetBytes('[' + ($records -join ', ') + ']')
        return [BitConverter]::ToString($sha.ComputeHash($encoded)).Replace('-', '').ToLowerInvariant()
    } finally { $sha.Dispose() }
}

function Test-Manifest($Manifest) {
    if ($Manifest -isnot [Collections.IDictionary] -or ($Manifest.Count -and $Manifest.Count -ne $currentEntries.Count)) {
        throw 'Invalid deployment manifest.'
    }
    if ($Manifest.Count) {
        $expected = if ($Manifest.Contains($currentEntries[0])) { $currentEntries }
            elseif ($Manifest.Contains($previousEntries[0])) { $previousEntries }
            else { $legacyEntries }
        foreach ($entry in $expected) {
            if ($Manifest[$entry] -isnot [string] -or $Manifest[$entry] -cnotmatch '^[0-9a-f]{64}$') {
                throw 'Invalid deployment manifest.'
            }
        }
    }
}

function Get-SourceManifest {
    $manifest = [ordered]@{}
    foreach ($entry in $currentEntries) {
        $source = Join-Path $PSScriptRoot $entry
        $expected = if ($entry.StartsWith('mods/')) { 'directory' } else { 'file' }
        if ((Get-PathKind $source) -ne $expected) { throw "Missing or invalid package entry: $source" }
        $manifest[$entry] = Get-EntryFingerprint $source $entry
    }
    return $manifest
}

function Restore-Deployment([string] $Target, [string] $State) {
    $pending = Join-Path $State 'pending'
    if (-not (Get-PathKind $pending)) { return }
    $plan = Read-ConfigObject (Join-Path $pending 'plan.json')
    Test-Manifest $plan.before
    Test-Manifest $plan.after
    $manifest = Read-ConfigObject (Join-Path $State 'manifest.json')
    if (-not (Test-ConfigEqual $manifest $plan.after)) {
        if (-not (Test-ConfigEqual $manifest $plan.before)) { throw "Cannot reconcile the deployment manifest with $pending" }
        $conflicts = @()
        for ($i = $entries.Count - 1; $i -ge 0; $i--) {
            $entry = $entries[$i]
            $destination = Join-Path $Target $entry
            $backup = Join-Path $pending "old-$i"
            $staged = Join-Path $pending "new-$i"
            $oldDigest = $plan.before[$entry]
            $newDigest = $plan.after[$entry]
            $backupDigest = Get-EntryFingerprint $backup $entry
            if (-not $backupDigest -and ($oldDigest -or -not $newDigest -or (Get-PathKind $staged))) { continue }
            $current = Get-EntryFingerprint $destination $entry
            if ($backupDigest -ne $oldDigest -or ($current -and $current -ne $newDigest)) {
                $conflicts += $destination
                continue
            }
            if ($current) { Move-DeploymentPath $destination $staged }
            if ($backupDigest) { Move-DeploymentPath $backup $destination }
        }
        if ($conflicts.Count) { throw "Local changes prevent recovery. Backups are in $pending`: $($conflicts -join ', ')" }
    }
    $staging = Join-Path $State 'staging'
    Move-DeploymentPath $pending $staging
    Remove-Item -LiteralPath $staging -Recurse -Force
}

function Copy-Deployment([string] $Target, [string] $State, $Before, $After) {
    if (Test-ConfigEqual $Before $After) { return }
    $staging = Join-Path $State 'staging'
    $pending = Join-Path $State 'pending'
    New-DeploymentDirectory $staging
    Write-ConfigObject (Join-Path $staging 'plan.json') ([ordered]@{before = $Before; after = $After})
    for ($i = 0; $i -lt $entries.Count; $i++) {
        $entry = $entries[$i]
        if (-not $After[$entry] -or $After[$entry] -eq $Before[$entry]) { continue }
        $staged = Join-Path $staging "new-$i"
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot $entry) -Destination $staged -Recurse -Force
        $metadataEntry = $entry
        if (-not $Before[$entry] -and $entry.StartsWith("mods/$layout-")) {
            foreach ($prefix in @($previousPrefix, $legacyPrefix)) {
                $candidate = "mods/$prefix-" + $entry.Substring("mods/$layout-".Length)
                if ($Before[$candidate]) { $metadataEntry = $candidate; break }
            }
        }
        if ($Before[$metadataEntry] -and $entry.StartsWith('mods/')) {
            foreach ($name in $metadata) {
                $existing = Join-Path (Join-Path $Target $metadataEntry) $name
                if ((Get-PathKind $existing) -eq 'file') {
                    [IO.File]::Copy($existing, (Join-Path $staged $name), $true)
                }
            }
        }
        if ((Get-EntryFingerprint $staged $entry) -ne $After[$entry]) { throw "Source changed during staging: $entry" }
    }
    Move-DeploymentPath $staging $pending
    try {
        for ($i = 0; $i -lt $entries.Count; $i++) {
            $entry = $entries[$i]
            if ($Before[$entry] -eq $After[$entry]) { continue }
            $destination = Join-Path $Target $entry
            if ((Get-EntryFingerprint $destination $entry) -ne $Before[$entry]) { throw "Path changed during deployment: $destination" }
            if ($Before[$entry]) { Move-DeploymentPath $destination (Join-Path $pending "old-$i") }
            if ($After[$entry]) { Move-DeploymentPath (Join-Path $pending "new-$i") $destination }
        }
        Write-ConfigObject (Join-Path $State 'manifest.json') $After
    } finally { Restore-Deployment $Target $State }
}

function Rename-SavedModReferences($Node, [string] $OldPrefix) {
    if ($Node -is [Collections.IDictionary]) {
        if ($Node['mod'] -cin @("$OldPrefix-agents", "$OldPrefix-tabs", "$OldPrefix-tasks")) {
            $Node['mod'] = $layout + $Node['mod'].Substring($OldPrefix.Length)
        }
        foreach ($key in @($Node.Keys)) { Rename-SavedModReferences $Node[$key] $OldPrefix }
    } elseif ($Node -is [array]) {
        foreach ($child in $Node) { Rename-SavedModReferences $child $OldPrefix }
    }
}

function Copy-SavedPresentation([string] $Target, [string] $OldPrefix, [string] $OldLayout) {
    $saved = Join-Path $Target "layouts/.state/$OldLayout.json"
    $renamed = Join-Path $Target "layouts/.state/$layout.json"
    if ((Get-PathKind $saved) -eq 'file' -and -not (Get-PathKind $renamed)) {
        $contents = $null
        try { $contents = Read-ConfigObject $saved } catch {}
        if ($contents) {
            Rename-SavedModReferences $contents $OldPrefix
            Write-ConfigObject $renamed $contents
        }
    }
    foreach ($part in @('agents', 'tabs', 'tasks')) {
        $source = Join-Path $Target "data/$OldPrefix-$part"
        $destination = Join-Path $Target "data/$layout-$part"
        if ((Get-PathKind $source) -eq 'directory' -and -not (Get-PathKind $destination)) {
            Copy-Item -LiteralPath $source -Destination $destination -Recurse -Force
        }
    }
}

function Get-SavedLayout([string] $Target) {
    try { return (Read-ConfigObject (Join-Path $Target 'shared.json')).layout }
    catch { return $null }
}

function Set-HerdrLayout([string] $Target, [string] $Name) {
    $cli = Get-Command herdr-app -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $executable = $cli.Source
    if (-not $executable -and $env:LOCALAPPDATA) {
        $candidate = Join-Path $env:LOCALAPPDATA 'Programs/herdr-app/herdr-app.exe'
        if ([IO.File]::Exists($candidate)) { $executable = $candidate }
    }
    if (-not $executable) {
        $candidate = Join-Path $HOME '.local/bin/herdr-app.exe'
        if ([IO.File]::Exists($candidate)) { $executable = $candidate }
    }
    $sharedFile = Join-Path $Target 'shared.json'
    if (-not $executable) {
        if (Get-PathKind $sharedFile) { throw 'Cannot select a layout: herdr-app was not found.' }
        return
    }

    $start = [Diagnostics.ProcessStartInfo]::new($executable, "do layout.switch --name $Name")
    $start.EnvironmentVariables['HERDR_APP_HOME'] = $Target
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        $process = [Diagnostics.Process]::Start($start)
        try {
            $stdout = $process.StandardOutput.ReadToEndAsync()
            $stderr = $process.StandardError.ReadToEndAsync()
            if (-not $process.WaitForExit(10000)) { $process.Kill(); throw 'The Herdr layout switch timed out.' }
            $reply = ($stderr.GetAwaiter().GetResult() + $stdout.GetAwaiter().GetResult()).Trim()
            if ($process.ExitCode -eq 0) { Write-Output "Selected the $Name layout."; return }
        } finally { $process.Dispose() }
        if ($reply -match 'no Herdr window at [\s\S]*\(os error (2|61|111|10061)\)') {
            $null = Get-PathKind $sharedFile
            $settings = Read-ConfigObject $sharedFile
            $settings['layout'] = $Name
            Write-ConfigObject $sharedFile $settings
            Write-Output "Herdr will open with the $Name layout."
            return
        }
        if ($attempt -ne 3) { Start-Sleep -Milliseconds 250 }
    }
    throw "Could not select the $Name layout: $reply"
}

function Register-UpdateSource([string] $State) {
    $file = Join-Path $State 'update-source.json'
    $isCheckout = $false
    if (Get-Command git -ErrorAction SilentlyContinue) {
        try {
            $prefix = & git -C $PSScriptRoot rev-parse --show-prefix 2>$null
            $isCheckout = $LASTEXITCODE -eq 0 -and -not $prefix
        } catch {}
    }
    if ($isCheckout) {
        $releaseRepo = (& git -C $PSScriptRoot config --local --get my-herdr-mod.release-repo 2>$null)
        if (-not $releaseRepo -or $LASTEXITCODE -ne 0) { $releaseRepo = '' }
        Write-ConfigObject $file @{checkout = $PSScriptRoot; releaseRepo = [string]$releaseRepo}
    } elseif ([IO.File]::Exists($file)) { [IO.File]::Delete($file) }
}

function Invoke-UpdateGit([string[]] $Arguments) {
    & git -C $PSScriptRoot @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Git $($Arguments[0]) failed during the update." }
}

function Invoke-ApprovedUpdate([string] $Target, [string] $ApprovedRevision) {
    $state = Join-Path $Target $stateName
    if ((Get-PathKind $state) -ne 'directory') { throw 'Install My Herdr MOD before updating.' }
    $lockPath = Join-Path $state 'update-lock'
    $null = Get-PathKind $lockPath
    $lock = [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None')
    $result = Join-Path $state 'update-status.json'
    $started = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    $updateStatus = @{revision = $ApprovedRevision; status = 'running'; started = $started}
    $oldPrompt = $env:GIT_TERMINAL_PROMPT
    try {
        Write-ConfigObject $result $updateStatus
        Invoke-Deployment $Target 'update'
        if (@(Invoke-UpdateGit @('status', '--porcelain')).Count) { throw 'Commit or save the checkout changes before updating.' }
        $env:GIT_TERMINAL_PROMPT = '0'
        $releaseRepo = & git -C $PSScriptRoot config --local --get my-herdr-mod.release-repo
        if ($releaseRepo) {
            if ($releaseRepo -cne (Invoke-UpdateGit @('config', '--local', '--get', 'remote.origin.url'))) {
                throw 'The published release source has changed.'
            }
            Invoke-UpdateGit @('fetch', '--quiet', '--no-tags', 'origin', $ApprovedRevision)
        } else {
            Invoke-UpdateGit @('fetch', '--quiet', '--no-tags')
            Invoke-UpdateGit @('merge-base', '--is-ancestor', $ApprovedRevision, '@{upstream}')
        }
        Invoke-UpdateGit @('merge-base', '--is-ancestor', 'HEAD', $ApprovedRevision)
        Invoke-UpdateGit @('merge', '--ff-only', $ApprovedRevision)
        & (Get-Process -Id $PID).Path -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File $PSCommandPath sync -HerdrHome $Target
        if ($LASTEXITCODE -ne 0) { throw 'Deploying the approved update failed.' }
        $updateStatus.status = 'completed'
    } finally {
        $env:GIT_TERMINAL_PROMPT = $oldPrompt
        if ($updateStatus.status -eq 'running') { $updateStatus.status = 'failed' }
        try { Write-ConfigObject $result $updateStatus } finally { $lock.Dispose() }
    }
}

function Invoke-Deployment([string] $Target, [string] $Operation) {
    $newState = Join-Path $Target $stateName
    $previousState = Join-Path $Target $previousStateName
    $legacyState = Join-Path $Target $legacyStateName
    $state = $newState
    $entries = $currentEntries
    if (-not (Get-PathKind $newState)) {
        if (Get-PathKind $previousState) {
            $state = $previousState
            $entries = $previousEntries + $currentEntries
        } elseif (Get-PathKind $legacyState) {
            $state = $legacyState
            # Keep the original indices for interrupted upgrades from either older layout.
            $entries = $legacyEntries + $previousEntries + $currentEntries
        }
    }
    if ($Operation -in @('status', 'uninstall', 'disable-hooks') -and -not (Get-PathKind $state)) {
        Write-Output 'The workspace is not installed by this project.'
        return
    }
    $null = [IO.Directory]::CreateDirectory($Target)
    New-DeploymentDirectory $state
    $lockPath = Join-Path $state 'lock'
    if ((Get-PathKind $lockPath) -notin @($null, 'file')) { throw "Invalid lock file: $lockPath" }
    $windows = [Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT
    $share = if ($windows) { [IO.FileShare]::ReadWrite } else { [IO.FileShare]::None }
    $lock = [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', $share)
    try {
        if ($windows) { $lock.Lock(0, 1) }
        $staging = Join-Path $state 'staging'
        if ((Get-PathKind $staging) -eq 'directory') { Remove-Item -LiteralPath $staging -Recurse -Force }
        foreach ($parent in @('mods', 'layouts')) { New-DeploymentDirectory (Join-Path $Target $parent) }
        Restore-Deployment $Target $state
        Complete-AgentHookChanges $state
        $manifest = Read-ConfigObject (Join-Path $state 'manifest.json')
        Test-Manifest $manifest
        $conflicts = @(
            foreach ($entry in $entries) {
                $path = Join-Path $Target $entry
                if ((Get-EntryFingerprint $path $entry) -ne $manifest[$entry]) { $path }
            }
        )
        if ($conflicts.Count) { throw "These paths contain local changes or unmanaged files:`n  $($conflicts -join "`n  ")" }
        $active = $null
        if ($Operation -eq 'uninstall' -or ($Operation -eq 'sync' -and $state -ne $newState)) {
            $active = Get-SavedLayout $Target
        }
        if ($Operation -eq 'uninstall' -and $active -in @($layout, $previousPrefix, $legacyLayout)) {
            Set-HerdrLayout $Target 'main'
        }
        if ($Operation -in @('enable-hooks', 'disable-hooks', 'uninstall')) {
            Set-AgentHooks $Target $state ($Operation -eq 'enable-hooks')
            if ($Operation -ne 'uninstall') { return }
        }
        if ($Operation -eq 'status') {
            if (-not $manifest.Count) { Write-Output 'The workspace is not installed.' }
            elseif (Test-ConfigEqual $manifest (Get-SourceManifest)) { Write-Output 'The installed workspace matches this checkout.' }
            else { Write-Output 'The checkout differs from the installed workspace. Run sync to apply it.' }
            return
        }
        if ($Operation -in @('sync', 'update') -and -not $manifest.Count) { throw 'The workspace is not installed. Run install to enable it.' }
        if ($Operation -eq 'update') { return }
        $desired = if ($Operation -eq 'uninstall') { [ordered]@{} } else { Get-SourceManifest }
        if ($state -ne $newState -and $Operation -ne 'uninstall' -and [IO.File]::Exists((Join-Path $state 'agent-hooks.json'))) {
            Set-AgentHooks $Target $state $true $true
        }
        Copy-Deployment $Target $state $manifest $desired
        if ($Operation -eq 'uninstall') {
            [IO.File]::Delete((Join-Path $state 'update-source.json'))
            [IO.File]::Delete((Join-Path $state 'update-status.json'))
            Write-Output "$layout is unplugged from $Target"
        }
        else {
            if ([IO.File]::Exists((Join-Path $state 'agent-hooks.json'))) { Set-AgentHooks $Target $state $true }
            if ($state -ne $newState) {
                if ($state -eq $previousState -or $manifest["layouts/$previousPrefix.json"]) {
                    Copy-SavedPresentation $Target $previousPrefix $previousPrefix
                } else {
                    Copy-SavedPresentation $Target $legacyPrefix $legacyLayout
                }
                $lock.Dispose()
                $lock = $null
                Move-DeploymentPath $state $newState
            }
            Register-UpdateSource $newState
            Write-Output "$layout is ready in $Target"
            if ($Operation -eq 'install' -or $active -in @($previousPrefix, $legacyLayout)) {
                Set-HerdrLayout $Target $layout
            }
        }
    } finally { if ($lock) { $lock.Dispose() } }
}

try {
    if (-not $HerdrHome) { $HerdrHome = $env:HERDR_APP_HOME }
    if (-not $HerdrHome) {
        $config = if ($env:XDG_CONFIG_HOME) { $env:XDG_CONFIG_HOME } else { Join-Path $HOME '.config' }
        $HerdrHome = Join-Path $config 'herdr-app'
    }
    $HerdrHome = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($HerdrHome)
    if ($HerdrHome -eq $PSScriptRoot) { throw 'Use a Herdr app home separate from this Git checkout.' }
    if ($Background) {
        $hostPath = (Get-Process -Id $PID).Path
        if ($Command -eq 'update' -and $Revision) {
            $arguments = "-NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File `"$PSCommandPath`" update -HerdrHome `"$HerdrHome`" -Revision $Revision"
        } elseif ($Command -eq 'uninstall' -and -not $Revision) {
            $arguments = "-NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File `"$PSCommandPath`" uninstall -HerdrHome `"$HerdrHome`""
        } else {
            throw '-Background requires update with -Revision, or uninstall.'
        }
        $startParams = @{FilePath = $hostPath; ArgumentList = $arguments}
        if ($env:OS -eq 'Windows_NT') { $startParams.WindowStyle = 'Hidden' }
        Start-Process @startParams
        return
    }
    if ($Revision) {
        if ($Command -ne 'update') { throw '-Revision applies only to update.' }
        Invoke-ApprovedUpdate $HerdrHome $Revision
        return
    }
    if ($Command -eq 'update') {
        if (& git -C $PSScriptRoot config --local --get my-herdr-mod.release-repo) {
            throw 'Use the Herdr update prompt or run the installer from the latest GitHub Release.'
        }
        Invoke-Deployment $HerdrHome $Command
        & git -C $PSScriptRoot pull --ff-only
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        & (Get-Process -Id $PID).Path -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File $PSCommandPath sync -HerdrHome $HerdrHome
        exit $LASTEXITCODE
    }
    Invoke-Deployment $HerdrHome $Command
} catch {
    [Console]::Error.WriteLine("Herdr workspace: $_")
    exit 1
}
