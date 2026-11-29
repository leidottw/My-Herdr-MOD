# Bootstrap My Herdr MOD on Windows PowerShell 5.1 or PowerShell 7.
& {
    $ErrorActionPreference = 'Stop'
    # GitHub release packaging fills this in with the publishing repository.
    $releaseRepo = ''
    $releaseRevision = ''
    if (-not $releaseRepo -and $env:MY_HERDR_MOD_RELEASE_REPO) { $releaseRepo = $env:MY_HERDR_MOD_RELEASE_REPO }
    if (-not $releaseRevision -and $env:MY_HERDR_MOD_RELEASE_REVISION) { $releaseRevision = $env:MY_HERDR_MOD_RELEASE_REVISION }
    $repository = if ($env:MY_HERDR_MOD_REPO) { $env:MY_HERDR_MOD_REPO } else { $releaseRepo }
    if (-not $repository -and $PSScriptRoot) {
        try { $repository = & git -C $PSScriptRoot remote get-url origin 2>$null } catch {}
    }
    if (-not $repository) { throw 'Set MY_HERDR_MOD_REPO or use install.ps1 from a published release.' }
    if (-not (Get-Command git -ErrorAction SilentlyContinue)) { throw 'Install Git before installing My Herdr MOD.' }

    $checkout = $env:MY_HERDR_MOD_CHECKOUT
    if (-not $checkout) {
        $data = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HOME '.local/share' }
        $checkout = Join-Path $data 'my-herdr-mod/source'
    }
    $checkout = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($checkout)
    $parent = Split-Path -Parent $checkout
    $null = [IO.Directory]::CreateDirectory($parent)
    $lock = [IO.File]::Open((Join-Path $parent '.my-herdr-mod-install.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
    $hostName = if ($PSVersionTable.PSEdition -eq 'Desktop') { 'powershell.exe' }
        elseif ([Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT) { 'pwsh.exe' }
        else { 'pwsh' }
    $hostPath = Join-Path $PSHOME $hostName
    try {
        if (-not (Test-Path -LiteralPath $checkout)) {
            $staging = Join-Path $parent ('.my-herdr-mod-' + [Guid]::NewGuid().ToString('N'))
            $null = [IO.Directory]::CreateDirectory($staging)
            $oldPrompt = $env:GIT_TERMINAL_PROMPT
            try {
                $env:GIT_TERMINAL_PROMPT = '0'
                $source = Join-Path $staging 'source'
                & git clone -- $repository $source
                if ($LASTEXITCODE -ne 0) { throw 'Could not clone My Herdr MOD.' }
                if (-not [IO.File]::Exists((Join-Path $source 'deploy.ps1'))) { throw 'The repository does not contain deploy.ps1.' }
                if ($releaseRevision -and $repository -ceq $releaseRepo) {
                    & git -C $source checkout --detach $releaseRevision
                    if ($LASTEXITCODE -ne 0) { throw 'Could not check out the published release.' }
                    & git -C $source config my-herdr-mod.release-repo $releaseRepo
                    if ($LASTEXITCODE -ne 0) { throw 'Could not register the published release.' }
                }
                [IO.Directory]::Move($source, $checkout)
            } finally {
                $env:GIT_TERMINAL_PROMPT = $oldPrompt
                Remove-Item -LiteralPath $staging -Recurse -Force
            }
        } else {
            $existing = Get-Item -LiteralPath $checkout -Force
            $origin = $null
            try { $origin = & git -C $checkout config --local --get remote.origin.url 2>$null } catch {}
            if (($existing.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $origin -cne $repository -or
                -not [IO.Directory]::Exists((Join-Path $checkout '.git')) -or -not [IO.File]::Exists((Join-Path $checkout 'deploy.ps1'))) {
                throw "Refusing to replace an existing directory: $checkout"
            }
            $registeredRelease = $null
            try { $registeredRelease = & git -C $checkout config --local --get my-herdr-mod.release-repo 2>$null } catch {}
            if ($LASTEXITCODE -ne 0) { $registeredRelease = $null }
            $changes = & git -C $checkout status --porcelain
            if (-not $releaseRevision -and -not $registeredRelease -and -not $changes) {
                $oldPrompt = $env:GIT_TERMINAL_PROMPT
                try {
                    $env:GIT_TERMINAL_PROMPT = '0'
                    & git -C $checkout pull --ff-only
                    if ($LASTEXITCODE -ne 0) { throw 'Could not update My Herdr MOD.' }
                } finally { $env:GIT_TERMINAL_PROMPT = $oldPrompt }
            }
        }
        & $hostPath -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File (Join-Path $checkout 'deploy.ps1') install
        if ($LASTEXITCODE -ne 0) { throw 'Could not deploy My Herdr MOD.' }
        if ($releaseRevision -and (& git -C $checkout config --local --get my-herdr-mod.release-repo) -ceq $releaseRepo -and
            (& git -C $checkout rev-parse HEAD) -cne $releaseRevision) {
            & $hostPath -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File (Join-Path $checkout 'deploy.ps1') update -Revision $releaseRevision
            if ($LASTEXITCODE -ne 0) { throw 'Could not deploy the published update.' }
        }
        if ($env:MY_HERDR_MOD_ENABLE_HOOKS -in @('1', 'true', 'yes')) {
            & $hostPath -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File (Join-Path $checkout 'deploy.ps1') enable-hooks
            if ($LASTEXITCODE -ne 0) { throw 'Could not enable Tasks hooks.' }
        }
    } finally { $lock.Dispose() }
}
