#Requires -Version 7.3
param(
    [Parameter(Position = 0)]
    [ValidateSet('help', 'upgrade-check', 'sync-runtime', 'sync-env', 'doctor', 'start', 'stop', 'status', 'report', 'review', 'calendar-run', 'calendar-publish', 'calendar-resolve')]
    [string] $Action = 'help',
    [Parameter(Position = 1)]
    [ValidatePattern('^R-[0-9]{8}-[0-9]{3}\z')]
    [string] $ReportId,
    [ValidatePattern('^D[0-9]{1,2}=(approve|reject|revise|pending)\z')]
    [string[]] $Decide,
    [ValidatePattern('^D[0-9]{1,2}=[\s\S]+\z')]
    [string[]] $CommentOn,
    [string] $Comment,
    [ValidatePattern('^[a-zA-Z0-9._-]+\z')]
    [string] $Distribution = 'Ubuntu-24.04',
    [ValidatePattern('^[a-z_][a-z0-9_-]*\z')]
    [string] $LinuxUser = 'root',
    [ValidatePattern('^/[^\r\n]*\z')]
    [string] $Node = '/usr/local/bin/node',
    [ValidatePattern('^/[^\r\n]*\z')]
    [string] $RuntimeRoot = '/opt/wealth-farm/agent_loop',
    [ValidatePattern('^/[^\r\n]*\z')]
    [string] $Config = '/etc/wealth-farm/manager.json',
    [string] $EnvFile,
    [string] $CalendarPython,
    [string] $CalendarDatabase,
    [string] $CalendarUser,
    [string] $CalendarKeyFile,
    [string] $CalendarResult,
    [string] $CalendarBriefFile,
    [ValidatePattern('^CAL-[a-f0-9]{16}\z')]
    [string] $CalendarLocator,
    [string] $CalendarAt,
    [ValidatePattern('^wealth-farm-manager(?:-[a-zA-Z0-9_-]+)?\.service\z')]
    [string] $Unit = 'wealth-farm-manager.service'
)

$ErrorActionPreference = 'Stop'

if ($Action -eq 'help') {
    @'
Usage: manager.ps1 doctor|start|stop|status
    manager.ps1 upgrade-check -Config LinuxPath [-RuntimeRoot LinuxPath]
    manager.ps1 sync-runtime
    manager.ps1 sync-env [-EnvFile WindowsPath]
    manager.ps1 report R-YYYYMMDD-NNN
    manager.ps1 review R-YYYYMMDD-NNN [-Decide D1=approve] [-CommentOn D1=TEXT] [-Comment TEXT]
    manager.ps1 calendar-run -Config LinuxPath -CalendarPython Exe -CalendarDatabase WindowsPath -CalendarUser UserId -CalendarKeyFile WindowsPath [-CalendarResult WindowsPath]
    manager.ps1 calendar-publish -Config LinuxPath -CalendarPython Exe -CalendarDatabase WindowsPath -CalendarUser UserId -CalendarKeyFile WindowsPath [-CalendarResult WindowsPath] [-CalendarBriefFile WindowsPath]
    manager.ps1 calendar-resolve -CalendarLocator CAL-ID -CalendarPython Exe -CalendarDatabase WindowsPath -CalendarUser UserId -CalendarKeyFile WindowsPath [-CalendarAt ISO-TIMESTAMP]

Options: -Distribution, -LinuxUser, -RuntimeRoot, -Node, -Config, -Unit.
Lifecycle commands use an existing WSL systemd unit. No unit install or enable.
Defaults select the historical pilot. For another instance, pass the matching
-Config and -Unit to status or stop.
start requires explicit -Config and -Unit; the historical pilot cannot be started here.
upgrade-check verifies the selected configuration and state stay outside the deployment.
sync-runtime copies the current checkout into a dedicated Linux runtime directory.
The unit must be stopped. It retains the previous runtime and never starts the unit.
sync-env copies only gateway settings from .env and .env.local (or -EnvFile)
to a root-only manager.env next to -Config, without starting or reloading any service.
It requires llm_gateway_base_url (or LLM_BASE_URL) and a gateway key.
report exports current UTF-8 Markdown under temp/manager-review/.
Read the current report before review. Approving code can merge it into the
configured delivery checkout. Never use your main checkout in the config.
calendar-run reads the source via a Windows-only backup, sends only anonymous
JSON, and archives at most one reminder per UTC day. Use a dedicated disabled
Manager config with manager.calendarReports: true and initialized SQLite.
No model, background service, scheduler registration or plan writes.
calendar-publish sends the same read-only projection to an explicit Manager
config with manager.calendarWork: true. It does not wake the host or write a report.
'@
    exit 0
}

