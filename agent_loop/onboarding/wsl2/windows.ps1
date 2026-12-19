[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Distribution,
    [Parameter(Mandatory = $true)][string]$LinuxRoot,
    [ValidateSet("doctor", "run")][string]$Command = "doctor",
    [string]$Config,
    [string]$RequestFile,
    [string]$Node = "node",
    [string[]]$ForwardEnv = @()
)

$ErrorActionPreference = "Stop"

if (-not $LinuxRoot.StartsWith("/") -or $LinuxRoot -match "^/mnt/[a-z](/|$)" -or $LinuxRoot.Contains("\")) {
    throw "LinuxRoot must be the agent_loop directory on the WSL2 Linux filesystem."
}
if ($Command -eq "run" -and (-not $Config -or -not $RequestFile)) {
    throw "run requires -Config and -RequestFile, both using Linux paths."
}
if ($Command -eq "doctor" -and $RequestFile) {
    throw "RequestFile is only valid for run."
}
foreach ($file in @($Config, $RequestFile)) {
    if ($file -and (-not $file.StartsWith("/") -or $file.Contains("\"))) {
        throw "Config and RequestFile must use absolute Linux paths."
    }
}

$distributionArgs = @("--distribution", $Distribution, "--user", "root")
$kernel = & wsl.exe @distributionArgs --exec uname -r
if ($LASTEXITCODE -ne 0 -or $kernel -notmatch "microsoft.*WSL2") {
    throw "Select a WSL2 distribution with a Linux kernel."
}
$wslArgs = $distributionArgs + @("--cd", $LinuxRoot,
    "--exec", $Node, "--experimental-strip-types", "--disable-warning=ExperimentalWarning",
    "node/main.ts", $Command)
if ($Config) { $wslArgs += @("--config", $Config) }
if ($RequestFile) { $wslArgs += @("--request", $RequestFile) }

$originalWslEnv = $env:WSLENV
try {
    $forwarded = @()
    foreach ($name in $ForwardEnv) {
        if ($name -notmatch "^[A-Za-z_][A-Za-z0-9_]*$" -or $name -eq "WSLENV") {
            throw "ForwardEnv must contain environment variable names, not values."
        }
        if (-not [Environment]::GetEnvironmentVariable($name)) {
            throw "Required environment variable is missing: $name"
        }
        $forwarded += "$name/u"
    }
    $env:WSLENV = (@($originalWslEnv) + $forwarded | Where-Object { $_ }) -join ":"
    & wsl.exe @wslArgs
    $code = $LASTEXITCODE
}
finally {
    $env:WSLENV = $originalWslEnv
}
exit $code