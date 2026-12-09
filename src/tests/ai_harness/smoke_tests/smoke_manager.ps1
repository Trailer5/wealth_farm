#Requires -Version 7.3
param(
    [string] $Distribution = 'Ubuntu-24.04',
    [string] $Node = '/usr/local/bin/node',
    [switch] $WithDoctor,
    [switch] $WithSystemd,
    [switch] $WithOwnerReview,
    [switch] $WithCalendar,
    [switch] $WithCalendarScheduler,
    [string] $CalendarPython
)

$ErrorActionPreference = 'Stop'
if ($WithCalendarScheduler -and -not $WithCalendar) { throw '-WithCalendarScheduler requires -WithCalendar.' }
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '../../../..')).Path
$manager = Join-Path $repoRoot 'manager.ps1'
$reportId = 'R-20990101-001'
$reportPath = Join-Path $repoRoot "temp/manager-review/$reportId.md"
$calendarScratch = $null
$calendarTask = $null
if (Test-Path -LiteralPath $reportPath) { throw "Smoke report already exists: $reportPath" }
$dotenvFixture = Join-Path $repoRoot "temp/manager-smoke-$([guid]::NewGuid().ToString('N')).env"
[void] [System.IO.Directory]::CreateDirectory((Split-Path -Parent $dotenvFixture))
$wsl = (Get-Command wsl.exe -CommandType Application -TotalCount 1).Source
$wslArgs = @('--distribution', $Distribution, '--user', 'root', '--exec')
$linuxRoot = $null
$unitName = "wealth-farm-manager-smoke-$([guid]::NewGuid().ToString('N').Substring(0, 10)).service"
$unitLinked = $false

