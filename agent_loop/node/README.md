# Standalone Host (Linux or Windows With WSL2)

This is a standalone host for the generic runtime: single agent runs, developer
runs on a git repository, and a long-running manager. The Wealth Farm checkout
includes the One-stop model gateway adapter in `src/oneStopAgent/` alongside
`agent_loop/`. Deploy both with `manager.ps1 sync-runtime` from the Wealth Farm
root. There is no dependency on the One-stop web service, MongoDB, npm
dependencies, or a TypeScript build.

Windows launches the **entire host inside WSL2**. Model requests, conversation
state, workspace files, the egress proxy and sandbox supervision all run there.
Commands are Linux commands in bubblewrap, not native Windows commands. The
PowerShell launcher does not execute model-produced text on Windows.
On Windows, keep WSL alive independently of this service. See the
[Wealth Farm deployment guide](../../docs/modules/7-接口/AI%20API与harness模块.md#windows-主机保活).

## Prerequisites

- **Platform:** Native Linux or a WSL2 Linux distribution, with systemd enabled
  and running. The kernel and service environment must allow bubblewrap
  namespaces and systemd scopes with cgroup resource controls. WSL1 is rejected.
  A Windows VM also needs nested virtualization exposed by its host.
- **Node.js:** 22.6 or newer on the Linux host or inside WSL2. Prefer a current
  LTS release. Node installed only on Windows does not count.
- **System packages (Ubuntu/Debian):** `bubblewrap`, `systemd`, `util-linux`
  and `python3`, plus the usual POSIX `sh` and coreutils (`id`, `touch`).
  The host uses `/usr/bin/bwrap`, `/usr/bin/systemd-run`, `/usr/bin/systemctl`,
  `/usr/bin/prlimit`, `/usr/bin/setpriv`, and `/usr/bin/python3`. The standalone
  host uses bubblewrap, not Docker.
- **Permissions and storage:** The trusted host runs as Linux root. Agent
  commands run as uid/gid 65534, without capabilities, inside a separate
  process/network namespace and systemd scope. Put the runtime and writable
  state on a Linux filesystem, not under `/mnt/c`. State also rejects DrvFS/9p
  filesystems and symbolic links to them. The host must be able to change
  workspace ownership to the sandbox UID/GID. `/var/tmp` must be writable for
  `doctor`; developer snapshots and the optional network proxy also need
  writable system temporary storage (`TMPDIR`, or `/tmp` by default on Linux).
  Keep the Manager state path and the proxy's temporary directory short enough
  for Unix-domain sockets; those filesystems must support sockets. Use a
  dedicated distribution if you do not want to share your normal WSL environment.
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

Installation, enabling systemd, distribution restarts and Windows feature changes
are manual prerequisites. The launcher never installs or enables anything.
The target-machine preparation and validation performed separately are recorded below.

## Configure

Copy `config.example.json` to your own configuration file. Paths are resolved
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

`skills` lists skill-parent directories to load explicitly. Only those skills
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
loopback, link-local and the Linux host's own addresses. It is not a Windows
firewall and does not promise to exclude every address of the Windows machine.
Ship `src/network/egress-forwarder.py` with the runtime; the sandbox runs it
with the system Python and no extra Python packages. Clients inside the sandbox
must honor the proxy environment variables or be configured to use the proxy
explicitly. Node's proxy support depends on both version and API: on Node
24.4, `NODE_USE_ENV_PROXY=1` works for `fetch`, but not `node:http`. The host
can reach the model endpoint regardless of this sandbox setting.

## Diagnose

From `agent_loop/` in a Linux root shell (add `--wsl2` inside WSL2 to require that kernel):

```sh
node --experimental-strip-types node/main.ts doctor --config /home/me/local-agent.json
```

Or from Windows PowerShell, using the launcher copied with the runtime:

```powershell
.\windows.ps1 -Distribution Ubuntu -LinuxRoot /home/me/agent_loop -Command doctor -Config /home/me/local-agent.json
```

`LinuxRoot` is the directory containing the runtime's `node/` and `src/` folders.
`Config` and `RequestFile` are absolute **Linux** paths. A request file may live
under `/mnt/c` if convenient; the runtime and state must not. The launcher uses
the selected distribution as root and argument arrays, without a shell command
string. `-Node /absolute/path/to/node` can select an installation not in root's PATH.

`doctor` makes no model calls. It checks the kernel, Node version, root identity,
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
    {"source": "/mnt/c/Users/me/Documents/example.txt", "target": "example.txt"}
  ]
}
```

Only explicitly named regular files are copied, to `inputs/<target>`. Relative,
traversing and Windows-style paths are rejected. The source is not mounted, and
edits in the workspace do not change the original. Do not select files containing
credentials or data you do not want sent to the configured model.

In WSL2, with the named model environment variables available to the root process:

```sh
node --experimental-strip-types node/main.ts run --wsl2 --config /home/me/local-agent.json --request /home/me/task.json
```

`npm run agent -- run ...` is equivalent when npm is installed. A Linux caller
may omit `--request` and send one request JSON on stdin instead.

From Windows, if `LOCAL_MODEL_KEY` is already set in that PowerShell environment:

```powershell
.\windows.ps1 -Distribution Ubuntu -LinuxRoot /home/me/agent_loop -Command run -Config /home/me/local-agent.json -RequestFile /home/me/task.json -ForwardEnv LOCAL_MODEL_KEY
```

`ForwardEnv` contains names, not values. It temporarily adds the selected names
to `WSLENV` for the WSL invocation, then restores the previous `WSLENV`. Keys do
not appear in command-line arguments and are not passed into sandbox commands.
An existing WSL login-shell export is not automatically sourced by `wsl --exec`.

Use the same `sessionId` in subsequent requests to continue the conversation and
workspace. Omit `files` to retain previous inputs; supplying the same target
replaces that input. Concurrent runs of the same session are refused. Omitting
`sessionId` creates a temporary workspace deleted after the run. Text files under
`output/` are returned as artifacts before cleanup.

Stdout is NDJSON: `run`, `event`, `artifact`, then `result`. Stderr contains the
run id and local trace/workspace paths. Exit codes: 0 completed; 1 a started run
did not complete; 2 configuration/request/preflight failure; 130 cancelled.
On Linux, SIGINT/SIGTERM cancels the command's entire scope, including detached
children, before releasing the workspace. Killing `wsl.exe` or shutting down a
distribution is not a verified graceful cancellation path.

## State and Limits

- `dataDir/runs/<runId>.jsonl`: private diagnostics, including model responses,
  tool arguments/results and network records. Files have mode 0600. These may
  contain task data even though the host never deliberately logs model keys.
- `dataDir/workspaces/persistent/`: session workspaces and host-owned conversation
  metadata. The metadata is outside the sandbox mount.
- State, conversations and traces have no automatic retention cleanup in this
  host. Workspace reuse is not recovery of a previously interrupted tool call.
- Existing runtime run/tool limits and bubblewrap resource defaults are reused.
  This slice does not introduce new quotas or a native Windows executor.

Native Windows commands, Windows GUI tools, automatic installation and a local
web interface are not implemented here.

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
npm run agent -- observe --config node/config.json --since 2026-11-19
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
project on the Linux host (inside WSL2 on Windows), use the same Playwright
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
the Playwright API, use `chromiumSandbox: false` with the host's bubblewrap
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
directory must allow the invoking account to create and rename files. The
Windows PowerShell launcher handles `doctor` and `run` only; run `manager`
commands inside the Linux distribution.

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

In WSL2 the service only runs while the distribution runs, and Windows may stop
an idle distribution. Check on the target machine that the service survives
logoff and idle periods before relying on it; this has not been verified yet.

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

```sh
npm test
npm run typecheck
```

The suite includes local HTTP model fixtures driving real bubblewrap commands,
credential isolation, conversation reuse, failed-start cleanup and SIGTERM
process-tree cleanup. Integration tests require Linux root, systemd and bubblewrap.

### Target Acceptance: 2026-11-16

- Target: Windows `10.67.90.127`, existing `Ubuntu-24.04` WSL2 distribution,
  kernel `6.18.58.1-microsoft-standard-WSL2`, with systemd already running.
- Source: `/opt/agent-loop/agent_loop` inside WSL2. The transfer archive, launcher,
  preparation script and test log are under
  `C:\Users\Administrator\code\agent-loop-deploy-20261116-Fjv2FN` on Windows.
- Installed: Bubblewrap `0.9.0`, official Node `24.22.3` (download SHA-256 checked)
  and bundled npm `11.19.1`. Node is under
  `/usr/local/lib/nodejs/node-v24.22.3-linux-x64`, with node/npm/npx links in
  `/usr/local/bin`. Development dependencies were installed with scripts disabled:
  TypeScript `5.9.3` and `@types/node` `20.19.43`.
- `npm run typecheck` passed. `npm test` passed all 134 executed tests; the Docker
  integration suite was unavailable because Docker/image was not installed.
  Bubblewrap and standalone CLI integrations, including SIGTERM process-tree
  cleanup and credential isolation, ran successfully. No sandbox scopes remained.
- The Windows PowerShell launcher successfully ran `doctor` through WSL2:
  all checks passed, including the real sandbox probe. Execution-policy bypass
  was limited to that PowerShell process; no persistent policy was changed.
- No Windows features were enabled, no reboot was performed, no existing backup
  mount was changed and no paid model was called. Windows console Ctrl+C,
  credential forwarding through WSLENV and a real-model run remain unverified.

Re-run the Windows entry check from PowerShell:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\Users\Administrator\code\agent-loop-deploy-20261116-Fjv2FN\windows.ps1 -Distribution Ubuntu-24.04 -LinuxRoot /opt/agent-loop/agent_loop -Command doctor
```