# Windows PowerShell 5.1 and PowerShell 7 installer for the personal Herdr workspace.
param(
    [Parameter(Mandatory, Position = 0)]
    [ValidateSet('install', 'sync', 'update', 'status', 'uninstall', 'enable-hooks', 'disable-hooks')]
    [string] $Command,
    [Alias('Home')][string] $HerdrHome
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'agent-hooks.ps1')

$layout = 'leidottw-workspace'
$entries = @('mods/leidottw-agents', 'mods/leidottw-tabs', 'mods/leidottw-tasks', "layouts/$layout.json")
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
    if ($Manifest -isnot [Collections.IDictionary] -or ($Manifest.Count -and $Manifest.Count -ne $entries.Count)) {
        throw 'Invalid deployment manifest.'
    }
    if ($Manifest.Count) {
        foreach ($entry in $entries) {
            if ($Manifest[$entry] -isnot [string] -or $Manifest[$entry] -cnotmatch '^[0-9a-f]{64}$') {
                throw 'Invalid deployment manifest.'
            }
        }
    }
}

function Get-SourceManifest {
    $manifest = [ordered]@{}
    foreach ($entry in $entries) {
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
        if ($Before[$entry] -and $entry.StartsWith('mods/')) {
            foreach ($name in $metadata) {
                $existing = Join-Path (Join-Path $Target $entry) $name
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

function Invoke-Deployment([string] $Target, [string] $Operation) {
    $state = Join-Path $Target '.leidottw-herdr-mods'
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
        Copy-Deployment $Target $state $manifest $desired
        if ($Operation -eq 'uninstall') { Write-Output "$layout is unplugged from $Target" }
        else {
            if ([IO.File]::Exists((Join-Path $state 'agent-hooks.json'))) { Set-AgentHooks $Target $state $true }
            Write-Output "$layout is ready in $Target"
        }
    } finally { $lock.Dispose() }
}

try {
    if (-not $HerdrHome) { $HerdrHome = $env:HERDR_APP_HOME }
    if (-not $HerdrHome) {
        $config = if ($env:XDG_CONFIG_HOME) { $env:XDG_CONFIG_HOME } else { Join-Path $HOME '.config' }
        $HerdrHome = Join-Path $config 'herdr-app'
    }
    $HerdrHome = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($HerdrHome)
    if ($HerdrHome -eq $PSScriptRoot) { throw 'Use a Herdr app home separate from this Git checkout.' }
    Invoke-Deployment $HerdrHome $Command
    if ($Command -eq 'update') {
        & git -C $PSScriptRoot pull --ff-only
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        & $PSCommandPath sync -HerdrHome $HerdrHome
        exit $LASTEXITCODE
    }
} catch {
    [Console]::Error.WriteLine("Herdr workspace: $_")
    exit 1
}
