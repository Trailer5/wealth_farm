import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { ManagerStore } from "../../../../agent_loop/src/index.ts";
import { FORMAL_CONFIG, readHostConfig } from "./config.ts";
import type { ManagerEvent, Task } from "../../../../agent_loop/src/manager/types.ts";
import type { ParsedReport } from "../../../../agent_loop/src/manager/reports.ts";

function counts(values: string[]) {
  const result: Record<string, number> = Object.create(null);
  for (const value of values) result[value] = (result[value] ?? 0) + 1;
  return result;
}

function spending(records: { usage?: unknown }[]) {
  const amounts = records.flatMap(({ usage }) => usage && typeof usage === "object" && "cost" in usage &&
    typeof usage.cost === "number" && Number.isFinite(usage.cost) ? [usage.cost] : []);
  return { reported: amounts.length, total: records.length,
    cost: amounts.length ? amounts.reduce((sum, value) => sum + value, 0) : null };
}

export function taskSummary(tasks: Task[]) {
  const runs = tasks.flatMap(task => task.runs);
  const retries = tasks.flatMap(task => task.runs.filter((run, index) => task.runs[index + 1]?.revision === run.revision));
  const seconds = runs.flatMap(run => {
    const duration = Date.parse(run.finishedAt ?? "") - Date.parse(run.startedAt);
    return duration >= 0 ? [duration / 1000] : [];
  }).sort((left, right) => left - right);
  const percentile = (fraction: number) => seconds[Math.ceil(seconds.length * fraction) - 1] ?? null;
  const accepted = tasks.filter(task => task.status === "accepted");
  const priced = accepted.flatMap(task => {
    const spend = spending(task.runs);
    return spend.cost !== null && spend.reported === spend.total ? [spend.cost] : [];
  });
  return {
    tasks: tasks.length, statuses: counts(tasks.map(task => task.status)), agents: counts(tasks.map(task => task.agent)),
    origins: counts(tasks.map(task => task.origin.kind)),
    terminal: tasks.filter(task => ["accepted", "partially-accepted", "abandoned"].includes(task.status)).length,
    singleAccepted: accepted.filter(task => task.revision === 1 && task.runs.length === 1).length,
    revised: tasks.filter(task => task.revision > 1).length, multipleRuns: tasks.filter(task => task.runs.length > 1).length,
    runs: runs.length, outcomes: counts(runs.map(run => run.outcome ?? "unknown")),
    workerStatus: counts(runs.map(run => run.status ?? "unknown")),
    missingFinal: runs.filter(run => run.status === "model_error" && run.error?.includes("stream ended without a final response")).length,
    retries: retries.length, retryAfter: counts(retries.map(run => run.status ?? "unknown")),
    durationSeconds: { valid: seconds.length, median: percentile(0.5), p90: percentile(0.9) },
    workers: spending(runs), accepted: accepted.length, priced: priced.length,
    meanAcceptedCost: priced.length ? priced.reduce((sum, value) => sum + value, 0) / priced.length : null,
  };
}

export function reviewSummary(reports: ParsedReport[], events: ManagerEvent[]) {
  const ids = new Set(reports.map(report => report.meta.id));
  const legacy = new Set<string>();
  const first = new Map<string, string>();
  const reviews = events.filter(event => event.type === "report_reviewed" && typeof event.report === "string" && ids.has(event.report));
  for (const event of reviews.sort((left, right) => Number(left.revision) - Number(right.revision))) {
    const snapshot = event.decisions;
    if (!snapshot || typeof snapshot !== "object" || !Number.isInteger(event.revision) || Number(event.revision) < 1) {
      legacy.add(String(event.report));
      continue;
    }
    const choices = Array.isArray(snapshot) ? snapshot : Object.entries(snapshot).map(([id, decision]) => ({ id, decision }));
    for (const choice of choices) {
      if (typeof choice?.id !== "string" || !["pending", "approve", "reject", "revise"].includes(choice.decision)) {
        legacy.add(String(event.report));
        break;
      }
      const key = `${event.report}/${choice.id}`;
      if (choice.decision !== "pending" && !first.has(key)) first.set(key, choice.decision);
    }
  }
  for (const key of first.keys()) if (legacy.has(key.split("/")[0]!)) first.delete(key);
  const cycles = events.filter(event => event.type === "cycle_finished" && !event.skipped);
  return {
    reports: reports.length, awaiting: reports.filter(report => report.meta.status === "awaiting-review").length,
    closedPending: reports.filter(report => report.meta.status === "closed").flatMap(report => report.decisions)
      .filter(choice => choice.decision === "pending").length,
    decisions: counts(reports.flatMap(report => report.decisions.map(choice => choice.decision))),
    first: counts([...first.values()]), legacy: legacy.size,
    mergeEvents: counts(events.filter(event => ["branch_merged", "merge_confirmed", "merge_refused"].includes(event.type))
      .map(event => event.type)),
    manager: spending(cycles.map(event => ({ usage: event.usage }))),
  };
}

