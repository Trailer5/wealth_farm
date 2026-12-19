import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  agentBranchesSource, callHostApi, createManagerTools, createModelCycle, createWorkingContextTool, describeBranch, effectPolicy, failedRunsSource, HealthMonitor, landTestBranch,
  ManagerAgent, ManagerHost, ManagerRuleError, MANAGER_RUN_LIMITS, OciExecutor, openCycleTrace, ProcessWorkerLauncher, runToCompletion,
  serveHostApi, SETTING_LIMITS, type CycleRunner, type DecisionChange, type ManagerToolContext, type ModelCycleOptions, type SettingsSource,
} from "../../../../agent_loop/src/index.ts";
import { sandboxOptions } from "../../../../agent_loop/node/config.ts";
import {
  localWorkerAgents, managerEnvironment, managerMain as agentManagerMain,
  parseManagerArguments, systemdUnit as agentSystemdUnit,
} from "../../../../agent_loop/node/manager.ts";
import { diagnoseHost } from "../../../../agent_loop/node/platform.ts";
import { localRunBehavior } from "../../../../agent_loop/node/run.ts";
import { calendarReport, publishCalendarWork, withCalendarWork } from "./calendar.ts";
import { WealthFarmManagerStore } from "./calendar-store.ts";
import { FORMAL_CONFIG, PILOT_CONFIG, PROJECT_ROOT, readHostConfig, requireManager, updateManagerConfig, type HostConfig } from "./config.ts";
import { DeliveryStore, reviewDelivery } from "./delivery.ts";
import { projectGatewayEnv, usesGateway } from "./gateway.ts";
import { localNotifier, readLocalNotices } from "./local-notices.ts";
import { hostReplayRegistry } from "./replay.ts";
import { localResearchTool, RESEARCH_EVIDENCE } from "./research.ts";
import { createLocalModel, createReporterModel, inspectWorkspaceSession } from "./run.ts";
import { withWorkProgram, workProgramPython } from "./work-program.ts";

export const ENTRY = fileURLToPath(new URL("./main.ts", import.meta.url));
const AGENT_ENTRY = fileURLToPath(new URL("../../../../agent_loop/node/main.ts", import.meta.url));
const NODE_FLAGS = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];
type Env = Readonly<Record<string, string | undefined>>;
type Log = (level: "info" | "warn" | "error", message: string) => void;

const TRIAL_WORKER_CAP = 5;

function createLimitedCycle(options: ModelCycleOptions, allowedTools: readonly string[], external = false): CycleRunner {
  return async ({ cycleId, situation, ops, signal }) => {
    const capabilities = ops.capabilities();
    const tools = createManagerTools(ops.agents(), { capabilities, environment: options.environment });
    const trace = options.traceDirectory ? openCycleTrace(options.traceDirectory, cycleId) : undefined;
    try {
      const result = await runToCompletion({
        agent: new ManagerAgent(capabilities, options.environment), model: options.model, lightModel: options.lightModel,
        tools, allowedTools, policy: effectPolicy<ManagerToolContext>(external ? ["read", "write", "external"] : ["read", "write"]), context: { ops },
        input: situation, contextBudget: options.contextBudget, signal, runId: cycleId, answerOnLimit: true,
        limits: { ...MANAGER_RUN_LIMITS, maxTurns: 4, maxToolCalls: 2, maxDurationMs: 210_000, ...options.limits }, trace: trace?.sink,
      });
      return { status: result.status, summary: result.finalText, ...(result.error ? { error: result.error } : {}), usage: result.usage };
    } finally { trace?.close(); }
  };
}

export function createReportOnlyCycle(options: Omit<ModelCycleOptions, "limits">): CycleRunner {
  return createLimitedCycle(options, ["write_report"]);
}