if (-not $RuntimeRoot.EndsWith('/agent_loop', [StringComparison]::Ordinal)) { throw '-RuntimeRoot must end with /agent_loop.' }
$managerEntry = "$($RuntimeRoot.Substring(0, $RuntimeRoot.Length - '/agent_loop'.Length))/src/ai_harness/manager/runtime/main.ts"

function Invoke-WslCommand([string[]] $Arguments, [string] $InputText) {
    $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
    $startInfo.FileName = (Get-Command wsl.exe -CommandType Application -TotalCount 1).Source
    $startInfo.UseShellExecute = $false
    $startInfo.RedirectStandardOutput = $true
    $startInfo.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    if ($InputText) {
        $startInfo.RedirectStandardInput = $true
        $startInfo.StandardInputEncoding = [System.Text.UTF8Encoding]::new($false)
    }
    foreach ($argument in (@('--distribution', $Distribution, '--user', $LinuxUser, '--exec') + $Arguments)) {
        $startInfo.ArgumentList.Add($argument)
    }
    $process = [System.Diagnostics.Process]::Start($startInfo)
    try {
        if ($InputText) {
            $process.StandardInput.Write($InputText)
            $process.StandardInput.Close()
        }
        $stdout = $process.StandardOutput.ReadToEnd()
        $process.WaitForExit()
        [pscustomobject]@{ ExitCode = $process.ExitCode; Text = $stdout }
    } finally {
        $process.Dispose()
    }
}

function Invoke-ManagerCommand([string[]] $Arguments) {
    Invoke-HostCommand (@('manager') + $Arguments)
}

function Invoke-HostCommand([string[]] $Arguments) {
    Invoke-WslCommand (@($Node, '--experimental-strip-types', '--disable-warning=ExperimentalWarning', $managerEntry) + $Arguments + @('--config', $Config))
}

function Write-CommandResult($Result) {
    if ($Result.Text) { Write-Output $Result.Text.TrimEnd("`r", "`n") }
}

function Assert-ManagerUnitBinding([string] $ExecStart) {
    $expectedEntry = [regex]::Escape("$managerEntry manager serve --config $Config")
    if ($ExecStart.Trim() -cnotmatch "^\{ path=[^;]+; argv\[\]=[^ ;]+ (?:--experimental-strip-types )?(?:--disable-warning=ExperimentalWarning )?$expectedEntry ; ignore_errors=no ; [^}]*\}$") {
        throw "The unit is not bound to the selected runtime and config: $Unit. Specify the matching -Config and -Unit."
    }
}

if ($Action -notin @('report', 'review') -and ($ReportId -or $Decide -or $CommentOn -or $Comment)) {
    throw 'Report and review options require the corresponding action.'
}

if ($Action -eq 'start' -and (-not $PSBoundParameters.ContainsKey('Config') -or -not $PSBoundParameters.ContainsKey('Unit') -or
    $Config -eq '/etc/wealth-farm/manager.json' -or $Unit -eq 'wealth-farm-manager.service')) {
    throw 'Start requires an explicit non-pilot -Config and -Unit.'
}

if ($Action -eq 'sync-env') {
    $sources = if ($EnvFile) {
        (Resolve-Path -LiteralPath $EnvFile).ProviderPath
    } else {
        foreach ($name in @('.env', '.env.local')) {
            $candidate = Join-Path $PSScriptRoot $name
            if (Test-Path -LiteralPath $candidate -PathType Leaf) { $candidate }
        }
    }
    if (-not $sources) { throw 'No .env or .env.local found; specify -EnvFile.' }
    $linuxSources = foreach ($source in $sources) {
        $mapped = Invoke-WslCommand @('/usr/bin/wslpath', '-a', $source)
        if ($mapped.ExitCode -ne 0) { exit $mapped.ExitCode }
        $mapped.Text.TrimEnd("`r", "`n")
    }
    $script = Join-Path $PSScriptRoot 'src/ai_harness/manager/sync-env.mjs'
    $linuxScript = Invoke-WslCommand @('/usr/bin/wslpath', '-a', $script)
    if ($linuxScript.ExitCode -ne 0) { exit $linuxScript.ExitCode }
    $result = Invoke-WslCommand (@($Node, $linuxScript.Text.TrimEnd("`r", "`n"), $Config) + @($linuxSources))
    Write-CommandResult $result
    exit $result.ExitCode
}

