import { mkdirSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  agentBranchesSource,
  callHostApi,
  createModelCycle,
  DECISION_VALUES,
  describeBranch,
  HealthMonitor,
  landTestBranch,
  ManagerHost,
  ManagerStore,
  ProcessWorkerLauncher,
  saveOwnerReview,
  serveHostApi,
  SETTING_LIMITS,
  writeFileAtomic,
  type ContextBudget,
  type DecisionChange,
  type HealthSource,
  type ManagerEnvironment,
  type ManagerSettings,
  type SettingsSource,
  type WorkerAgentInfo,
} from "../src/index.ts";
import { parseHostConfig, readHostConfig, type HostConfig, type ManagerConfig } from "./config.ts";
import { diagnoseHost } from "./platform.ts";
import { createLocalModel } from "./run.ts";
import { hostReplayRegistry } from "./replay.ts";

// The standalone manager: one long-running host process with its state under dataDir/manager, workers started through
// `main.ts run` with the same config, and commands for the owner (status, review, wake, start, stop, systemd unit).

const AGENT_LOOP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAIN = path.join(AGENT_LOOP_ROOT, "node", "main.ts");
const NODE_FLAGS = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];
const PAUSED_POLL_MS = 30_000;
const PILOT_CONFIG = "/etc/wealth-farm/manager.json";
const CONTEXT_BUDGET: ContextBudget = Object.freeze({ maxChars: 400_000, keepRecentToolResults: 6, summarizeAtChars: 200_000, keepRecentChars: 60_000, maxSummaryChars: 12_000 });

type Env = Readonly<Record<string, string | undefined>>;
type Log = (level: "info" | "warn" | "error", message: string) => void;

export function managerRuntimeDir(config: HostConfig): string {
  return path.join(config.dataDir, "manager");
}

function requireManager(config: HostConfig): ManagerConfig {
  if (!config.manager) throw new TypeError("the config has no manager section");
  return config.manager;
}

export function localWorkerAgents(config: HostConfig): WorkerAgentInfo[] {
  const workspace: WorkerAgentInfo = {
    name: "workspace",
    description: "General sandboxed workspace with files and commands (Python, git, network only through a logged proxy if enabled). Use it for data processing, scripts and experiments that do not change the repository.",
  };
  if (!config.repository) return [workspace];
  return [
    {
      name: "developer",
      description: `Works on a sandbox copy of the committed source of ${config.repository.project?.name ?? "the repository"} (HEAD, no uncommitted changes, no secrets). It can read and change code, run commands and tests there, and returns a patch plus a local agent/* branch. Use it for code investigation, fixes, features, reviews of a branch, and test runs.`,
      base: "a local agent/* branch, such as one an earlier task returned; the copy is taken from that branch instead of HEAD and a new result branch builds on it",
    },
    workspace,
  ];
}

export function managerEnvironment(config: HostConfig, configFile: string): ManagerEnvironment {
  const manager = requireManager(config);
  const repository = config.repository;
  return {
    name: "local",
    sections: [
      {
        title: "Environment",
        lines: [
          repository
            ? `You manage the development of ${repository.project?.name ?? "the repository"} at ${repository.path}. Workers run on this machine in sandboxes that cannot reach the owner's working tree.`
            : "You manage work done in sandboxed workspaces on this machine; no repository is configured, so there is no code delivery.",
          `The owner is ${manager.owner}. The owner uses Wealth Farm Reports in VS Code or the host CLI for ${configFile}. VS Code saves a version-checked decision only; it does not merge, wake or start the host. Read it on your next cycle.`,
          ...(repository
            ? [
                "Developer workers deliver code as local agent/* branches. Do not ask workers to push or deploy.",
                "The branch to cite is the one in the changes.patch summary (“Local branch …”); a branch name inside the worker's own answer is from its sandbox and does not exist here.",
                "Only an explicit legacy CLI approval can attempt a squash merge. Do not equate any review status with a merge or implementation; read the actual outcome.",
                "An accepted independent review is not host verification. Ask the owner to replay checks on the exact commit and register them with the host record-replay command before reporting a branch as ready, merging or landing it. Do not substitute worker output for this evidence.",
              ]
            : []),
          ...(repository && manager.landTests.length
            ? [`land_changes accepts only added or modified files under ${manager.landTests.join(", ")}. Land such a test-only change after its review instead of asking for a merge decision.`]
            : []),
          ...manager.environment,
        ],
      },
    ],
  };
}