export function managerSession(root: string, config: HostConfig, env: Env, log: Log): NonNullable<ModelCycleOptions["session"]> {
  const modelEnv = Object.keys(env).filter(key => /^llm_/i.test(key) || key === "WEALTH_FARM_MODEL_SOURCE").sort().map(key => [key, env[key]]);
  const scope = createHash("sha256").update(JSON.stringify([PROJECT_ROOT, config, modelEnv])).digest("hex");
  return { file: path.join(root, "manager-session.json"), scope: async () => scope, warn: message => log("warn", message) };
}

export function createFullManagerCycle(options: Omit<ModelCycleOptions, "reporterModel">, config: HostConfig, env: Env): CycleRunner {
  const environment = options.environment ?? { name: "manager", sections: [] };
  return createModelCycle({ runtimeStatus: true, ...options, environment: { ...environment,
    sections: config.manager?.localResearch ? [...environment.sections, {
      title: "Public research evidence", lines: ["You and dispatched workspace Workers have the same public research tool.", ...RESEARCH_EVIDENCE],
    }] : environment.sections,
    tools: [...(options.environment?.tools ?? []), createWorkingContextTool<ManagerToolContext>(),
      ...(config.manager?.localResearch ? [localResearchTool<ManagerToolContext>()] : [])], reportInstructions: [
    "Write the owner report in Chinese. Lead with the decision, action or material risk. Separate verified evidence from uncertainty; never invent deadlines or urgency.",
    "For investment research, preserve the prior judgment, what changed and why, and any supplied counterevidence or review trigger. Keep dates, units and source references with the claims they support. Do not turn a research lead into a trade recommendation.",
    ...(options.environment?.reportInstructions ?? []),
  ] }, reporterModel: createReporterModel(config, env, options.lightModel ?? options.model) });
}

export function createTrialWorkerCycle(options: Omit<ModelCycleOptions, "limits">): CycleRunner {
  const extensions = options.environment?.tools ?? [];
  return createLimitedCycle({ ...options, limits: { maxTurns: 8, maxToolCalls: 16 } }, ["list_tasks", "get_task", "create_task", "update_task", "cancel_task", "review_task",
    "read_artifact", "list_reports", "read_report", "write_report", "acknowledge_report", "update_notes", "update_ideas", "update_lessons",
    ...extensions.map(({ name }) => name)], extensions.some(({ effect }) => effect === "external"));
}

function restrictedConfig(config: HostConfig): boolean {
  const manager = requireManager(config);
  return !config.repository && !config.network && !manager.discovery && !manager.monitors.length;
}

export function trialWorkerSettings(file: string): SettingsSource {
  return {
    async read() {
      const config = await readHostConfig(file);
      const manager = requireManager(config);
      return {
        run: manager.run && restrictedConfig(config), discovery: false,
        concurrency: Math.min(manager.concurrency, TRIAL_WORKER_CAP), wakeIntervalMin: manager.wakeIntervalMin,
        pauseAbovePendingReports: manager.pauseAbovePendingReports, maxNotificationsPerDay: manager.maxNotificationsPerDay,
        explorationShare: manager.explorationShare,
      };
    },
    async update() { throw new ManagerRuleError("Trial Worker scheduling is controlled by the owner"); },
  };
}

export function fullManagerSettings(file: string): SettingsSource {
  const pick = (config: HostConfig) => {
    const manager = requireManager(config);
    return {
      run: manager.run, discovery: manager.discovery, concurrency: Math.min(manager.concurrency, SETTING_LIMITS.concurrency.max),
      wakeIntervalMin: manager.wakeIntervalMin, pauseAbovePendingReports: manager.pauseAbovePendingReports,
      maxNotificationsPerDay: manager.maxNotificationsPerDay, explorationShare: manager.explorationShare,
    };
  };
  return {
    read: async () => pick(await readHostConfig(file)),
    update: async (patch) => pick(await updateManagerConfig(file, patch)),
  };
}

