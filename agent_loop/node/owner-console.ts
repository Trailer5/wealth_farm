import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { callHostApi } from "../src/manager/api.ts";
import type { ManagerStore } from "../src/manager/store.ts";
import type { DeliverableFacts, ReportAudit, Task } from "../src/manager/types.ts";
import { UsageObserver } from "../src/observability/usage.ts";
import { hostGit } from "../src/repo/git.ts";
import { WORKER_RUN_ID, WORKER_TASK_ID, type ControlManager, type GetDiff, type GetTask, type ManagerOverview, type ReviewDiff, type WorkerDetail } from "../../src/ai_harness/manager/review_contract/protocol.ts";
import type { HostConfig, ManagerConfig } from "./config.ts";
import { diagnoseHost } from "./platform.ts";

const exec = promisify(execFile);
export const PILOT_CONFIG = "/etc/wealth-farm/manager.json";
const FORMAL_CONFIG = "/etc/wealth-farm/manager-formal/manager.json";
const UNITS = new Map([[PILOT_CONFIG, "wealth-farm-manager.service"], [FORMAL_CONFIG, "wealth-farm-manager-formal.service"]]);
const ENTRY = fileURLToPath(new URL("./main.ts", import.meta.url));
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const WEEK = 7 * 24 * 60 * 60 * 1000;
const MAX_FILE_BYTES = 192 * 1024;

async function systemctl(unit: string, args: readonly string[]): Promise<string> {
  return (await exec("/usr/bin/systemctl", [...args, "--no-pager", unit], { timeout: 4_000, maxBuffer: 8_192 })).stdout.trim();
}

async function serviceState(configFile: string): Promise<string | null> {
  const unit = UNITS.get(configFile);
  if (!unit) return null;
  const lines = (await systemctl(unit, ["show", "--property=LoadState,ActiveState,ExecStart"]).catch(() => "")).split("\n");
  const start = lines.find((line) => line.startsWith("ExecStart="));
  const args = start?.match(/^ExecStart=\{ path=[^;]+; argv\[\]=([^;]+) ; ignore_errors=no ; [^}]*\}$/)?.[1]?.split(" ");
  if (!args || args.slice(-5).join(" ") !== `${ENTRY} manager serve --config ${configFile}`) return null;
  return lines.includes("LoadState=loaded") ? lines.find((line) => line.startsWith("ActiveState="))?.slice(12) ?? null : null;
}

async function runtimeIdentity(): Promise<ManagerOverview["runtime"]> {
  try {
    const value = JSON.parse(await readFile(new URL("../wealth-farm-runtime.json", import.meta.url), "utf8"));
    if (/^[a-f0-9]{64}$/.test(value.sha256) && SHA.test(value.sourceHead) && ["clean", "modified"].includes(value.sourceState)) return value;
  } catch { return; }
}

function mayStart(configFile: string, calendar: boolean, service: string | null, hasHost: boolean): boolean {
  return configFile === FORMAL_CONFIG && !calendar && !hasHost && (service === "inactive" || service === "failed");
}

export async function overview(store: ManagerStore, configFile: string, manager: ManagerConfig): Promise<ManagerOverview> {
  const [service, response, state, sample, queued, runtime, events] = await Promise.all([
    serviceState(configFile), callHostApi(store.paths.socket, "GET", "/status", undefined, 2_000).catch(() => undefined),
    store.readState(), store.listTasks(undefined, 100), store.listTasks(["queued"]), runtimeIdentity(), store.recentEvents(1_000),
  ]);
  const host = response?.status === 200 ? response.body as { paused: boolean; running: { task: string }[];
    cycle: { running: boolean; nextWakeAt: string | null }; settings: { concurrency: number } } : undefined;
  const running = (host?.running ?? []).map(({ task }) => task).filter((task) => WORKER_TASK_ID.test(task));
  const now = Date.now();
  const since = new Date(now - WEEK).toISOString();
  const until = new Date(now).toISOString();
  const observer = new UsageObserver({ since, until });
  let sampledRuns = 0;
  for (const task of sample) {
    for (const run of task.runs) {
      if (!run.finishedAt || run.finishedAt < since || run.finishedAt >= until) continue;
      sampledRuns++;
      observer.observe({ type: "model_call", at: run.finishedAt, usage: run.usage });
    }
  }
  const { reportedCacheHitRate, tokenCoverage, missingUsageCalls, missingCacheMetricCalls } = observer.snapshot().total;
  const managerUsage = new UsageObserver({ since, until });
  for (const event of events) {
    if (event.type === "cycle_finished") managerUsage.observe({ type: "model_call", at: event.at, usage: event.usage });
  }
  return {
    consoleRevision: 1,
    ...(runtime ? { runtime } : {}),
    state: service === "deactivating" ? "stopping" : host ? (host.cycle.running ? "running" : host.paused ? "paused" : "waiting") :
      service === "failed" ? "failed" : service === "active" && !manager.run ? "paused" :
        service === "activating" || service === "active" ? "starting" : service === "inactive" || !manager.run ? "stopped" : "unavailable",
    canWake: configFile !== PILOT_CONFIG && !manager.calendarReports && Boolean(host) && service !== "deactivating",
    canStart: mayStart(configFile, manager.calendarReports ?? false, service, Boolean(host)),
    canStop: !manager.calendarReports && (service === "active" || service === "activating"), lastCycle: state.lastCycle?.finishedAt ?? state.lastCycle?.startedAt ?? null,
    nextWake: host?.cycle.nextWakeAt ?? null, running, queued: queued.length, concurrency: host?.settings.concurrency ?? manager.concurrency,
    sampledRuns, cacheHit: reportedCacheHitRate, cacheCoverage: tokenCoverage,
    managerCacheHit: managerUsage.snapshot().total.reportedCacheHitRate,
    missingUsageRuns: missingUsageCalls, missingCacheMetricRuns: missingCacheMetricCalls,
  };
}

