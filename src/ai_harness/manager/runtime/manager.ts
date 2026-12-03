import { mkdirSync } from "node:fs";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  agentBranchesSource, callHostApi, createManagerTools, createModelCycle, describeBranch, effectPolicy, landTestBranch,
  ManagerAgent, ManagerHost, ManagerRuleError, MANAGER_RUN_LIMITS, openCycleTrace, ProcessWorkerLauncher, runToCompletion,
  serveHostApi, type CycleRunner, type DecisionChange, type ManagerToolContext, type ModelCycleOptions,
} from "../../../../agent_loop/src/index.ts";
import {
  configSettingsSource, localWorkerAgents, managerEnvironment, managerMain as agentManagerMain,
  parseManagerArguments, systemdUnit as agentSystemdUnit,
} from "../../../../agent_loop/node/manager.ts";
import { diagnoseHost } from "../../../../agent_loop/node/platform.ts";
import { localRunBehavior } from "../../../../agent_loop/node/run.ts";
import { calendarReport } from "./calendar.ts";
import { WealthFarmManagerStore } from "./calendar-store.ts";
import { PILOT_CONFIG, readHostConfig, requireManager, updateManagerConfig, type HostConfig } from "./config.ts";
import { DeliveryStore, reviewDelivery } from "./delivery.ts";
import { usesGateway } from "./gateway.ts";
import { hostReplayRegistry } from "./replay.ts";
import { createLocalModel } from "./run.ts";

export const ENTRY = fileURLToPath(new URL("./main.ts", import.meta.url));
const AGENT_ENTRY = fileURLToPath(new URL("../../../../agent_loop/node/main.ts", import.meta.url));
const NODE_FLAGS = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];
type Env = Readonly<Record<string, string | undefined>>;
type Log = (level: "info" | "warn" | "error", message: string) => void;

export function createReportOnlyCycle(options: Omit<ModelCycleOptions, "limits">): CycleRunner {
  return async ({ cycleId, situation, ops, signal }) => {
    const capabilities = ops.capabilities();
    const tools = createManagerTools(ops.agents(), { capabilities, environment: options.environment });
    const trace = options.traceDirectory ? openCycleTrace(options.traceDirectory, cycleId) : undefined;
    try {
      const result = await runToCompletion({
        agent: new ManagerAgent(capabilities, options.environment), model: options.model, lightModel: options.lightModel,
        tools, allowedTools: ["write_report"], policy: effectPolicy<ManagerToolContext>(["write"]), context: { ops },
        input: situation, contextBudget: options.contextBudget, signal, runId: cycleId, answerOnLimit: true,
        limits: { ...MANAGER_RUN_LIMITS, maxTurns: 4, maxToolCalls: 2, maxDurationMs: 210_000 }, trace: trace?.sink,
      });
      return { status: result.status, summary: result.finalText, ...(result.error ? { error: result.error } : {}), usage: result.usage };
    } finally { trace?.close(); }
  };
}