function healthSources(manager: ReturnType<typeof requireManager>) {
  return manager.monitors.map(({ url, ...settings }) => ({ ...settings, async check(signal: AbortSignal) {
    const response = await fetch(url, { signal, redirect: "manual" });
    void response.body?.cancel().catch(() => undefined);
    return response.ok ? "healthy" as const : "unhealthy" as const;
  } }));
}

export function wealthFarmEnvironment(config: HostConfig, configFile: string) {
  const manager = requireManager(config);
  const repository = config.repository;
  const landing = repository && !manager.workProgram && manager.landTests.length > 0;
  return {
    ...managerEnvironment(config, configFile),
    name: "wealth-farm",
    sections: [{ title: "Wealth Farm", lines: [
      `You support ${manager.owner}'s investment research. The owner decides and executes trades. Investigate only within the owner's authorization.`,
      "The local review console and owner-review record feedback. Saving a review does not wake the Manager, merge code or execute a plan. A blank handoff is not approval.",
      ...(repository ? [
        "Developer works on a committed snapshot, not the live installation. Cite the local agent/* branch from changes.patch, not a sandbox branch. Do not push or deploy.",
        "A code deliverable needs accepted independent review and trusted host replay for the exact commit before report delivery, landing, or merging. Verify the recorded outcome before claiming a merge.",
      ] : ["No repository is configured; workspace tasks cannot deliver code branches."]),
      ...(landing ? [`land_changes accepts only added or modified tests under ${manager.landTests.join(", ")}.`] : []),
      ...manager.environment,
    ] }],
  };
}