export async function control(store: ManagerStore, configFile: string, config: HostConfig & { manager: ManagerConfig },
  action: ControlManager["action"]): Promise<boolean> {
  if (config.manager.calendarReports || (action === "wake" && configFile === PILOT_CONFIG)) return false;
  if (action === "wake") {
    const response = await callHostApi(store.paths.socket, "POST", "/wake", { reason: `VS Code Owner: ${config.manager.owner}` }, 2_000).catch(() => undefined);
    return response?.status === 202;
  }
  const unit = UNITS.get(configFile);
  if (!unit) return false;
  const state = await serviceState(configFile);
  if (action === "start") {
    const host = await callHostApi(store.paths.socket, "GET", "/status", undefined, 2_000).catch(() => undefined);
    if (!mayStart(configFile, false, state, host?.status === 200)) return false;
    const diagnosis = await diagnoseHost(config, true, AbortSignal.timeout(10_000));
    if (!diagnosis.ok) throw new Error("Manager 宿主预检失败，请在宿主运行 doctor 后核对环境。");
    if (!mayStart(configFile, false, await serviceState(configFile), false)) return false;
  } else if (state !== "active" && state !== "activating") return false;
  const { updateManagerConfig } = await import("./manager.ts");
  const run = action === "start";
  await updateManagerConfig(configFile, { run });
  try { await systemctl(unit, [action, "--no-block"]); }
  catch (error) {
    if (run !== config.manager.run) await updateManagerConfig(configFile, { run: config.manager.run });
    throw error;
  }
  return true;
}

export function reportTaskIds(tasks: readonly string[], audit: ReportAudit | null): Set<string> {
  return new Set([...tasks, ...audit?.items.flatMap((item) => [
    ...item.tasks ?? [], ...item.deliverables?.flatMap(({ review }) => review ? [review.taskId] : []) ?? [],
  ]) ?? []]);
}

export function workerDetail(task: Task, request: GetTask, audit: ReportAudit | null): Omit<WorkerDetail, "evidence"> | undefined {
  if (request.run && !audit?.items.some((item) => item.deliverables?.some(({ review }) => review?.taskId === task.id && review.runId === request.run))) return;
  const runs = task.runs.filter(({ runId }) => WORKER_RUN_ID.test(runId));
  const pinned = request.run ? runs.find(({ runId }) => runId === request.run) : undefined;
  if (request.run && !pinned) return;
  let truncated = runs.length > 12 || task.notes.length > 12;
  const clip = (value: string | undefined, max: number) => {
    if (!value) return "";
    if (value.length > max) truncated = true;
    return value.slice(0, max);
  };
  const instructions = clip(task.instructions, 24_000);
  const review = clip(task.review?.note, 8_000);
  const notes = task.notes.slice(-12).reverse().map(({ at, note }) => ({ at, note: clip(note, 2_000) }));
  const history = runs.filter(({ runId }) => runId !== pinned?.runId).slice(-12).reverse();
  const details = (pinned ? [pinned, ...history] : history).map((run) => {
    if ((run.artifacts?.length ?? 0) > 12 || run.artifacts?.some(({ truncated }) => truncated)) truncated = true;
    return { id: run.runId, at: run.startedAt, status: run.outcome ?? run.status ?? "running", answer: clip(run.answer, 12_000), error: clip(run.error, 2_000),
      artifacts: run.artifacts?.slice(0, 12).map(({ name, summary }) => ({ name: clip(name, 200), summary: clip(summary, 1_000) })) ?? [] };
  });
  return { id: task.id, title: task.title, status: task.status, agent: task.agent, instructions, review, notes, runs: details, truncated };
}

function deliveryFor(audit: ReportAudit | null, request: GetDiff): DeliverableFacts | undefined {
  return audit?.items.find(({ ref }) => ref === request.decision)?.deliverables?.find((delivery) =>
    delivery.name === request.reference && delivery.head === request.commit && delivery.review &&
    delivery.files.some(({ path }) => path === request.file));
}

async function readBlob(repo: string, commit: string, file: string): Promise<string | null> {
  const git = (args: readonly string[]) => hostGit(repo, args, { env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" } });
  if ((await git(["cat-file", "-t", commit])).trim() !== "commit") throw new Error("Unavailable commit");
  const listing = await git(["ls-tree", "-z", commit, "--", file]);
  if (!listing) return null;
  const tab = listing.indexOf("\t");
  const match = /^100(?:644|755) blob ([a-f0-9]+)$/.exec(listing.slice(0, tab));
  if (!match || listing.slice(tab + 1) !== `${file}\0` || !SHA.test(match[1])) throw new Error("Unsupported file type");
  const size = Number((await git(["cat-file", "-s", match[1]])).trim());
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE_BYTES) throw new Error("File too large");
  const content = await git(["cat-file", "blob", match[1]]);
  if (content.includes("\0") || content.includes("\ufffd")) throw new Error("Binary or non-UTF-8 file");
  return content;
}

export async function reviewDiff(repo: string | undefined, audit: ReportAudit | null, request: GetDiff): Promise<ReviewDiff | undefined> {
  const delivery = deliveryFor(audit, request);
  if (!repo || !delivery?.base || !SHA.test(delivery.base)) return;
  const [before, after] = await Promise.all([readBlob(repo, delivery.base, request.file), readBlob(repo, request.commit, request.file)]);
  return before === null && after === null ? undefined : { before, after };
}