async function createHost(config: HostConfig, configFile: string, env: Env, log: Log, onRunDisabled: () => void) {
  const manager = requireManager(config);
  const repository = config.repository;
  const reportOnly = env.WEALTH_FARM_REPORT_ONLY === "1";
  if (reportOnly && (repository || config.network || manager.discovery || manager.monitors.length)) {
    throw new ManagerRuleError("Report-only mode requires network, discovery, repository and monitors to be disabled");
  }
  const store = new DeliveryStore(path.join(config.dataDir, "manager"), repository?.path);
  await store.init();
  if (reportOnly && (await store.listTasks(["queued", "running"], 1)).length) {
    throw new ManagerRuleError("Report-only mode cannot start with queued or running tasks");
  }
  const model = await createLocalModel(config, env);
  const lightModel = (config.lightModel || usesGateway(env)) ? await createLocalModel(config, env, true) : undefined;
  const environment = managerEnvironment(config, configFile);
  const cycleOptions = {
    model, lightModel, traceDirectory: store.paths.cycles, contextBudget: localRunBehavior(config).contextBudget,
    environment: { ...environment, sections: [...environment.sections.map((section) => ({ ...section,
      lines: section.lines.map((line) => line.replace(AGENT_ENTRY, ENTRY)),
    })), { title: "Wealth Farm delivery policy", lines: ["A code deliverable needs accepted independent review and trusted host replay for the exact commit before report delivery, landing, or merging."] }] },
  };
  const host = new ManagerHost({
    store, settings: configSettingsSource(configFile),
    launcher: reportOnly ? {
      agents: localWorkerAgents(config),
      start() { throw new ManagerRuleError("Report-only mode cannot start a worker"); },
    } : new ProcessWorkerLauncher({
      command: process.execPath, args: [...NODE_FLAGS, ENTRY, "run", "--config", configFile], cwd: path.dirname(ENTRY), env,
      agents: localWorkerAgents(config),
      buildRequest: ({ task, runId, input }) => ({
        agent: task.agent, input, sessionId: task.sessionId, managerTaskId: task.id, managerRunId: runId,
        ...(task.base ? { base: task.base } : {}),
        limits: { maxTurns: manager.workerMaxTurns, maxToolCalls: manager.workerMaxToolCalls, maxMinutes: manager.workerMaxMinutes },
      }),
      stderrFile: ({ task, runId }) => {
        const directory = path.join(store.paths.tasks, task.id, runId);
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        return path.join(directory, "stderr.log");
      },
    }),
    cycle: reportOnly ? createReportOnlyCycle(cycleOptions) : createModelCycle({ ...cycleOptions, limits: manager.cycleLimits }),
    discovery: repository ? [agentBranchesSource(repository.path)] : [],
    monitors: manager.monitors.map(({ url, ...settings }) => ({ ...settings, async check(signal) {
      const response = await fetch(url, { signal, redirect: "manual" });
      void response.body?.cancel().catch(() => undefined);
      return response.ok ? "healthy" : "unhealthy";
    } })),
    log, onRunDisabled, stopGraceMs: manager.stopGraceSec * 1000, workerTimeoutMs: (manager.workerMaxMinutes + 10) * 60_000,
    ...(repository ? { describeDeliverable: (name: string) => describeBranch(repository.path, name) } : {}),
    ...(repository && manager.landTests.length && !reportOnly ? { landChanges: async (branch: string, head: string) => {
      if (!await hostReplayRegistry(store, repository.path).verifyHead(branch, head)) throw new ManagerRuleError("Trusted host replay missing for this commit and review");
      return landTestBranch(repository.path, branch, manager.landTests, head);
    } } : {}),
  });
  return { host, store };
}

async function serveManager(configFile: string, env: Env, log: Log, signal: AbortSignal) {
  const diagnosis = await diagnoseHost(await readHostConfig(configFile), false, signal);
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
  return agentSystemdUnit(configFile, options).replace(AGENT_ENTRY, ENTRY);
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
  if (command === "owner-review") return (await import("./owner-review.ts")).ownerReviewMain(args.slice(1));
  if (command === "calendar-report" || command === "record-replay") {
    const options = projectOptions(args.slice(1), command === "calendar-report" ? ["--config"] : ["--config", "--branch", "--commit", "--check", "--log"]);
    const file = await realpath(options("--config"));
    const config = await readHostConfig(file);
    const manager = requireManager(config);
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
    io.out("Wealth Farm commands: manager owner-review --help; manager calendar-report --config FILE;\n  manager record-replay --config FILE --branch REF --commit SHA --check TEXT --log FILE\n");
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
    try { await serveManager(configFile, io.env, io.log, controller.signal); }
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
  if (manager.calendarReports) {
    if (options.command === "report") {
      const report = await store.readReport(options.report!);
      if (!report) throw new Error("report not found");
      io.out(report.text);
    } else if (options.command === "status") {
      io.out(`run: false; host: not configured; state: ${store.root}\n`);
    } else if (options.command === "migrate") {
      if (await callHostApi(store.paths.socket, "GET", "/status", undefined, 2_000).catch(() => undefined)) throw new Error("stop the Manager host first");
      const counts = await store.migrateToSQLite();
      io.out(`Imported ${counts.tasks} tasks, ${counts.reports} reports and ${counts.events} events into SQLite. Original files were left untouched.\n`);
    } else throw new Error("command is not available in a calendar-only configuration");
    return 0;
  }
  return agentManagerMain(args, io);
}