function pickSettings(manager: ManagerConfig): ManagerSettings {
  return {
    run: manager.run,
    wakeIntervalMin: manager.wakeIntervalMin,
    discovery: manager.discovery,
    concurrency: Math.min(manager.concurrency, SETTING_LIMITS.concurrency.max),
    pauseAbovePendingReports: manager.pauseAbovePendingReports,
    maxNotificationsPerDay: manager.maxNotificationsPerDay,
    explorationShare: manager.explorationShare,
  };
}

// Sets manager.* values in the JSON config; the result must still be a valid config, or the file is restored.
export async function updateManagerConfig(file: string, patch: Readonly<Record<string, unknown>>): Promise<HostConfig> {
  const original = await readFile(file, "utf8");
  const raw = JSON.parse(original) as { manager?: Record<string, unknown> };
  raw.manager = { ...raw.manager, ...patch };
  const mode = (await stat(file)).mode & 0o777;
  parseHostConfig(raw, path.dirname(path.resolve(file)));
  await writeFileAtomic(file, `${JSON.stringify(raw, null, 2)}\n`, mode);
  try {
    return await readHostConfig(file);
  } catch (error) {
    await writeFileAtomic(file, original, mode);
    throw error;
  }
}

export function configSettingsSource(file: string): SettingsSource {
  return {
    read: async () => pickSettings(requireManager(await readHostConfig(file))),
    update: async (patch) => pickSettings(requireManager(await updateManagerConfig(file, patch))),
  };
}

function httpHealthSources(config: ManagerConfig): HealthSource[] {
  return config.monitors.map(({ url, ...settings }) => ({
    ...settings,
    async check(signal) {
      const response = await fetch(url, { signal, redirect: "manual" });
      void response.body?.cancel().catch(() => undefined);
      return response.ok ? "healthy" : "unhealthy";
    },
  }));
}

async function createHost(config: HostConfig, configFile: string, store: ManagerStore, env: Env, log: Log, onRunDisabled: () => void): Promise<ManagerHost> {
  const manager = requireManager(config);
  const repository = config.repository;
  const model = await createLocalModel(config, env);
  const lightModel = env.WEALTH_FARM_MODEL_SOURCE === "one-stop" ? await createLocalModel(config, env, true) : undefined;
  return new ManagerHost({
    store,
    settings: configSettingsSource(configFile),
    launcher: new ProcessWorkerLauncher({
      command: process.execPath,
      args: [...NODE_FLAGS, MAIN, "run", "--config", configFile],
      cwd: AGENT_LOOP_ROOT,
      env,
      agents: localWorkerAgents(config),
      buildRequest: ({ task, runId, input }) => ({
        agent: task.agent,
        input,
        sessionId: task.sessionId,
        managerTaskId: task.id,
        managerRunId: runId,
        ...(task.base ? { base: task.base } : {}),
        limits: { maxTurns: manager.workerMaxTurns, maxToolCalls: manager.workerMaxToolCalls, maxMinutes: manager.workerMaxMinutes },
      }),
      stderrFile: ({ task, runId }) => {
        const directory = path.join(store.paths.tasks, task.id, runId);
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        return path.join(directory, "stderr.log");
      },
    }),
    cycle: createModelCycle({
      model,
      ...(lightModel ? { lightModel } : {}),
      ...(env.WEALTH_FARM_REPORT_ONLY === "1" ? {
        allowedTools: ["write_report"],
        limits: { maxTurns: 4, maxToolCalls: 2, maxDurationMs: 210_000 },
      } : {}),
      contextBudget: CONTEXT_BUDGET,
      traceDirectory: store.paths.cycles,
      environment: managerEnvironment(config, configFile),
    }),
    discovery: repository ? [agentBranchesSource(repository.path)] : [],
    monitors: httpHealthSources(manager),
    log,
    onRunDisabled,
    stopGraceMs: manager.stopGraceSec * 1000,
    // The worker stops itself at its own limit; this only catches a worker that hangs past it.
    workerTimeoutMs: (manager.workerMaxMinutes + 10) * 60_000,
    ...(repository ? { describeDeliverable: (name: string) => describeBranch(repository.path, name),
      verifyHostReplay: hostReplayRegistry(store, repository.path).verify } : {}),
    ...(repository && manager.landTests.length ? { landChanges: (branch: string, head: string) => landTestBranch(repository.path, branch, manager.landTests, head) } : {}),
  });
}

