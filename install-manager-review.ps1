#Requires -Version 7.3
param([switch] $Rebuild)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$vsix = Join-Path $PSScriptRoot 'temp/wealth-farm-manager-review.vsix'

if ($Rebuild -or -not (Test-Path -LiteralPath $vsix -PathType Leaf)) {
    $npm = (Get-Command npm -CommandType Application -TotalCount 1).Source
    $extension = Join-Path $PSScriptRoot 'src/ai_harness/manager/vscode'
    [void] [System.IO.Directory]::CreateDirectory((Split-Path -Parent $vsix))
    & $npm --prefix $extension ci
    if ($LASTEXITCODE -ne 0) { throw "npm ci failed (exit $LASTEXITCODE)." }
    & $npm --prefix $extension run package
    if ($LASTEXITCODE -ne 0) { throw "VSIX build failed (exit $LASTEXITCODE)." }
}

$vsix = (Get-Item -LiteralPath $vsix).FullName
$installArgs = @('--install-extension', $vsix, '--force')
$failed = $false
foreach ($cli in @('code', 'cursor')) {
    $command = Get-Command $cli -CommandType Application -TotalCount 1 -ErrorAction SilentlyContinue
    if (-not $command) {
        Write-Warning "'$cli' is not on PATH. Add the editor CLI to PATH and run this installer again."
        $failed = $true
        continue
    }

    try {
        Write-Host "Installing Wealth Farm Manager Review with $cli..."
        & $command.Source @installArgs
        $exitCode = $LASTEXITCODE
        if ($exitCode -ne 0) { throw "CLI exited with code $exitCode." }
    } catch {
        Write-Warning "Installation with '$cli' failed: $($_.Exception.Message)"
        $failed = $true
    }
}

if ($failed) { exit 1 }
exit 0