async function createHost(config: HostConfig, configFile: string, env: Env, log: Log, onRunDisabled: () => void) {
  const manager = requireManager(config);
  const repository = config.repository;
  const reportOnly = env.WEALTH_FARM_REPORT_ONLY === "1";
  const trialWorkers = env.WEALTH_FARM_TRIAL_WORKERS === "1";
  if (reportOnly && trialWorkers) throw new ManagerRuleError("Choose either report-only or trial Worker mode");
  if ((reportOnly || trialWorkers) && !restrictedConfig(config)) {
    throw new ManagerRuleError("Restricted Manager modes require network, discovery, repository and monitors to be disabled");
  }
  const workProgram = Boolean(manager.workProgram && !reportOnly && !trialWorkers);
  const store = new DeliveryStore(path.join(config.dataDir, "manager"), repository?.path, workProgram);
  await store.init();
  if (reportOnly && (await store.listTasks(["queued", "running"], 1)).length) {
    throw new ManagerRuleError("Report-only mode cannot start with queued or running tasks");
  }
  const model = await createLocalModel(config, env);
  const lightModel = (config.lightModel || usesGateway(env)) ? await createLocalModel(config, env, true) : undefined;
  const environment = wealthFarmEnvironment(config, configFile);
  const gitHub = manager.publicGitHub && !reportOnly && !trialWorkers;
  const { CREDENTIALS_DIRECTORY: credentialsDirectory, WEALTH_FARM_WORKER_GITHUB_CREDENTIALS: _workerCredentials, ...workerEnv } = env;
  const cycleOptions = {
    model, lightModel, traceDirectory: store.paths.cycles, contextBudget: localRunBehavior(config).contextBudget,
    environment: { ...environment, sections: [
      ...environment.sections,
      { title: "Wealth Farm work inputs", lines: [
        manager.calendarWork && !reportOnly ? "The active host supports approved read-only review requirements attached by the owner through calendar-publish. Use the live projection, not the delivery checkout, to check freshness and approval. If there are no approved requirements, retain the exact blocker in notes and move on. Ask for a brief once only if it meets the Owner reporting threshold; do not dispatch a Worker solely to rediscover the live input mechanism."
          : "Calendar work input is disabled. A missing calendar is not an empty calendar; continue with other authorized duties.",
        gitHub ? "Public GitHub investigation does not depend on calendar or owner handoffs. Delegate scoped work to Workers: search_public_github and inspect_public_github for discovery, read_public_github for source and license text pinned to one commit. Never instruct a Worker to use anonymous curl, git, or a different route to GitHub. The Manager scopes, dispatches and reviews results; it does not fetch sources. Honor a rate limit on the credential that was used. A prior anonymous failure is not evidence that the authenticated tool is limited."
          : "Public GitHub search is disabled. Do not claim that public repositories were searched or no candidates were found.",
        manager.localNotices && !reportOnly && !trialWorkers ? "Owner notices go to the local status inbox, not an external push channel. Risk notices do not grant any new authority."
          : "No local owner notice delivery is enabled in this mode.",
      ] },
      { title: "Wealth Farm Owner reporting threshold", lines: [
        "Draft and publish verified results only for a material Owner decision, a concrete Owner action, or a specific risk of harm, missed deadline or consequential misunderstanding if left unsaid. This includes monitoring, replacements and information-only reports. A time window is not a reason to report.",
        "Give the recommendation, required action or consequence with evidence and any real deadline. Keep routine progress, task acceptance and unchanged blockers internal. Escalate a blocker only for a new material consequence or required Owner action. Never invent urgency or bypass the threshold with a notice.",
      ] },
      { title: "Wealth Farm delivery policy", lines: [
        ...(workProgram ? [
          "Wealth Farm code improvement is standing work, independent of calendar and portfolio inputs. Turn a reproducible research defect with a concrete impact into one bounded Developer task in the isolated delivery repository. Specify the affected behavior, a failing check, the smallest permissible change, and a focused regression check. A static audit is a lead, not a code deliverable.",
          "Develop only Wealth Farm-owned code. Do not modify agent_loop/ or propose delivery of changes to it; record upstream findings as suggestions for the owner. Do not automatically merge, publish externally, deploy, or expand permissions. If the test environment cannot run the failing check, retain the exact prerequisite and defer that task rather than revisiting the same static evidence.",
        ] : []),
        "accept_partial retains evidence, not a completed delivery. Acceptance does not prove an experiment passed. Retry only when a changed condition or narrower question makes verification possible; otherwise record the blocker.",
      ] },
    ] },
  };
  const cycle = reportOnly ? createReportOnlyCycle(cycleOptions) : trialWorkers ? createTrialWorkerCycle(cycleOptions) :
    createFullManagerCycle({ ...cycleOptions, limits: manager.cycleLimits, session: managerSession(store.root, config, env, log) }, config, env);
  const minInfoReportGapMs = (manager.minInfoReportGapMinutes ?? 360) * 60_000;
  const programmedCycle = workProgram ? withWorkProgram(cycle, store, { python: Boolean(workProgramPython(config)), network: config.network }) : cycle;
  const workCycle = manager.calendarWork && !reportOnly ? withCalendarWork(programmedCycle, store.root) : programmedCycle;
  const host = new ManagerHost({
    store, settings: trialWorkers ? trialWorkerSettings(configFile) : fullManagerSettings(configFile),
    launcher: reportOnly ? {
      agents: localWorkerAgents(config),
      start() { throw new ManagerRuleError("Report-only mode cannot start a worker"); },
    } : new ProcessWorkerLauncher({
      cleanupRunner: pid => new OciExecutor(sandboxOptions(config)).cleanupOrphans(pid),
      command: process.execPath, args: [...NODE_FLAGS, ENTRY, "run", "--config", configFile], cwd: path.dirname(ENTRY),
      env: { ...workerEnv, ...(gitHub && credentialsDirectory ? { WEALTH_FARM_WORKER_GITHUB_CREDENTIALS: credentialsDirectory } : {}) },
      agents: localWorkerAgents(config).map(agent => !trialWorkers && agent.name === "workspace"
        ? { ...agent, continuation: true } : { ...agent, continuation: false }),
      buildRequest: ({ task, runId, input }) => ({
        agent: task.agent, input, sessionId: task.sessionId, managerTaskId: task.id, managerRunId: runId,
        continuedFromRunId: task.continuedFromRunId,
        ...(task.base ? { base: task.base } : {}),
        limits: { maxTurns: manager.workerMaxTurns, maxToolCalls: manager.workerMaxToolCalls, maxMinutes: manager.workerMaxMinutes },
      }),
      stderrFile: ({ task, runId }) => {
        const directory = path.join(store.paths.tasks, task.id, runId);
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        return path.join(directory, "stderr.log");
      },
    }),
    inspectWorkerSession: task => inspectWorkspaceSession(config, task.sessionId, task.id, task.runs.at(-1)?.runId),
    cycle: workCycle, minInfoReportGapMs,
    discovery: reportOnly || trialWorkers ? [] : [failedRunsSource({ directory: path.join(config.dataDir, "runs") }),
      ...(repository ? [agentBranchesSource(repository.path)] : [])],
    monitors: healthSources(manager),
    ...(manager.localNotices && !reportOnly && !trialWorkers ? { notifier: localNotifier(store.root) } : {}),
    log, onRunDisabled, stopGraceMs: manager.stopGraceSec * 1000, workerTimeoutMs: (manager.workerMaxMinutes + 10) * 60_000,
    ...(repository ? { describeDeliverable: (name: string) => describeBranch(repository.path, name) } : {}),
    ...(repository && manager.landTests.length && !reportOnly && !workProgram ? { landChanges: async (branch: string, head: string) => {
      if (!await hostReplayRegistry(store, repository.path).verifyHead(branch, head)) throw new ManagerRuleError("Trusted host replay missing for this commit and review");
      return landTestBranch(repository.path, branch, manager.landTests, head);
    } } : {}),
  });
  return { host, store };
}