type Options = { since?: string; until?: string; split?: string; agent?: string; model?: string; models?: boolean; details?: boolean };

function timestamp(value: string) {
  const time = Date.parse(value);
  if (!/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d))?$/.test(value) ||
      !Number.isFinite(time) || new Date(value.slice(0, 10)).toISOString().slice(0, 10) !== value.slice(0, 10)) {
    throw new Error("日期需为有效的 YYYY-MM-DD 或带时区的 ISO 时间");
  }
  return time;
}

export async function dispatchTraces(dataDir: string) {
  const directory = join(dataDir, "runs");
  const files = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const traces = new Map<string, string | null>();
  for (const file of files) {
    if (!/^[\w-]+\.jsonl$/.test(file)) continue;
    const stream = createReadStream(join(directory, file));
    try {
      for await (const line of createInterface({ input: stream })) {
        let request;
        try { request = JSON.parse(line); } catch { break; }
        if (request?.type === "request" && request.origin === "manager" && request.runId === file.slice(0, -6) &&
            typeof request.managerTaskId === "string" && typeof request.managerRunId === "string") {
          const key = `${request.managerTaskId}/${request.managerRunId}`;
          traces.set(key, traces.has(key) ? null : request.runId);
        }
        break;
      }
    } finally { stream.destroy(); }
  }
  return traces;
}

async function traceFacts(dataDir: string, runId: string) {
  const facts: Record<string, string> = {};
  if (!/^[\w-]+$/.test(runId)) return facts;
  const stream = createReadStream(join(dataDir, "runs", `${runId}.jsonl`));
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      if (record?.runId !== runId) continue;
      if (record.type === "request" && record.origin !== "manager") break;
      if (record.type === "project_instructions" && typeof record.projectFingerprint === "string") {
        facts.projectFingerprint = record.projectFingerprint;
      }
      if (record.type === "run_started") {
        for (const field of ["agentVersion", "executionProfile", "roleFingerprint", "configFingerprint"]) {
          if (typeof record[field] === "string") facts[field] = record[field];
        }
      } else if (record.type === "model_call" && record.purpose === "turn") {
        if (typeof record.model === "string" && record.model) facts.model = record.model;
        break;
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  } finally { stream.destroy(); }
  return facts;
}