try {
    $linuxRoot = & $wsl @wslArgs /usr/bin/mktemp -d /var/tmp/wfm-XXXXXX
    if ($LASTEXITCODE -ne 0 -or $linuxRoot -cnotmatch '^/var/tmp/wfm-[a-zA-Z0-9]{6}\z') { throw 'Unable to create the isolated WSL smoke directory.' }
    $managerOptions = @{ Distribution = $Distribution; Node = $Node; RuntimeRoot = "$linuxRoot/runtime/agent_loop"; Config = "$linuxRoot/manager.json"; Unit = $unitName }
    & $manager sync-runtime @managerOptions
    if ($LASTEXITCODE -ne 0) { throw 'Unable to sync the checked-out runtime.' }

    @'
llm_gateway_api_key='fake # "quoted" \ $literal `tick`'
llm_gateway_base_url=https://gateway.invalid/v1
UNRELATED_SECRET=not-for-manager
LLM_API=responses
'@ | Set-Content -LiteralPath $dotenvFixture -Encoding utf8
    & $manager sync-env -EnvFile $dotenvFixture @managerOptions
    if ($LASTEXITCODE -ne 0) { throw 'Unable to synchronize the fixture gateway variables.' }

    $fixture = @'
import assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
const root = process.argv[2];
const runtime = `${root}/runtime/agent_loop`;
const adapter = `${root}/runtime/src/ai_harness/manager/runtime`;
for (const file of [`${runtime}/node/main.ts`, `${adapter}/main.ts`, `${adapter}/gateway.ts`]) {
    const mode = await stat(file);
    assert.equal(mode.uid, 0);
    assert.equal(mode.mode & 0o022, 0);
}
await assert.rejects(stat(`${root}/runtime/src/oneStopAgent`), { code: "ENOENT" });
const { ManagerStore } = await import(pathToFileURL(`${runtime}/src/manager/store.ts`).href);
const { parseHostConfig } = await import(pathToFileURL(`${adapter}/config.ts`).href);
const { systemdUnit } = await import(pathToFileURL(`${adapter}/manager.ts`).href);
const { createLocalModel, parseRunRequest, startLocalRun } = await import(pathToFileURL(`${adapter}/run.ts`).href);
assert.equal(JSON.parse(await readFile(`${adapter}/wealth-farm-runtime.json`, "utf8")).sha256.length, 64);
const dataDir = `${root}/state`;
const config = {
  model: { api: "chat", baseUrl: "http://127.0.0.1:1/v1", model: "smoke" },
  dataDir, network: false, manager: { run: false, discovery: false, concurrency: 1 },
};
const gatewayEnv = {
    WEALTH_FARM_MODEL_SOURCE: "gateway", llm_gateway_base_url: "https://gateway.invalid/v1",
    LLM_MODEL: "smoke-main", LLM_LIGHT_MODEL: "smoke-light", LLM_API_KEY: "fake-api-key",
};
await assert.rejects(() => createLocalModel(config, { ...gatewayEnv, LLM_API_KEY: undefined }), /gateway key is not configured/);
const captured = [];
globalThis.fetch = async (url, init) => {
    const headers = new Headers(init.headers);
    captured.push({ url: String(url), headers, body: JSON.parse(init.body) });
    if (captured.length === 1) return new Response("Missing required header", { status: 400 });
    return Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "smoke" }] }] });
};
const request = { messages: [{ role: "user", content: "smoke" }], tools: [] };
const signal = new AbortController().signal;
const primary = await createLocalModel(config, gatewayEnv);
const light = await createLocalModel(config, { ...gatewayEnv, LLM_SUBSCRIPTION_KEY: "fake-subscription" }, true);
assert.equal((await primary.generate(request, signal)).content, "smoke");
assert.equal((await light.generate(request, signal)).content, "smoke");
assert.deepEqual(captured.map(({ body }) => [body.model, body.reasoning.effort]), [["smoke-main", "xhigh"], ["smoke-main", "xhigh"], ["smoke-light", "low"]]);
assert.deepEqual(captured.map(({ headers }) => headers.get("ocp-apim-subscription-key")), ["fake-api-key", "fake-api-key", "fake-subscription"]);
for (const { url, headers } of captured) {
    assert.equal(url, "https://gateway.invalid/v1/responses");
    assert.equal(headers.get("authorization"), "Bearer fake-api-key");
}
console.log("Offline Wealth Farm Responses gateway, light model, dual headers and retry passed.");
const standalone = await startLocalRun(
    parseHostConfig({ ...config, dataDir: `${root}/standalone-state` }, root),
    parseRunRequest({ input: "Offline workspace smoke", agent: "workspace", limits: { maxTurns: 1, maxToolCalls: 1, maxMinutes: 1 } }),
    { signal, env: gatewayEnv },
);
try {
    let finished;
    for await (const event of standalone.events) if (event.type === "run_finished") finished = event;
    assert.equal(finished?.status, "completed");
    const trace = (await readFile(standalone.traceFile, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
    assert.equal(trace.find((event) => event.type === "run_finished")?.finalText, "smoke");
    assert.equal((await stat(standalone.traceFile)).mode & 0o777, 0o600);
} finally {
    await standalone.finish();
}
console.log("Offline standalone workspace run, answer and trace passed.");
await writeFile(`${root}/manager.json`, JSON.stringify(config));
await writeFile(`${root}/in-tree.json`, JSON.stringify({ ...config, dataDir: `${root}/runtime/src/state` }));
const unit = systemdUnit(`${root}/manager.json`, { node: process.execPath, stopGraceSec: 10 });
const envPath = `${root}/manager.env`;
const permissions = await stat(envPath);
assert.equal(permissions.mode & 0o777, 0o600);
assert.equal(permissions.uid, 0);
assert.deepEqual((await readFile(envPath, "utf8")).trimEnd().split("\n").map((line) => line.split("=", 1)[0]), ["llm_gateway_api_key", "llm_gateway_base_url", "LLM_API"]);
const verifyEnv = `${root}/verify-env.mjs`;
await writeFile(verifyEnv, `import assert from "node:assert/strict";
assert.equal(process.env.llm_gateway_api_key, 'fake # "quoted" \\u005c $literal \\u0060tick\\u0060');
assert.equal(process.env.llm_gateway_base_url, "https://gateway.invalid/v1");
assert.equal(process.env.LLM_API, "responses");
`);
await writeFile(`${root}/${process.argv[4]}`, unit.replace("/etc/agent-loop/manager.env", envPath).replace("[Service]\n", `[Service]\nUnsetEnvironment=WEALTH_FARM_MODEL_SOURCE\nExecStartPre=${process.execPath} ${verifyEnv}\n`));
const store = new ManagerStore(`${dataDir}/manager`);
await store.init();
const report = await store.createReport({
  title: "\u5ba1\u9605\u6837\u672c",
  draft: { summary: "Smoke only", decisions: [{ title: "Fixture", proposal: "Revise it" }] },
  tasks: [], now: new Date("2099-01-01T01:00:00Z"),
});
assert.equal(report.id, process.argv[3]);
if (process.argv[5] === "True") {
    const calendarDir = `${root}/calendar-state`;
    const calendarStore = new ManagerStore(`${calendarDir}/manager`);
    await calendarStore.init();
    await calendarStore.migrateToSQLite();
    await writeFile(`${root}/calendar.json`, JSON.stringify({ ...config, dataDir: calendarDir,
        manager: { ...config.manager, calendarReports: true } }));
    const workDir = `${root}/calendar-work-state`;
    await new ManagerStore(`${workDir}/manager`).init();
    await writeFile(`${root}/calendar-work.json`, JSON.stringify({ ...config, dataDir: workDir,
        manager: { ...config.manager, calendarWork: true } }));
}
'@
    $calendarEnabled = [string] $WithCalendar.IsPresent
    $fixture | & $wsl @wslArgs $Node --experimental-strip-types --input-type=module - $linuxRoot $reportId $unitName $calendarEnabled
    if ($LASTEXITCODE -ne 0) { throw 'Gateway smoke or report fixture creation failed.' }

    $layout = & $manager upgrade-check @managerOptions | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0 -or -not $layout.ok) { throw 'External state must survive upgrade.' }
    $inTree = $managerOptions.Clone()
    $inTree.Config = "$linuxRoot/in-tree.json"
    $layout = & $manager upgrade-check @inTree | ConvertFrom-Json
    if ($LASTEXITCODE -ne 2 -or $layout.ok -or $layout.issues[0].field -ne 'dataDir') { throw 'Upgrade preflight missed in-tree data.' }
    & $manager sync-runtime @inTree
    if ($LASTEXITCODE -eq 0) { throw 'Runtime sync replaced a deployment referenced by dataDir.' }
    Write-Output 'Read-only upgrade preflight and sync rejection passed.'

    if ($WithCalendar) {
        if (-not $CalendarPython) { throw '-WithCalendar requires -CalendarPython with the project dependencies installed.' }
        $CalendarPython = (Resolve-Path -LiteralPath $CalendarPython).ProviderPath
        $scratchName = "manager-calendar-smoke-$([guid]::NewGuid().ToString('N'))"
        $calendarScratch = Join-Path $repoRoot "temp/$scratchName"
        [void] [IO.Directory]::CreateDirectory($calendarScratch)
        $database = Join-Path $calendarScratch 'source.sqlite3'
        $keyFile = Join-Path $calendarScratch 'key.txt'
        $planFile = Join-Path $calendarScratch 'plan.json'
        $scheduledResult = Join-Path $calendarScratch 'result.json'
        $registrationReports = Join-Path $calendarScratch 'reports'
        $deadline = [DateTime]::UtcNow.AddDays(-1).ToString('yyyy-MM-ddTHH:mm:ss.123456Z')
        $marker = 'Calendar smoke private fixture'
        $plan = @{ title = $marker; objective = $marker; status = 'active'; reason = 'Isolated smoke'; source_refs = @('report:smoke');
            tasks = @(@{ task_id = 'private-calendar-node'; title = $marker; instruction = $marker; completion = $marker;
                schedule = @{ start = $deadline; timezone = 'UTC' } }) }
        [IO.File]::WriteAllText($planFile, ($plan | ConvertTo-Json -Depth 6))
        [IO.File]::WriteAllText($keyFile, ('ba' * 32))
        Push-Location -LiteralPath $repoRoot
        try {
            $registration = & $CalendarPython -m src.research_orchestration.cli plan-register --user-id 'user:default' --db-path $database --report-root $registrationReports --key 'calendar-smoke' --json $planFile
            if ($LASTEXITCODE -ne 0) { throw 'Unable to register the isolated calendar plan.' }
        } finally { Pop-Location }
        $sourceHash = (Get-FileHash -LiteralPath $database).Hash

        $calendarConfig = "$linuxRoot/calendar.json"
        $calendarOptions = $managerOptions.Clone()
        $calendarOptions.Config = $calendarConfig
        $sourceOptions = @{ CalendarPython = $CalendarPython; CalendarDatabase = $database; CalendarUser = 'user:default'; CalendarKeyFile = $keyFile }

        if ($WithCalendarScheduler) {
        $taskName = "wfm-$scratchName"
        $pwsh = (Get-Process -Id $PID).Path
        $arguments = @('-NoLogo', '-NoProfile', '-NonInteractive', '-File', $manager, 'calendar-run',
            '-Distribution', $Distribution, '-Node', $Node, '-RuntimeRoot', $calendarOptions.RuntimeRoot, '-Config', $calendarConfig,
            '-CalendarPython', $CalendarPython, '-CalendarDatabase', $database, '-CalendarUser', 'user:default',
            '-CalendarKeyFile', $keyFile, '-CalendarResult', $scheduledResult)
        if ($arguments -match '["\r\n]|\\$') { throw 'Unsupported scheduling argument in calendar smoke.' }
        $action = New-ScheduledTaskAction -Execute $pwsh -Argument (($arguments | ForEach-Object { '"' + $_ + '"' }) -join ' ') -WorkingDirectory $repoRoot
        $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::FromMinutes(2)) -MultipleInstances IgnoreNew
        $watcher = [IO.FileSystemWatcher]::new($calendarScratch, 'result.json')
        try {
            $identity = [Security.Principal.WindowsIdentity]::GetCurrent().Name
            $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddSeconds(8)
            Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -User $identity -RunLevel Limited | Out-Null
            $calendarTask = $taskName
            if (-not (Test-Path -LiteralPath $scheduledResult)) {
                [void] $watcher.WaitForChanged(([IO.WatcherChangeTypes]::Created -bor [IO.WatcherChangeTypes]::Renamed), 90000)
            }
            if (-not (Test-Path -LiteralPath $scheduledResult)) {
                $taskInfo = Get-ScheduledTaskInfo -TaskName $taskName
                throw "Scheduled calendar job did not write a result (task status: $($taskInfo.LastTaskResult))."
            }
        } finally { $watcher.Dispose() }
        $first = Get-Content -Raw -LiteralPath $scheduledResult | ConvertFrom-Json
        } else {
            $firstResult = & $manager calendar-run @calendarOptions @sourceOptions -CalendarResult $scheduledResult
            if ($LASTEXITCODE -ne 0) { throw 'Isolated calendar delivery failed.' }
            $first = $firstResult | ConvertFrom-Json
        }
        $result = & $manager calendar-run @calendarOptions @sourceOptions
        if ($LASTEXITCODE -ne 0) { throw 'Calendar refresh after scheduled delivery failed.' }
        $replay = $result | ConvertFrom-Json
        if ($first.status -ne 'delivered' -or $replay.status -ne 'already_delivered' -or $first.reportId -ne $replay.reportId) {
            throw "Calendar replay did not recover the archived report: $($first.status), $($replay.status)."
        }
        if ($sourceHash -ne (Get-FileHash -LiteralPath $database).Hash) { throw 'The Windows source database was modified.' }
        $entry = "$linuxRoot/runtime/src/ai_harness/manager/runtime/main.ts"
        $body = (& $wsl @wslArgs $Node --experimental-strip-types --disable-warning=ExperimentalWarning $entry manager report --config $calendarConfig --report $first.reportId) -join "`n"
        if ($LASTEXITCODE -ne 0) { throw 'Unable to read archived calendar report.' }
        if ($body -notmatch 'CAL-[a-f0-9]{16}' -or -not $body.Contains($deadline) -or $body.Contains($marker) -or $body.Contains('private-calendar-node')) {
            throw 'Calendar report did not preserve the anonymous node and exact deadline.'
        }
        $locator = [regex]::Match($body, 'CAL-[a-f0-9]{16}').Value
        $stamp = [regex]::Match($body, '(?<=日历快照：)[0-9T:.Z-]+').Value
        $locatedText = & $manager calendar-resolve @sourceOptions -CalendarLocator $locator -CalendarAt $stamp
        if ($LASTEXITCODE -ne 0) { throw "Local calendar resolver failed: $locatedText" }
        $located = $locatedText | ConvertFrom-Json
        if ($located.status -ne 'resolved' -or $located.node.task_id -ne 'private-calendar-node' -or $located.node.title -ne $marker -or
            $located.next_actions[0].operation -ne 'plan-show' -or $sourceHash -ne (Get-FileHash -LiteralPath $database).Hash) {
            throw 'The anonymous locator did not resolve to the original node without writes.'
        }
        $workOptions = $managerOptions.Clone()
        $workOptions.Config = "$linuxRoot/calendar-work.json"
        $briefFile = Join-Path $calendarScratch 'review.json'
        $brief = @{ node = $locator; deadline = $deadline; objective = 'Compare the authorized fixture dates';
            acceptance = 'State the difference with sources'; expiresAt = [DateTime]::UtcNow.AddMinutes(10).ToString('yyyy-MM-ddTHH:mm:ss.fffZ') }
        [IO.File]::WriteAllText($briefFile, (ConvertTo-Json -InputObject @($brief) -Compress))
        $published = & $manager calendar-publish @workOptions @sourceOptions -CalendarBriefFile $briefFile | ConvertFrom-Json
        if ($LASTEXITCODE -ne 0 -or $published.status -ne 'published' -or $published.nodes -ne 1) { throw 'Calendar work publication failed.' }
        $publishedText = (& $wsl @wslArgs /usr/bin/cat "$linuxRoot/calendar-work-state/manager/calendar-work.json") -join "`n"
        if ($LASTEXITCODE -ne 0 -or $publishedText.Contains($marker) -or $publishedText.Contains('private-calendar-node')) {
            throw 'Calendar work publication leaked original plan content.'
        }
        $snapshot = $publishedText | ConvertFrom-Json
        if ($snapshot.rows[0].review.acceptance -ne $brief.acceptance -or $sourceHash -ne (Get-FileHash -LiteralPath $database).Hash) {
            throw 'Approved calendar brief was not published without modifying the source.'
        }
        $unknownText = & $manager calendar-resolve @sourceOptions -CalendarLocator 'CAL-0000000000000000' -CalendarAt $stamp
        if ($LASTEXITCODE -ne 2 -or ($unknownText | ConvertFrom-Json).status -ne 'not_found') { throw 'Unknown locator was not rejected.' }
        $failedSource = $sourceOptions.Clone()
        $failedSource.CalendarDatabase = Join-Path $calendarScratch 'missing-source.sqlite3'
        $result = & $manager calendar-run @calendarOptions @failedSource | ConvertFrom-Json
        if ($LASTEXITCODE -eq 0 -or $result.status -ne 'read_failed') { throw 'Unreadable source must fail before archive.' }
        $failedArchive = $calendarOptions.Clone()
        $failedArchive.Config = "$linuxRoot/missing-calendar.json"
        $result = & $manager calendar-run @failedArchive @sourceOptions -CalendarResult $scheduledResult | ConvertFrom-Json
        $code = $LASTEXITCODE
        $record = Get-Content -Raw -LiteralPath $scheduledResult | ConvertFrom-Json
        if ($code -ne 2 -or $result.status -ne 'archive_unverified' -or $record.status -ne 'archive_unverified' -or @($record.PSObject.Properties).Count -ne 1) {
            throw 'Unverified archive must fail without persisting raw CLI errors.'
        }
        Write-Output 'Windows calendar snapshot, anonymous WSL archive and work publication, dedup and local node resolution passed.'
    }

    $exported = & $manager report $reportId @managerOptions
    if ($LASTEXITCODE -ne 0 -or $exported -ne $reportPath) { throw 'Report export failed.' }
    $title = "$([char]0x5ba1)$([char]0x9605)$([char]0x6837)$([char]0x672c)"
    if (-not ([System.IO.File]::ReadAllText($reportPath).Contains($title))) { throw 'Chinese report text did not round-trip.' }

    if ($WithOwnerReview) {
        $windowsNode = (Get-Command node.exe -CommandType Application -TotalCount 1).Source
        $transport = Join-Path $PSScriptRoot 'smoke_owner_review_transport.mts'
        & $windowsNode $transport "$linuxRoot/runtime/agent_loop" "$linuxRoot/manager.json" $reportId $title
        if ($LASTEXITCODE -ne 0) { throw 'Structured Owner review transport smoke failed.' }
    }

    $note = "$([char]0x4fee)$([char]0x8ba2) 'quotes' & spaces"
    & $manager review $reportId -Decide 'D1=revise' -CommentOn "D1=$note" @managerOptions
    if ($LASTEXITCODE -ne 0) { throw 'Review failed.' }
    $exported = & $manager report $reportId @managerOptions
    if ($LASTEXITCODE -ne 0 -or $exported -ne $reportPath) { throw 'Report refresh failed.' }
    $reviewed = [System.IO.File]::ReadAllText($reportPath)
    if (-not ($reviewed.Contains($note) -and $reviewed.Contains('revise'))) { throw 'Review was not written back as submitted.' }
    Write-Output 'Offline report export, review and refresh passed.'

    if ($WithDoctor) {
        & $manager doctor @managerOptions
        if ($LASTEXITCODE -ne 0) { throw 'Sandbox preflight failed.' }
    }

    if ($WithSystemd) {
        & $wsl @wslArgs /usr/bin/systemctl link --runtime "$linuxRoot/$unitName"
        if ($LASTEXITCODE -ne 0) { throw 'Unable to link the temporary systemd unit.' }
        $unitLinked = $true
        & $manager start @managerOptions
        if ($LASTEXITCODE -ne 0) { throw 'Temporary service start failed.' }
        $firstPid = & $wsl @wslArgs /usr/bin/systemctl show --property=MainPID --value $unitName
        if ($LASTEXITCODE -ne 0 -or $firstPid -notmatch '^[1-9][0-9]*$') { throw 'Temporary service has no main PID.' }
        & $manager sync-runtime @managerOptions
        if ($LASTEXITCODE -eq 0) { throw 'Runtime sync must refuse an active service.' }
        & $manager start @managerOptions
        if ($LASTEXITCODE -ne 0) { throw 'Repeated start failed.' }
        $secondPid = & $wsl @wslArgs /usr/bin/systemctl show --property=MainPID --value $unitName
        if ($LASTEXITCODE -ne 0 -or $firstPid -ne $secondPid) { throw 'Repeated start replaced the service process.' }
        $running = & $manager status @managerOptions | Out-String
        if ($LASTEXITCODE -ne 0 -or $running -notmatch 'ActiveState=active' -or $running -notmatch 'run: true; host: running') { throw $running }
        & $manager stop @managerOptions
        if ($LASTEXITCODE -ne 0) { throw 'Temporary service stop failed.' }
        $stopped = & $manager status @managerOptions | Out-String
        if ($LASTEXITCODE -ne 0 -or $stopped -notmatch 'ActiveState=inactive' -or $stopped -notmatch 'run: false; host: not running' -or $stopped -notmatch $reportId) { throw $stopped }
        Write-Output 'Offline systemd start, live sync rejection, repeated start, stop and retained status passed.'
        $alternate = $managerOptions.Clone()
        $alternate.Config = "$linuxRoot/alternate.json"
        & $wsl @wslArgs /usr/bin/cp -- $managerOptions.Config $alternate.Config
        if ($LASTEXITCODE -ne 0) { throw 'Unable to copy the fixture config.' }
        & $manager sync-runtime @alternate
        if ($LASTEXITCODE -ne 0) { throw 'Stopped service with external configuration must permit runtime refresh.' }
        & $wsl @wslArgs /usr/bin/cp -- $inTree.Config $managerOptions.Config
        if ($LASTEXITCODE -ne 0) { throw 'Unable to change the stopped unit config fixture.' }
        & $manager sync-runtime @alternate
        if ($LASTEXITCODE -ne 1) { throw 'Sync must reject the stopped unit with its own dataDir inside the deployment.' }
        Write-Output 'Stopped service refresh and bound-config sync rejection passed.'
    }
} finally {
    if ($calendarTask) {
        Stop-ScheduledTask -TaskName $calendarTask -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $calendarTask -Confirm:$false
    }
    if ($unitLinked) {
        & $wsl @wslArgs /usr/bin/systemctl stop $unitName
        if ($LASTEXITCODE -ne 0) { Write-Warning "Unable to stop smoke unit: $unitName" }
        & $wsl @wslArgs /usr/bin/systemctl disable --runtime $unitName
        if ($LASTEXITCODE -ne 0) { Write-Warning "Unable to unlink smoke unit: $unitName" }
    }
    if ($linuxRoot -cmatch '^/var/tmp/wfm-[a-zA-Z0-9]{6}\z') {
        & $wsl @wslArgs /usr/bin/rm -rf -- $linuxRoot
        if ($LASTEXITCODE -ne 0) { Write-Warning "Unable to remove smoke directory: $linuxRoot" }
    }
    Remove-Item -LiteralPath $dotenvFixture, $reportPath -ErrorAction SilentlyContinue
    if ($calendarScratch) { Remove-Item -LiteralPath $calendarScratch -Recurse -Force -ErrorAction SilentlyContinue }
}