if ($EnvFile) { throw '-EnvFile requires sync-env.' }

if ($Action -in @('calendar-run', 'calendar-publish', 'calendar-resolve')) {
    if ($CalendarBriefFile -and $Action -ne 'calendar-publish') { throw '-CalendarBriefFile requires calendar-publish.' }
    if (-not ($CalendarPython -and $CalendarDatabase -and $CalendarUser -and $CalendarKeyFile)) {
        throw 'Calendar actions require -CalendarPython, -CalendarDatabase, -CalendarUser and -CalendarKeyFile.'
    }
    if ($Action -ne 'calendar-resolve' -and (-not $PSBoundParameters.ContainsKey('Config') -or $Config -eq '/etc/wealth-farm/manager.json' -or $CalendarLocator -or $CalendarAt)) {
        throw 'Calendar publication requires an explicit non-pilot -Config and does not resolve a locator.'
    }
    if ($Action -eq 'calendar-resolve' -and (-not $CalendarLocator -or $CalendarResult -or $PSBoundParameters.ContainsKey('Config'))) {
        throw 'calendar-resolve requires -CalendarLocator and never accepts a WSL config or result file.'
    }
    $databasePath = [IO.Path]::GetFullPath($CalendarDatabase, $PWD.ProviderPath)
    $keyPath = [IO.Path]::GetFullPath($CalendarKeyFile, $PWD.ProviderPath)
    $destination = if ($CalendarResult) { [IO.Path]::GetFullPath($CalendarResult, $PWD.ProviderPath) }
    $briefPath = if ($CalendarBriefFile) { [IO.Path]::GetFullPath($CalendarBriefFile, $PWD.ProviderPath) }
    if ($destination -and $destination -in @($databasePath, $keyPath, $briefPath)) { throw 'The calendar result must not overwrite an input file.' }
    $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
    $startInfo.FileName = (Resolve-Path -LiteralPath $CalendarPython).ProviderPath
    $startInfo.WorkingDirectory = $PSScriptRoot
    $startInfo.UseShellExecute = $false
    $startInfo.RedirectStandardOutput = $true
    $startInfo.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $startInfo.Environment['PYTHONDONTWRITEBYTECODE'] = '1'
    $calendarArgs = @('-m', 'src.ai_harness.manager.calendar_snapshot', '--database', $databasePath, '--user-id', $CalendarUser, '--key-file', $keyPath)
    if ($briefPath) { $calendarArgs += @('--brief-file', $briefPath) }
    if ($Action -eq 'calendar-resolve') {
        $calendarArgs += @('--resolve', $CalendarLocator)
        if ($CalendarAt) { $calendarArgs += @('--at', $CalendarAt) }
    }
    foreach ($argument in $calendarArgs) {
        $startInfo.ArgumentList.Add($argument)
    }
    $process = [System.Diagnostics.Process]::Start($startInfo)
    try {
        $snapshot = $process.StandardOutput.ReadToEnd()
        $process.WaitForExit()
        $code = $process.ExitCode
    } finally { $process.Dispose() }

    if ($Action -eq 'calendar-resolve') {
        Write-Output $snapshot.TrimEnd("`r", "`n")
        exit $code
    }

    if ($code -ne 0) {
        $outcome = '{"status":"read_failed"}'
    } else {
        $code = 2
        $publish = $Action -eq 'calendar-publish'
        $command = if ($publish) { 'calendar-publish' } else { 'calendar-report' }
        $unverified = if ($publish) { '{"status":"publication_unverified"}' } else { '{"status":"archive_unverified"}' }
        $outcome = $unverified
        try {
            if (-not $snapshot) { throw 'Calendar snapshot is empty.' }
            $result = Invoke-WslCommand @($Node, '--experimental-strip-types', '--disable-warning=ExperimentalWarning', $managerEntry,
                'manager', $command, '--config', $Config) $snapshot
            $delivery = ConvertFrom-Json -AsHashtable -InputObject $result.Text
            if ($delivery -is [System.Collections.IDictionary]) {
                $status = $delivery['status']
                $id = $delivery['reportId']
                if ($publish) {
                    if ($result.ExitCode -eq 0 -and $status -ceq 'published' -and $delivery['nodes'] -is [long] -and $delivery['nodes'] -in (0..500)) {
                        $code = 0
                        $outcome = @{ status = $status; nodes = $delivery['nodes']; createdAt = $delivery['createdAt'] } | ConvertTo-Json -Compress
                    } elseif ($result.ExitCode -eq 2 -and $status -cin @('stale_snapshot', 'partial_snapshot', 'older_snapshot')) {
                        $outcome = @{ status = $status } | ConvertTo-Json -Compress
                    }
                } elseif ($result.ExitCode -eq 0 -and $status -cin @('delivered', 'already_delivered') -and $id -is [string] -and $id -cmatch '^R-[0-9]{8}-[0-9]{3}\z') {
                    $code = 0
                    $outcome = @{ status = $status; reportId = $id } | ConvertTo-Json -Compress
                } elseif ($result.ExitCode -eq 0 -and $status -cin @('daily_limit', 'no_due_nodes')) {
                    $code = 0
                    $outcome = @{ status = $status } | ConvertTo-Json -Compress
                } elseif ($result.ExitCode -eq 2 -and $status -cin @('stale_snapshot', 'partial_snapshot')) {
                    $outcome = @{ status = $status } | ConvertTo-Json -Compress
                }
            }
        } catch { $outcome = $unverified }
    }
    if ($destination) {
        $partial = "$destination.$([guid]::NewGuid().ToString('N')).tmp"
        try {
            [IO.File]::WriteAllText($partial, "$outcome`n", [System.Text.UTF8Encoding]::new($false))
            [IO.File]::Move($partial, $destination, $true)
        } finally { [IO.File]::Delete($partial) }
    }
    Write-Output $outcome
    exit $code
}
if ($CalendarPython -or $CalendarDatabase -or $CalendarUser -or $CalendarKeyFile -or $CalendarResult -or $CalendarLocator -or $CalendarAt -or $CalendarBriefFile) {
    throw 'Calendar options require calendar-run, calendar-publish or calendar-resolve.'
}

