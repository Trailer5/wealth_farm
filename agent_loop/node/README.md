# Standalone Linux Host

This is a standalone host for the generic runtime: single agent runs, developer
runs on a git repository, and a long-running manager. It does not import One-stop,
connect to MongoDB, or depend on the One-stop web service. Copying `agent_loop/`
is sufficient; running it needs no npm dependencies or TypeScript build.

## Prerequisites

- **Platform:** Linux with cgroup resource controls and namespaces, including
  user namespaces for Developer.
- **Node.js:** 22.6 or newer; use 22.13+ for SQLite and Manager.
- **System packages (Ubuntu/Debian):** `runc`, `python3`, POSIX `sh` and coreutils.
  Use systemd for the optional Manager service. Docker is not required.
- **Permissions and storage:** The trusted host runs as Linux root. Workspace and
  Manager use OCI Light (non-root); Developer uses Full (container root mapped
  to the same unprivileged host identity). The host needs writable state under
  `/run/agent-loop-oci` and bundles under `/var/lib/agent-loop-oci`.
  See [command lifetimes](../docs/worker-command-workspace.md). Put writable
  state on a local Linux filesystem. The host must be able to change
  workspace ownership to the sandbox UID/GID. `/var/tmp` must be writable for
  `doctor`; developer snapshots and the optional network proxy also need
  writable system temporary storage (`TMPDIR`, or `/tmp` by default on Linux).
  Keep the Manager state path and the proxy's temporary directory short enough
  for Unix-domain sockets; those filesystems must support sockets.