// Runs the manager until the signal aborts. While the config says run: false it waits instead of exiting,
// so a supervisor that restarts on failure (systemd Restart=on-failure) keeps one process and start/stop is the config switch.
export async function serveManager(configFile: string, options: { readonly env: Env; readonly log: Log; readonly signal: AbortSignal }): Promise<void> {
  const { env, log, signal } = options;
  const first = await readHostConfig(configFile);
  requireManager(first);
  const diagnosis = await diagnoseHost(first, false, signal);
  if (!diagnosis.ok) throw new Error(`host preflight failed: ${diagnosis.checks.filter((check) => !check.ok).map((check) => `${check.name}: ${check.detail}`).join("; ")}`);
  while (!signal.aborted) {
    const config = await readHostConfig(configFile);
    if (!requireManager(config).run) {
      await sleep(PAUSED_POLL_MS, undefined, { signal }).catch(() => undefined);
      continue;
    }
    const store = new ManagerStore(managerRuntimeDir(config));
    await store.init();
    let disabled!: () => void;
    const stopped = new Promise<void>((resolve) => {
      disabled = resolve;
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    const host = await createHost(config, configFile, store, env, log, () => disabled());
    await host.start();
    const server = await serveHostApi(store.paths.socket, host);
    log("info", `manager started (PID ${process.pid}); state in ${store.root}`);
    await stopped;
    server.close();
    await host.stop();
    log("info", signal.aborted ? "manager stopped" : "run: false in the config; waiting for it to be set again");
  }
}

export function systemdUnit(configFile: string, options: { readonly node: string; readonly maxRestarts?: number; readonly stopGraceSec?: number }): string {
  return [
    "[Unit]",
    `Description=agent_loop manager (${configFile})`,
    "After=network-online.target",
    "Wants=network-online.target",
    "StartLimitIntervalSec=600",
    `StartLimitBurst=${options.maxRestarts ?? 3}`,
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${AGENT_LOOP_ROOT}`,
    `ExecStart=${options.node} ${NODE_FLAGS.join(" ")} ${MAIN} manager serve --config ${configFile}`,
    "# Model keys named in the config (apiKeyEnv, headersEnv), as NAME=value lines.",
    "EnvironmentFile=-/etc/agent-loop/manager.env",
    "Restart=on-failure",
    "RestartSec=30",
    "KillMode=mixed",
    `TimeoutStopSec=${(options.stopGraceSec ?? 90) + 30}`,
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n");
}

const HELP = `Usage: node node/main.ts manager <command> --config FILE [options]

Structured Owner review: manager owner-review --help
  serve                 run the manager host (foreground; use the systemd unit to keep it running)
  status                host state, run switch and reports awaiting review
  migrate               import a stopped Manager's file records into SQLite
  calendar-report       archive an anonymous calendar snapshot from JSON stdin (opt-in; no model)
  reconcile-branches    update SQLite statistics after manual Git changes
  report --report ID    print the original report Markdown
  review --report ID [--decide D1=approve]... [--comment-on D1=TEXT]... [--comment TEXT]
                        record review; a code approval can merge only with current host replay evidence
  record-replay --branch NAME --commit SHA --check TEXT --log HOST_FILE
                        owner attestation after a successful host check at the exact reviewed commit;
                        never runs the check, archives only the log fingerprint and check description
  wake                  start a manager cycle now
  start | stop          set manager.run in the config; a serving host follows within a minute
  unit                  print a systemd unit for serve
`;

type ManagerArgs = { command: string; config: string; report?: string; decide: [string, string][]; commentOn: [string, string][]; comment?: string;
  branch?: string; commit?: string; check?: string; log?: string };

export function parseManagerArguments(args: readonly string[]): ManagerArgs | "help" {
  const command = args[0];
  if (!command || command === "--help" || command === "-h") return "help";
  if (!["serve", "status", "report", "review", "migrate", "calendar-report", "reconcile-branches", "record-replay", "wake", "start", "stop", "unit"].includes(command)) throw new TypeError("unknown manager command; use manager --help");
  const parsed: Partial<ManagerArgs> & { decide: [string, string][]; commentOn: [string, string][] } = { command, decide: [], commentOn: [] };
  const pair = (value: string, option: string): [string, string] => {
    const index = value.indexOf("=");
    if (index < 1 || !/^D\d{1,2}$/.test(value.slice(0, index))) throw new TypeError(`${option} needs D<n>=VALUE`);
    return [value.slice(0, index), value.slice(index + 1)];
  };
  for (let index = 1; index < args.length; index += 1) {
    const option = args[index]!;
    const value = args[++index];
    if (value === undefined || value.startsWith("--")) throw new TypeError(`${option} needs a value`);
    const replayKey = option === "--branch" ? "branch" : option === "--commit" ? "commit" : option === "--check" ? "check" : option === "--log" ? "log" : undefined;
    if (option === "--config" && parsed.config === undefined) parsed.config = value;
    else if (command === "record-replay" && replayKey && parsed[replayKey] === undefined) parsed[replayKey] = value;
    else if (option === "--report" && (command === "review" || command === "report") && parsed.report === undefined) parsed.report = value;
    else if (option === "--comment" && command === "review" && parsed.comment === undefined) parsed.comment = value;
    else if (option === "--decide" && command === "review") {
      const [id, decision] = pair(value, option);
      if (!(DECISION_VALUES as readonly string[]).includes(decision)) throw new TypeError(`--decide value must be one of ${DECISION_VALUES.join(", ")}`);
      parsed.decide.push([id, decision]);
    } else if (option === "--comment-on" && command === "review") parsed.commentOn.push(pair(value, option));
    else throw new TypeError(`unknown or repeated option ${option}; use manager --help`);
  }
  if (!parsed.config) throw new TypeError("manager commands need --config FILE");
  if ((command === "review" || command === "report") && !parsed.report) throw new TypeError(`${command} needs --report ID`);
  if (command === "record-replay" && !(parsed.branch && parsed.commit && parsed.check && parsed.log)) throw new TypeError("record-replay needs --branch, --commit, --check and --log");
  return parsed as ManagerArgs;
}

export async function managerMain(args: readonly string[], io: { readonly env: Env; readonly out: (text: string) => void; readonly log: Log }): Promise<number> {
  const options = parseManagerArguments(args);
  if (options === "help") {
    io.out(HELP);
    return 0;
  }
  const configFile = path.resolve(options.config);
  if (["start", "serve", "wake"].includes(options.command) &&
      (await realpath(configFile) === PILOT_CONFIG || requireManager(await readHostConfig(configFile)).calendarReports)) {
    throw new Error("historical pilot and calendar-only configurations cannot run a Manager host");
  }
  if (options.command === "start" || options.command === "stop") {
    await updateManagerConfig(configFile, { run: options.command === "start" });
    io.out(`manager.run is ${options.command === "start"}\n`);
    return 0;
  }
  const config = await readHostConfig(configFile);
  const manager = requireManager(config);
  if (options.command === "review" && (await realpath(configFile) === PILOT_CONFIG || manager.calendarReports)) {
    throw new Error("historical pilot and calendar reports are read-only");
  }
  if (options.command === "unit") {
    io.out(systemdUnit(configFile, { node: process.execPath, stopGraceSec: manager.stopGraceSec }));
    return 0;
  }
  if (options.command === "serve") {
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      await serveManager(configFile, { env: io.env, log: io.log, signal: controller.signal });
    } finally {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
    }
    return 0;
  }
  const store = new ManagerStore(managerRuntimeDir(config));
  if (options.command === "record-replay") {
    if (!config.repository || manager.calendarReports) throw new Error("record-replay requires a configured delivery repository");
    const replay = await hostReplayRegistry(store, config.repository.path).record(options.branch!, options.commit!, options.check!, options.log!, manager.owner);
    io.out(`${JSON.stringify(replay)}\n`);
    return 0;
  }
  if (options.command === "calendar-report") {
    if (!manager.calendarReports) throw new Error("calendar reports are disabled in this configuration");
    const { calendarReport } = await import("./calendar.ts");
    return calendarReport(store, io.out);
  }
  if (options.command === "report") {
    const report = await store.readReport(options.report!);
    if (!report) throw new Error("report not found");
    io.out(report.text);
    return 0;
  }
  if (options.command === "migrate") {
    if (manager.run) throw new Error("stop the Manager and all other writers before migrating");
    const host = await callHostApi(store.paths.socket, "GET", "/status", undefined, 2_000).catch(() => undefined);
    if (host) throw new Error("wait for the Manager host to exit before migrating");
    const counts = await store.migrateToSQLite(config.repository?.path);
    io.out(`Imported ${counts.tasks} tasks, ${counts.reports} reports and ${counts.events} events into SQLite. Original files were left untouched.\n`);
    return 0;
  }
  if (options.command === "reconcile-branches") {
    if (!config.repository) throw new Error("configure a repository before reconciling branches");
    await store.reconcileBranches(config.repository.path);
    io.out("Updated Manager branch statistics. No Git refs were changed.\n");
    return 0;
  }
  await store.init();
  if (options.command === "wake") {
    const response = await callHostApi(store.paths.socket, "POST", "/wake", { reason: `requested by ${manager.owner}` }, 2_000).catch(() => undefined);
    io.out(response?.status === 202 ? "woken\n" : "the manager is not running\n");
    return response?.status === 202 ? 0 : 1;
  }
  if (options.command === "status") {
    const host = await callHostApi(store.paths.socket, "GET", "/status", undefined, 2_000).catch(() => undefined);
    const { reports: open } = await store.listReports(["awaiting-review", "reviewed"]);
    const monitors = await Promise.all(httpHealthSources(manager).map(async (source) => {
      const status = await new HealthMonitor(store.root, source).status().catch(() => undefined);
      if (!status) return `monitor ${source.id}: unknown (state unavailable)`;
      const attempt = status.lastAttempt ? `; last attempt ${status.lastAttempt.at}` : "";
      const observation = status.lastObservation ? `; last valid ${status.lastObservation.result} at ${status.lastObservation.at}` : "";
      const incident = status.incident ? `; incident ${status.incident.id} ${status.incident.recoveredAt ? "recovered" : "open"}` : "";
      return `monitor ${status.id}: ${status.status}${status.stale ? " (stale)" : ""}${attempt}${observation}${incident}`;
    }));
    io.out(
      [
        `run: ${manager.run}; host: ${host?.status === 200 ? "running" : "not running"}; state: ${store.root}`,
        ...(open.length ? open.map((report) => `${report.id} ${report.status} ${report.pendingDecisions}/${report.decisions} pending: ${report.title}`) : ["no reports awaiting review"]),
        ...monitors,
        "",
      ].join("\n"),
    );
    return 0;
  }
  const decisions: Record<string, DecisionChange> = {};
  for (const [id, decision] of options.decide) decisions[id] = { ...decisions[id], decision };
  for (const [id, comment] of options.commentOn) decisions[id] = { ...decisions[id], comment };
  const outcome = await saveOwnerReview(
    store,
    options.report!,
    undefined,
    { ...(Object.keys(decisions).length ? { decisions } : {}), ...(options.comment !== undefined ? { comment: options.comment } : {}) },
    { by: manager.owner, ...(config.repository ? { repository: config.repository.path,
      verifyHostReplay: hostReplayRegistry(store, config.repository.path).verify } : {}), via: "from the command line" },
  );
  io.out(
    [
      `${outcome.saved.report.meta.id} is ${outcome.saved.report.meta.status} (revision ${outcome.saved.report.meta.revision})`,
      ...outcome.merges.map((merge) => `${merge.decision} ${merge.branch}: ${merge.ok ? "" : "not merged: "}${merge.message}`),
      "",
    ].join("\n"),
  );
  return outcome.merges.every((merge) => merge.ok) ? 0 : 1;
}