async function serveManager(configFile: string, env: Env, log: Log, signal: AbortSignal) {
  const diagnosis = await diagnoseHost(await readHostConfig(configFile), signal);
  if (!diagnosis.ok) throw new Error(`host preflight failed: ${diagnosis.checks.filter(({ ok }) => !ok).map(({ name, detail }) => `${name}: ${detail}`).join("; ")}`);
  while (!signal.aborted) {
    const config = await readHostConfig(configFile);
    const manager = requireManager(config);
    if (manager.calendarReports) throw new Error("calendar-only configurations cannot run a Manager host");
    if (!manager.run) {
      await sleep(30_000, undefined, { signal }).catch(() => undefined);
      continue;
    }
    let stop!: () => void;
    const stopped = new Promise<void>((resolve) => { stop = resolve; });
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    try {
      const { host, store } = await createHost(config, configFile, env, log, stop);
      try {
        signal.throwIfAborted();
        await host.start();
        const server = await serveHostApi(store.paths.socket, host);
        log("info", `manager started (PID ${process.pid}); state in ${store.root}`);
        try { await stopped; }
        finally { server.close(); }
      } finally { await host.stop(); }
      log("info", signal.aborted ? "manager stopped" : "run: false in the config; waiting for it to be set again");
    } finally { signal.removeEventListener("abort", stop); }
  }
}

export function systemdUnit(configFile: string, options: { node: string; maxRestarts?: number; stopGraceSec?: number }): string {
  if (![ENTRY, configFile, options.node].every((value) => /^\/[a-zA-Z0-9._/-]+$/.test(value))) throw new TypeError("Unit paths must be simple absolute Linux paths");
  return agentSystemdUnit(configFile, options).replace(AGENT_ENTRY, ENTRY)
    .replace(/^WorkingDirectory=.*$/m, `WorkingDirectory=${PROJECT_ROOT}`)
    .replace(/^# Model keys.*\n/m, "").replace(/^EnvironmentFile=.*$/m, "UMask=0066");
}

function projectOptions(args: readonly string[], fields: readonly string[]) {
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index]!;
    const value = args[index + 1];
    if (!fields.includes(flag) || values.has(flag) || !value || value.startsWith("--")) throw new TypeError(`Expected ${fields.join(", ")} with values`);
    values.set(flag, value);
  }
  if (values.size !== fields.length) throw new TypeError(`Required options: ${fields.join(", ")}`);
  return (key: string) => values.get(key)!;
}