if ($Action -in @('sync-runtime', 'upgrade-check')) {
    $source = Invoke-WslCommand @('/usr/bin/wslpath', '-a', $PSScriptRoot)
    if ($source.ExitCode -ne 0) { exit $source.ExitCode }
    $linuxSource = $source.Text.TrimEnd("`r", "`n")
}

if ($Action -eq 'upgrade-check') {
    $result = Invoke-WslCommand @($Node, '--experimental-strip-types', '--disable-warning=ExperimentalWarning',
        "$linuxSource/src/ai_harness/manager/runtime/main.ts", 'upgrade-check', '--config', $Config, '--runtime-root', $RuntimeRoot)
    Write-CommandResult $result
    exit $result.ExitCode
}

if ($Action -eq 'sync-runtime') {
    $sourceHead = git -C $PSScriptRoot rev-parse --verify HEAD
    if ($LASTEXITCODE -ne 0) { throw 'Unable to identify the source checkout.' }
    $sourceChanges = @(git -C $PSScriptRoot status --porcelain --untracked-files=normal -- agent_loop src/oneStopAgent src/ai_harness/manager/review_contract src/ai_harness/manager/runtime)
    if ($LASTEXITCODE -ne 0) { throw 'Unable to inspect runtime source changes.' }
    $sourceState = if ($sourceChanges.Count) { 'modified' } else { 'clean' }
    $result = Invoke-WslCommand @($Node, '--experimental-strip-types', "$linuxSource/src/ai_harness/manager/sync-runtime.mjs", $linuxSource, $RuntimeRoot, $Unit, $sourceHead, $sourceState, $Config)
    Write-CommandResult $result
    exit $result.ExitCode
}

if ($Action -eq 'doctor') {
    $result = Invoke-HostCommand @('doctor', '--wsl2')
    Write-CommandResult $result
    exit $result.ExitCode
}

