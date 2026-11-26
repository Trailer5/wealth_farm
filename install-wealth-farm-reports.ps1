#Requires -Version 7.3
param(
    [ValidateSet('Auto', 'VSCode', 'Cursor')]
    [string] $Editor = 'Auto',
    [switch] $Rebuild
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$vsix = Join-Path $PSScriptRoot 'temp/wealth-farm-manager-review.vsix'
$extension = Join-Path $PSScriptRoot 'src/ai_harness/manager/vscode'

function Test-CachedVsix($ExpectedManifest) {
    if (-not (Test-Path -LiteralPath $vsix -PathType Leaf)) { return $false }
    try {
        $archive = [IO.Compression.ZipFile]::OpenRead($vsix)
        try {
            $entry = $archive.GetEntry('extension/package.json')
            if (-not $entry) { return $false }
            $reader = [IO.StreamReader]::new($entry.Open())
            try {
                $cached = $reader.ReadToEnd() | ConvertFrom-Json
                return ($cached.publisher -ceq $ExpectedManifest.publisher -and
                    $cached.name -ceq $ExpectedManifest.name -and $cached.version -ceq $ExpectedManifest.version)
            } finally { $reader.Dispose() }
        } finally { $archive.Dispose() }
    } catch { return $false }
}

$editors = switch ($Editor) {
    'VSCode' { 'code' }
    'Cursor' { 'cursor' }
    default { 'code'; 'cursor' }
}
$commands = @(foreach ($cli in $editors) {
    Get-Command $cli -CommandType Application -TotalCount 1 -ErrorAction SilentlyContinue
})
if (-not $commands.Count) {
    throw "No editor CLI found on PATH (tried: $($editors -join ', '))."
}

$manifest = Get-Content -LiteralPath (Join-Path $extension 'package.json') -Raw | ConvertFrom-Json
if ($Rebuild -or -not (Test-CachedVsix $manifest)) {
    $npm = (Get-Command npm -CommandType Application -TotalCount 1).Source
    [void] [System.IO.Directory]::CreateDirectory((Split-Path -Parent $vsix))
    & $npm --prefix $extension ci
    if ($LASTEXITCODE -ne 0) { throw "npm ci failed (exit $LASTEXITCODE)." }
    & $npm --prefix $extension run package
    if ($LASTEXITCODE -ne 0) { throw "VSIX build failed (exit $LASTEXITCODE)." }
}

$vsix = (Get-Item -LiteralPath $vsix).FullName
$installArgs = @('--install-extension', $vsix, '--force')
$installed = $false
foreach ($command in $commands) {
    try {
        Write-Host "Installing Wealth Farm Reports with $($command.Name)..."
        & $command.Source @installArgs
        $exitCode = $LASTEXITCODE
        if ($exitCode -ne 0) { throw "CLI exited with code $exitCode." }
        $installed = $true
    } catch {
        Write-Warning "Installation with '$($command.Name)' failed: $($_.Exception.Message)"
    }
}

if ($installed) { exit 0 }
exit 1