export async function managerMain(args: readonly string[], io: { env: Env; out: (text: string) => void; log: Log }): Promise<number> {
  const command = args[0];
  if (command === "service") {
    const action = args[1];
    if (action !== "status" && action !== "start" && action !== "stop" && action !== "wake") {
      io.out("Usage: manager service status|start|stop|wake --config FILE\n");
      return action === "--help" ? 0 : 2;
    }
    const file = projectOptions(args.slice(2), ["--config"])("--config");
    const { executeOwnerReview } = await import("./owner-review.ts");
    const response = await executeOwnerReview(file, action === "status" ? { version: 1, op: "getOverview" } :
      { version: 1, op: "controlManager", action });
    io.out(`${JSON.stringify(response)}\n`);
    return response.ok ? 0 : 2;
  }
  if (command === "owner-review") return (await import("./owner-review.ts")).ownerReviewMain(args.slice(1));
  if (command === "calendar-report" || command === "calendar-publish" || command === "record-replay") {
    const options = projectOptions(args.slice(1), command === "record-replay" ? ["--config", "--branch", "--commit", "--check", "--log"] : ["--config"]);
    const file = await realpath(options("--config"));
    const config = await readHostConfig(file);
    const manager = requireManager(config);
    if (command === "calendar-publish") {
      if (!manager.calendarWork || file === PILOT_CONFIG || io.env.WEALTH_FARM_REPORT_ONLY === "1") {
        throw new Error("calendar work publication is disabled in this configuration");
      }
      return publishCalendarWork(path.join(config.dataDir, "manager"), io.out);
    }
    const store = new WealthFarmManagerStore(path.join(config.dataDir, "manager"));
    if (command === "calendar-report") {
      if (!manager.calendarReports || file === PILOT_CONFIG) throw new Error("calendar reports are disabled in this configuration");
      return calendarReport(store, io.out);
    }
    if (!config.repository || manager.calendarReports || file === PILOT_CONFIG) throw new Error("record-replay requires a configured delivery repository");
    const replay = await hostReplayRegistry(store, config.repository.path)
      .record(options("--branch"), options("--commit"), options("--check"), options("--log"), manager.owner);
    io.out(`${JSON.stringify(replay)}\n`);
    return 0;
  }
  const options = parseManagerArguments(args);
  if (options === "help") {
    io.out("Linux service: manager service status|start|stop|wake --config FILE (start/stop without service only change manager.run)\n");
    io.out("Wealth Farm commands: manager owner-review --help; manager calendar-report --config FILE;\n  manager calendar-publish --config FILE; manager record-replay --config FILE --branch REF --commit SHA --check TEXT --log FILE\n");
    return agentManagerMain(args, io);
  }
  const configFile = await realpath(options.config);
  const config = await readHostConfig(configFile);
  const manager = requireManager(config);
  const readOnly = configFile === PILOT_CONFIG || manager.calendarReports;
  if (readOnly && ["start", "serve", "wake", "review", "unit"].includes(options.command)) throw new Error("historical pilot and calendar-only configurations are read-only");
  if (options.command === "serve") {
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      const env = configFile === FORMAL_CONFIG ? { ...io.env, ...await projectGatewayEnv(PROJECT_ROOT) } : io.env;
      await serveManager(configFile, env, io.log, controller.signal);
    }
    finally { process.removeListener("SIGINT", stop); process.removeListener("SIGTERM", stop); }
    return 0;
  }
  if (options.command === "unit") {
    io.out(systemdUnit(configFile, { node: process.execPath, stopGraceSec: manager.stopGraceSec }));
    return 0;
  }
  if (options.command === "start" || options.command === "stop") {
    await updateManagerConfig(configFile, { run: options.command === "start" });
    io.out(`manager.run is ${options.command === "start"}\n`);
    return 0;
  }
  const store = new WealthFarmManagerStore(path.join(config.dataDir, "manager"));
  if (options.command === "review") {
    await store.init();
    const decisions: Record<string, DecisionChange> = {};
    for (const [id, decision] of options.decide) decisions[id] = { ...decisions[id], decision };
    for (const [id, comment] of options.commentOn) decisions[id] = { ...decisions[id], comment };
    const outcome = await reviewDelivery(store, options.report!, { decisions, comment: options.comment }, manager.owner, config.repository?.path);
    io.out([`${outcome.saved.report.meta.id} is ${outcome.saved.report.meta.status} (revision ${outcome.saved.report.meta.revision})`,
      ...outcome.merges.map((merge) => `${merge.decision} ${merge.branch}: ${merge.ok ? "" : "not merged: "}${merge.message}`), ""].join("\n"));
    return outcome.merges.every(({ ok }) => ok) ? 0 : 1;
  }
  if (options.command === "report") {
    const report = await store.readReport(options.report!);
    if (!report) throw new Error("report not found");
    io.out(report.text);
    return 0;
  }
  if (options.command === "migrate") {
    if (manager.run || await callHostApi(store.paths.socket, "GET", "/status", undefined, 2_000).catch(() => undefined)) {
      throw new Error("stop the Manager host and all other writers before migrating");
    }
    const counts = await store.migrateToSQLite(config.repository?.path);
    io.out(`Imported ${counts.tasks} tasks, ${counts.reports} reports and ${counts.events} events into SQLite. Original files were left untouched.\n`);
    return 0;
  }
  if (options.command === "reconcile-branches") {
    if (!config.repository || manager.calendarReports) throw new Error("configure a delivery repository before reconciling branches");
    await store.reconcileBranches(config.repository.path);
    io.out("Updated Manager branch statistics. No Git refs were changed.\n");
    return 0;
  }
  if (options.command === "wake") {
    const response = await callHostApi(store.paths.socket, "POST", "/wake", { reason: `requested by ${manager.owner}` }, 2_000).catch(() => undefined);
    io.out(response?.status === 202 ? "woken\n" : "the manager is not running\n");
    return response?.status === 202 ? 0 : 1;
  }
  if (options.command === "status") {
    if (manager.calendarReports) {
      io.out(`run: false; host: not configured; state: ${store.root}\n`);
      return 0;
    }
    const [host, { reports }, monitors, notices] = await Promise.all([
      callHostApi(store.paths.socket, "GET", "/status", undefined, 2_000).catch(() => undefined),
      store.listReports(["awaiting-review", "reviewed"]),
      Promise.all(healthSources(manager).map(async (source) => {
        const status = await new HealthMonitor(store.root, source).status().catch(() => undefined);
        return `monitor ${source.id}: ${status ? `${status.status}${status.stale ? " (stale)" : ""}` : "unknown (state unavailable)"}`;
      })),
      manager.localNotices ? readLocalNotices(store.root) : [],
    ]);
    io.out([`run: ${manager.run}; host: ${host?.status === 200 ? "running" : "not running"}; state: ${store.root}`,
      ...(reports.length ? reports.map((report) => `${report.id} ${report.status} ${report.pendingDecisions}/${report.decisions} pending: ${report.title}`) :
        ["no reports awaiting review"]), ...monitors,
      ...notices.slice(-5).map((notice) => `owner ${notice.kind} ${notice.id} ${notice.at}: ${JSON.stringify(notice.message)}`), ""].join("\n"));
    return 0;
  }
  throw new Error("unsupported Manager command");
}