export async function history(dataDir: string, options: Options = {}) {
  const start = options.since === undefined ? -Infinity : timestamp(options.since);
  const end = options.until === undefined ? Infinity : timestamp(options.until);
  const split = options.split === undefined ? undefined : timestamp(options.split);
  if (start >= end || (split !== undefined && !(start < split && split < end))) throw new Error("需要 since < split < until");
  const root = join(dataDir, "manager");
  try { await stat(join(root, "manager.sqlite")); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { gap: "history_missing", windows: [] };
    throw error;
  }
  const store = new ManagerStore(root);
  const filtered = Boolean(options.agent || options.model);
  const models = options.models || Boolean(options.model);
  const traces = models ? await dispatchTraces(dataDir) : new Map<string, string | null>();
  const facts = new Map<string, Record<string, string>>();
  const entries: { task: Task; model: string; created: number }[] = [];
  for (const task of await store.listTasks()) {
    const created = timestamp(task.createdAt);
    if (created < start || created >= end || (options.agent && task.agent !== options.agent)) continue;
    const names = new Set<string>();
    if (models) for (const run of task.runs) {
      const key = `${task.id}/${run.runId}`;
      const traceId = traces.get(key);
      const info: Record<string, string> = traceId ? { traceId, ...await traceFacts(dataDir, traceId) } : {};
      facts.set(run.runId, info);
      names.add(info.model ?? "unknown");
    }
    const model = !names.size || names.has("unknown") ? "unknown" : names.size > 1 ? "mixed" : [...names][0]!;
    if (!options.model || model === options.model) entries.push({ task, model, created });
  }
  const reports: ParsedReport[] = [];
  const events = filtered ? [] : await store.recentEvents(-1);
  if (!filtered) for (const summary of (await store.listReports()).reports) {
    const created = timestamp(summary.created);
    if (created < start || created >= end) continue;
    const stored = await store.readReport(summary.id);
    if (!stored) throw new Error("报告在复盘期间发生变化，请重试");
    reports.push(stored.report);
  }
  const boundaries = split === undefined ? [start, end] : [start, split, end];
  const windows = boundaries.slice(1).map((until, index) => {
    const since = boundaries[index]!;
    const inside = (time: number) => time >= since && time < until;
    const group = entries.filter(entry => inside(entry.created));
    const tasks = group.map(entry => entry.task);
    const cohort = reports.filter(report => inside(timestamp(report.meta.created)));
    return {
      since: Number.isFinite(since) ? new Date(since).toISOString() : null,
      until: Number.isFinite(until) ? new Date(until).toISOString() : null,
      ...taskSummary(tasks),
      ...(models && { models: counts(group.map(entry => entry.model)) }),
      ...(!filtered && reviewSummary(cohort, events.filter(event => event.type === "report_reviewed" || inside(timestamp(event.at))))),
      ...(options.details && { details: {
        tasks: tasks.map(task => ({ id: task.id, status: task.status, agent: task.agent,
          runs: task.runs.map(({ revision, runId, status }) => ({ revision, runId, status, ...facts.get(runId) })) })),
        ...(!filtered && { reports: cohort.map(report => ({ id: report.meta.id, status: report.meta.status, tasks: report.meta.tasks,
          decisions: report.decisions.map(({ id, decision }) => ({ id, decision })) })) }),
      } }),
    };
  });
  return { gap: null, windows };
}

async function main() {
  const { values } = parseArgs({ options: {
    since: { type: "string" }, until: { type: "string" }, split: { type: "string" }, agent: { type: "string" },
    model: { type: "string" }, models: { type: "boolean" }, details: { type: "boolean" }, help: { type: "boolean" },
  } });
  if (values.help) return console.log(`只读复盘 Manager 工作历史，输出 JSON。不启动服务，不调用模型。
./manager.sh history [--since 日期] [--until 日期] [--split 分界日期]
./manager.sh history --since 2026-12-01 --split 2026-12-10 --until 2026-12-19
./manager.sh history --agent workspace --models --details
日期为 UTC 左闭右开，可用带时区的 ISO 时间。任务和报告按创建时间归组，展示读取时的完整结果。
--models 关联主模型，--model 名称 筛选模型；--agent 角色 或 --model 只统计 Worker。
--details 增加编号和状态；与 --models 同用可查看执行档位、角色和配置指纹。`);
  if (values.agent === "" || values.model === "") throw new Error("筛选条件不能为空");
  const config = await readHostConfig(FORMAL_CONFIG);
  const result = await history(config.dataDir, values);
  console.log(JSON.stringify({ ...result, notes: [
    "按创建时间归组，包含后续修订和验收；周期与合入按事件时间。阶段差异不代表因果。",
    "同修订重跑前的状态不等于原因。成本仅汇总已上报部分，批准不等于合入。",
    ...(values.agent || values.model ? ["仅统计筛选后的 Worker，不分摊 Manager 和报告。"] : []),
  ], next_actions: result.gap ? ["尚无 Manager 历史库，请先确认配置和运行历史。"] : ["按任务和运行编号核查异常及原始证据。"] }, null, 2));
  if (result.gap) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof TypeError && "code" in error ? error.message : "复盘失败，请检查参数、配置及历史库。用 ./manager.sh history --help 查看用法。");
    process.exitCode = 2;
  });
}