if ($Action -eq 'status') {
    Write-Output "Config=$Config" "Unit=$Unit"
    $service = Invoke-WslCommand @('/usr/bin/systemctl', 'show', '--no-pager', '--property=LoadState,ActiveState,SubState,Result,ExecStart', $Unit)
    if ($service.ExitCode -ne 0) { exit $service.ExitCode }
    $properties = $service.Text.TrimEnd("`r", "`n") -split '\r?\n'
    if ($properties -ccontains 'LoadState=loaded') {
        Assert-ManagerUnitBinding (($properties -clike 'ExecStart=*') -creplace '^ExecStart=', '')
    } elseif ($properties -cnotcontains 'LoadState=not-found') {
        throw "Unable to verify the selected unit: $Unit ($($properties -clike 'LoadState=*'))."
    }
    $properties -cnotlike 'ExecStart=*'
    $result = Invoke-ManagerCommand @('status')
    Write-CommandResult $result
    exit $result.ExitCode
}

if ($Action -in @('start', 'stop')) {
    $service = Invoke-WslCommand @('/usr/bin/systemctl', 'show', '--property=LoadState', '--value', $Unit)
    if ($service.ExitCode -ne 0) { exit $service.ExitCode }
    if ($service.Text.Trim() -ne 'loaded') { throw "Install the configured systemd unit first: $Unit" }
    $binding = Invoke-WslCommand @('/usr/bin/systemctl', 'show', '--no-pager', '--property=ExecStart', '--value', $Unit)
    if ($binding.ExitCode -ne 0) { exit $binding.ExitCode }
    Assert-ManagerUnitBinding $binding.Text

    if ($Action -eq 'start') {
        $check = Invoke-HostCommand @('doctor', '--wsl2')
        Write-CommandResult $check
        if ($check.ExitCode -ne 0) { exit $check.ExitCode }
    }

    $setting = Invoke-ManagerCommand @($Action)
    Write-CommandResult $setting
    if ($Action -eq 'start' -and $setting.ExitCode -ne 0) { exit $setting.ExitCode }
    $result = Invoke-WslCommand @('/usr/bin/systemctl', $Action, $Unit)
    Write-CommandResult $result
    if ($result.ExitCode -ne 0) {
        if ($Action -eq 'start') { Write-CommandResult (Invoke-ManagerCommand @('stop')) }
        exit $result.ExitCode
    }
    if ($setting.ExitCode -ne 0) { exit $setting.ExitCode }

    if ($Action -eq 'stop') {
        $state = Invoke-WslCommand @('/usr/bin/systemctl', 'show', '--property=ActiveState', '--value', $Unit)
        if ($state.ExitCode -ne 0) { exit $state.ExitCode }
        if ($state.Text.Trim() -ne 'inactive') { throw "Clean stop not confirmed for ${Unit}: $($state.Text.Trim())" }
        Write-Output "Stopped $Unit."
    } else {
        Write-Output "Start requested for $Unit. Use status to check host readiness."
    }
    exit 0
}

if (-not $ReportId) { throw "$Action requires a report ID. Run manager.ps1 help." }
if ($Action -eq 'review') {
    if (-not ($Decide -or $CommentOn -or $Comment)) { throw 'review requires a decision or comment.' }
    $reviewArguments = @('review', '--report', $ReportId)
    foreach ($decision in $Decide) { $reviewArguments += @('--decide', $decision) }
    foreach ($note in $CommentOn) { $reviewArguments += @('--comment-on', $note) }
    if ($Comment) { $reviewArguments += @('--comment', $Comment) }
    $result = Invoke-ManagerCommand $reviewArguments
    Write-CommandResult $result
    exit $result.ExitCode
}

if ($Decide -or $CommentOn -or $Comment) { throw 'Review options require the review action.' }
$result = Invoke-ManagerCommand @('report', '--report', $ReportId)
if ($result.ExitCode -ne 0) { exit $result.ExitCode }

$exportDirectory = Join-Path $PSScriptRoot 'temp/manager-review'
[void] [System.IO.Directory]::CreateDirectory($exportDirectory)
$reportPath = Join-Path $exportDirectory "$ReportId.md"
[System.IO.File]::WriteAllText($reportPath, $result.Text, [System.Text.UTF8Encoding]::new($false))
Write-Output $reportPath
exit 0