- **Model:** The host must reach an endpoint that supports tool calls through
  the Responses or Chat Completions API. Hostname resolution and, for HTTPS,
  certificate trust must work for the host's Node process. Supply credentials
  through named environment variables only if the endpoint requires them.
  See [Configure](#configure).
- **Git delivery only:** Developer runs need `git` and `tar` on the host's
  `PATH` to export snapshots, `git` on the sandbox's `PATH` to review and
  commit changes, and a writable checkout with at least one commit. A Manager
  without a configured repository does not need them. If Git rejects a checkout
  owned by another user, mark only that trusted path as `safe.directory` for
  the host account. Approvals that merge branches also need Git with
  `merge-tree --write-tree` support and a commit identity (`user.name` and
  `user.email`) available to the account running `manager review`. Set it in
  the target checkout before approving a report. If Git is configured to sign
  commits, the review process also needs access to the signer and signing key.
- **Target-project tools:** Builds and tests need the target project's own
  toolchain and dependencies available in the sandbox. The host does not install
  them. [Developer runs](#developer-runs) can mount dependencies read-only.
- **Browser tests only:** Playwright, its matching Linux Chromium build, and
  Chromium's shared libraries are optional. See [Playwright Chromium](#playwright-chromium).
- **Development only:** The [package manifest](../package.json) lists
  TypeScript and Node typings for type checking. The CLI itself needs no
  npm install or build.

## Configure

Copy `config.example.json` to a configuration file outside `agent_loop/`, for
example `/home/me/local-agent.json`. Paths are resolved
relative to that configuration file, not to the shell's working directory.
Choose your provider's actual model name. `model.api` is `responses` (default)
or `chat` for OpenAI-compatible chat completions; `baseUrl` is the API base,
without `/responses` or `/chat/completions`.

`model.apiKeyEnv` names an environment variable holding the Bearer token. Gateways
requiring another header can add a mapping such as
`"headersEnv": {"Ocp-Apim-Subscription-Key": "LOCAL_MODEL_KEY"}` inside `model`.
An optional `reasoningEffort` is passed to the selected API. Set secret values
locally in the invoking environment, never in the JSON file. For an unauthenticated
local model, omit `apiKeyEnv`.

Optional `lightModel` uses the same keys as `model`, with its own named
credentials. It handles context summaries and light-model delegates when used;
without it the main model is used. The Node and Web hosts use the shared context budget by
default. Set `contextBudget` to a validated budget object (for example,
`{"maxChars":400000,"keepRecentToolResults":6}`) to override it, or to `null`
to disable context compaction.

Both model entries accept optional `requestTimeoutMs`, `maxRetries` and
`maxOutputTokens`. Omit them to use the provider adapter's defaults. `maxRetries`
may be `0`; output tokens are a per-response provider setting, not a run quota.

The host uses `/usr/bin` sandbox tools and UID/GID `65534` by default. An optional
`sandbox` object may override `uid`, `gid`, `runcBinary` (default `/usr/bin/runc`)
or resource settings (`memoryMb`, `tasksMax`,
`cpuQuotaPercent`, `tmpfsMb`, `maxFileMb`). `doctor`, Workspace and Developer use
the same settings. Remove legacy `bwrapBinary`, `systemdRunBinary` and
`systemctlBinary` overrides before upgrading. Keep the existing identity when reusing persistent workspaces.
Store custom tools outside the replaceable directory; `upgrade-check` checks
their resolved paths. `repository.identity` (`name` and `email`) applies to the
sandbox snapshot, and `repository.maxFileBytes` and `maxTotalBytes` override its
size budgets. Default secret exclusions always apply.

`skills` lists skill-parent directories to load explicitly. Keep custom skill
directories outside `agent_loop/`; the bundled `skills/` can be referenced by
its installed absolute path and is replaced with the runtime. Only listed skills
are copied into the workspace. An empty list loads none. Loading a skill does
not install its tools. For the bundled skills:

- [Data report](../skills/data-report/SKILL.md) uses Python's standard library
  and ordinary shell tools. Install extra analysis packages only if needed.
- [Python environment](../skills/python-environment/SKILL.md) uses `pip` and
  access to a package index or local wheels when installing missing packages.
- [Modern web guidance](../skills/modern-web-guidance/SKILL.md) uses `npx` or
  `pnpx` and requires npm registry access or a populated package cache.
- [Kernel issue debug](../skills/kernel-issue-debug/SKILL.md) uses Git and a
  local or reachable kernel source tree for source correlation. Symbol decoding
  additionally needs appropriate build artifacts and tools such as `gdb` or
  `addr2line`.

`network` defaults to false. With true, sandbox HTTP(S) uses the existing logged
Unix-socket egress proxy; direct sockets remain unavailable. The proxy refuses
loopback, link-local and the Linux host's own addresses.
Ship `src/network/egress-forwarder.py` with the runtime; the sandbox runs it
with the system Python and no extra Python packages. Clients inside the sandbox
must honor the proxy environment variables or be configured to use the proxy
explicitly. Node's proxy support depends on both version and API: on Node
24.4, `NODE_USE_ENV_PROXY=1` works for `fetch`, but not `node:http`. The host
can reach the model endpoint regardless of this sandbox setting.
An optional `egress` object can add `denyCidrs` or set `connectTimeoutMs` and
`idleTimeoutMs` for that proxy. It cannot grant exceptions to the default denials.

## Diagnose

From `agent_loop/` in a Linux root shell:

```sh
node --experimental-strip-types node/main.ts doctor --config /home/me/local-agent.json
```

Before replacing the runtime directory, run the read-only layout check:

```sh
node --experimental-strip-types node/main.ts upgrade-check --config /home/me/local-agent.json
```

Exit code 2 reports any configured paths inside the replaceable directory,
including links resolving into it. Move configuration and state explicitly before
upgrading such a deployment. The check never creates or moves state, and does
not replace release-specific migration instructions.

`doctor` makes no model calls. It checks the platform, Node version, root identity,
state storage and a real sandbox invocation: non-root uid, writable workspace,
hidden host files and denied direct network access. It does not verify model
connectivity or credentials, Git identity, or target-project tools. Failure exits
with code 2. It also runs automatically before `run` and `manager serve`. Fix a
failing check before running tasks; do not disable confinement to work around an
installation issue.

## Run and Continue

Create a request JSON file in your chosen location:

```json
{
  "input": "Read inputs/example.txt and write a summary to output/summary.md.",
  "sessionId": "example-session",
  "files": [
    {"source": "/home/me/Documents/example.txt", "target": "example.txt"}
  ]
}
```

Only explicitly named regular files are copied, to `inputs/<target>`. Use
absolute Linux source paths without traversal. The source is not mounted, and
edits in the workspace do not change the original. Do not select files containing
credentials or data you do not want sent to the configured model.

With the named model environment variables available to the root process:

```sh
node --experimental-strip-types node/main.ts run --config /home/me/local-agent.json --request /home/me/task.json
```

`npm run agent -- run ...` is equivalent when npm is installed. A Linux caller
may omit `--request` and send one request JSON on stdin instead.

Use the same `sessionId` in subsequent requests to continue the conversation and
workspace. Omit `files` to retain previous inputs; supplying the same target
replaces that input. Concurrent runs of the same session are refused. Omitting
`sessionId` creates a temporary workspace deleted after the run. Text files under
`output/` are returned as artifacts before cleanup.

Stdout is NDJSON: `run`, `event`, `artifact`, then `result`. Stderr contains the
run id and local trace/workspace paths. Exit codes: 0 completed; 1 a started run
did not complete; 2 configuration/request/preflight failure; 130 cancelled.
On Linux, SIGINT/SIGTERM stops the entire OCI instance, including detached
children, before releasing the workspace.

## State and Limits

- `dataDir/runs/<runId>.jsonl`: private diagnostics, including model responses,
  tool arguments/results and network records. Files have mode 0600. These may
  contain task data even though the host never deliberately logs model keys.
- `dataDir/workspaces/persistent/`: session workspaces and host-owned conversation
  metadata. The metadata is outside the sandbox mount.
- State, conversations and traces have no automatic retention cleanup in this
  host. Workspace reuse is not recovery of a previously interrupted tool call.
- Resource limits apply per OCI instance. A Developer and its collaborators
  share one instance, including its process, CPU and memory budgets.

## Background Observations

Every runtime run automatically produces `observations.usage` in its result and
the final `run_finished` trace record. This is a runtime capability, not a
deployment-specific audit script. It records model calls, input/output tokens,
cache reads/writes, reasoning tokens, reported cost, and reporting coverage,
grouped by agent, model and call purpose. Summaries, final answers at limits and
delegated runs are included once. The observation contains no prompt or tool
contents, and is produced even when the caller does not supply a trace sink.
The host persists it through the existing private trace files; no extra daemon
or model call is needed.

Read recorded observations from this host, including manager cycles:

```bash
npm run agent -- observe --config /home/me/local-agent.json --since 2026-11-19
```

Use repeated `--dir PATH` instead of `--config` to read other deployments' trace
directories. `--until ISO_DATE` excludes records at or after the given time.
The command returns JSON and needs no credentials, sandbox, or running manager.

`reportedCacheHitRate` applies only to input with reported cache metrics;
`tokenCoverage` shows how much known input has those metrics. Missing metrics
stay `null`, distinct from an explicitly reported zero. `overallCacheHitRate`
is available only when all calls report usage and cache metrics. Do not equate
a low total-input hit rate with failed reuse of an unchanged prefix.

Embedded hosts can consume `RunResult.observations`, attach `UsageObserver` to
their records, or call `readUsageObservations({ directories, since, until })`
from the public runtime API. Readers count only `model_call`, never the
cumulative result records. Old traces remain readable without inventing
missing metrics. Already-running processes need a normal restart to load new
runtime code.

## Developer Runs

Add a `repository` section to let `run` work on a git repository:

```json
"repository": {
  "path": "/home/me/project",
  "project": {"name": "My project", "layout": "service in src/, tests in tests/"},
  "exclude": ["^secrets/"],
  "dependencies": [{"source": "/home/me/project/node_modules", "target": "/opt/project/node_modules", "link": "node_modules"}]
}
```

A request with `"agent": "developer"` copies the committed files of HEAD (or of
`"base": "agent/..."`) into `repo/` of the workspace. Uncommitted changes, `.env`
files, keys, `node_modules` and build output stay out; `exclude` adds regular
expressions. `dependencies` are mounted read-only; `link` adds a symlink in
`repo/`. When the run ends, the agent's commits become a local branch
`agent/<date>-<session>` of the repository and a `changes.patch` artifact whose
summary names it. Nothing is pushed and the working tree is not touched; a later
run of the same `sessionId` moves the same branch.

### Playwright Chromium

Neither the standalone CLI nor Manager installs or requires a browser. For
Playwright tests, make the target project's Playwright package available in
the sandbox, for example through the `node_modules` mount above. From the target
project on the Linux host, use the same Playwright
version to install its Chromium and OS dependencies with
`npx playwright install --with-deps chromium`. Set `PLAYWRIGHT_BROWSERS_PATH`
when installing if you want a different cache location.

Add the Linux browser cache as another entry in `repository.dependencies`. Its
contents must be readable and executable by the sandbox user (UID 65534):

```json
{"source": "/home/me/.cache/ms-playwright", "target": "/opt/ms-playwright"}
```

The host does not forward the install-time environment variable. Use the mount
path in the worker's command, from the project checkout inside the sandbox:

```sh
PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright ./node_modules/.bin/playwright test
```

Configure the project to run its Chromium tests. When launching directly via
the Playwright API, use `chromiumSandbox: false` with the host's OCI
isolation still enabled. `doctor` does not test browser launch.

## Manager

A `manager` section turns the host into a long-running manager that plans work,
starts workers through `run` with the same config, reviews their results and
writes reports for the owner:

```json
"manager": {
  "owner": "me",
  "wakeIntervalMin": 60,
  "concurrency": 2,
  "landTests": ["tests/"],
  "environment": ["Reports are read by me; write them in Chinese."]
}
```

Other keys: `run`, `discovery`, `pauseAbovePendingReports`, `explorationShare`,
`workerMaxTurns`, `workerMaxToolCalls`, `workerMaxMinutes`, `stopGraceSec`. The
manager may change `wakeIntervalMin`, `discovery` and `concurrency` itself; it
rewrites the config file for that. Config updates, including `manager start`
and `manager stop`, replace the JSON file atomically, so the config's parent
directory must allow the invoking account to create and rename files.

Optional `cycleLimits` overrides `maxTurns`, `maxToolCalls` or `maxMinutes` for
the Manager itself, separately from its workers. The optional `developmentPolicy`
replaces the default failure assessment with `failureAssessment` (instruction
lines), or sets `maxReviewRounds` (default two). These prompt preferences do not
change the requirement for an independent review of the exact delivered commit.

State is under `dataDir/manager/`. Write the objectives the manager works toward
in `dataDir/manager/objectives.md`. Older deployments keep reports as Markdown
files until they explicitly enable SQLite.

```sh
node --experimental-strip-types node/main.ts manager serve  --config CONFIG
node --experimental-strip-types node/main.ts manager status --config CONFIG
node --experimental-strip-types node/main.ts manager review --config CONFIG --report R-20261118-001 --decide D1=approve --comment-on D2="needs a test"
node --experimental-strip-types node/main.ts manager wake   --config CONFIG
node --experimental-strip-types node/main.ts manager stop   --config CONFIG
```

Code delivery needs a successful, accepted independent task from a fresh
snapshot of the exact source commit. If the branch moves, start a new review
task for the new version. Continued workspaces do not prove a fresh review.

Approving a decision that lists branches squashes each pinned commit into the
checked-out branch. Conflicts, staged files, or uncommitted changes to affected
files block the merge. Approval is saved even if the merge fails. Remove the
blocker, return to the intended target branch, and repeat the same
`manager review --report ID --decide D1=approve` to retry. A comment-only save
does not retry. The commit's approval trailers let a retry recognize an
already applied squash even if the process stopped before updating the archive.
The reviewed source is kept at `refs/agent-merged/<branch>`; an eligible branch
is deleted only if its current tip was merged. Old reports without fresh review
evidence remain readable; review the branch again and generate a new report to
merge it.

`stop` sets `manager.run` to false: the host finishes its work and waits until
`start`. To keep it running across crashes and boots, install the unit printed
by `manager unit`:

```sh
node --experimental-strip-types node/main.ts manager unit --config CONFIG > /etc/systemd/system/agent-loop-manager.service
# Model keys named in the config, as NAME=value lines:
install -d -m 700 /etc/agent-loop && install -m 600 /dev/null /etc/agent-loop/manager.env
systemctl daemon-reload && systemctl enable --now agent-loop-manager
```

### SQLite storage

Use Node.js 22.13+ (prefer the current LTS) with built-in `node:sqlite` and
SQLite FTS5 on a local disk. Ordinary agent runs do not use SQLite and do not
change their Node requirement. Before migration, stop the Manager, wait for the
host to exit, pause other writers such as web reviews, and back up the runtime
directory. A new directory can be initialized with the same command.

```sh
node --experimental-strip-types node/main.ts manager migrate --config CONFIG
node --experimental-strip-types node/main.ts manager report --config CONFIG --report R-20261118-001
```

`migrate` validates and publishes `dataDir/manager/manager.sqlite` only after
importing tasks, reports, audit, events and state. It leaves the original
files intact as a pre-migration snapshot. Once the database exists, all
Manager readers and writers use it; editing a legacy report file no longer
changes the report. Use `review` or a web editor to update a report and `report`
to export the Markdown. Warm reads use indexed summaries; statistics roll up
as records change. After manually changing Git branches, run
`manager reconcile-branches --config CONFIG` to refresh branch counts.

Keep the database and referenced artifact directories in the runtime backup.
For a live database, use SQLite's backup API rather than copying the main file
while it is in use. For a stopped host, stop all other writers as well before
copying the runtime directory. Restore to a new directory and check that
reports, audits and artifacts open before switching paths. Falling back to
the original files discards all post-migration changes; do not remove the
database as a routine rollback.

### Health monitors

Add `monitors` inside `manager` to check project-owned HTTP health endpoints.
No repository or additional service is required. The following times are an
example, not defaults; specify all three for each source:

```json
"monitors": [
  {
    "id": "web-health",
    "url": "http://127.0.0.1:10081/health",
    "intervalMs": 60000,
    "timeoutMs": 5000,
    "staleAfterMs": 180000
  }
]
```

Use the trusted host config, with a unique ID per endpoint. Use a new ID when
changing what a source monitors. The host checks immediately on start, then
waits `intervalMs` after each attempt. A GET returning 2xx is healthy; other
HTTP statuses are unhealthy. Redirects are not followed. Unreachable or
timed-out endpoints are unknown, not recovered. The host does not read the
response body for evidence. Do not put credentials in the endpoint URL.

`manager status` displays the last attempt, last valid observation, freshness
and latest incident, even when the host is stopped. A source's last state is
kept in `dataDir/manager/monitors/`. Fault and recovery changes wake the manager
and remain pending until a model cycle completes. Sampling continues when
development discovery is off, reports block new work, or the model fails. The
initial investigation can be linked to an incident ID; repeating that request
returns the existing task. The standalone host keeps the usual task admission
rules. Custom hosts can opt specific worker names in with
`monitorInvestigationAgents`, so an open incident can be investigated despite
development review backlog. This does not grant tool permissions or bypass
shared worker capacity. Observed recovery is independent of task completion.

Use `incident_id` when writing a report about a known monitoring incident.
Those reports do not count toward `pauseAbovePendingReports` or use the
development information-report cooldown. They cannot carry code deliverables,
and an update can replace only reports of the same incident. Existing reports
without an incident ID are treated as development reports. Report material
findings or owner decisions, not periodic healthy status.

Omit `monitors` to keep the previous workflow. Monitor config changes take
effect on the next host start; stopping the manager also stops sampling. This
is a health snapshot, not an external availability alert or log history.

For collection only, custom hosts can register a `HealthSource` with
`mode: "shadow"`. The host saves observations without waking the manager,
sending them to the model, or allowing incident investigations. A source may
return `{ result, evidence }` with only bounded, non-sensitive facts. Host status
keeps that snapshot as `lastEvidence` with its collection time; a failed read
updates `lastAttempt` to unknown without replacing the snapshot. A source may
also return a JSON `cursor`: it is saved atomically with the evidence, passed
back on the next `check`, and omitted from host status. Use it for bounded
progress markers, not log contents or credentials. The standalone CLI's HTTP
monitor configuration does not expose collection-only mode.

## Verification

See [standalone copy verification](../tests/README.md) for the offline smoke
command, test prerequisites and full package checks. Before replacing the
runtime, follow the [upgrade checklist](../README.md#覆盖升级).
