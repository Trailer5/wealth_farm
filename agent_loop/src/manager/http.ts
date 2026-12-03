import { jsonResponse, MAX_JSON_BYTES_PER_CODE_UNIT, readJsonRequest, RequestBodyError } from "../host/web.ts";
import { summarizeInputCache } from "../observability/usage.ts";
import { readBranchStates } from "../repo/branches.ts";
import { isValidBaseRef } from "../repo/git.ts";
import { callHostApi } from "./api.ts";
import { ReportFormatError, type DecisionChange, type ReportReview } from "./reports.ts";
import { ACTIVE_TASK_STATUSES, saveOwnerReview } from "./review.ts";
import { ManagerNotFoundError, ReportConflictError, type ManagerStore } from "./store.ts";
import { DECISION_VALUES, type ReportSummary, type Task } from "./types.ts";

const MAX_BODY_CHARS = 200_000;
const MAX_COMMENT_CHARS = 20_000;
const MAX_DECISION_IDS = 10 + 100;
const REVIEW_JSON_OVERHEAD_BYTES = 8 * 1024;
const MAX_REVIEW_BODY_BYTES = MAX_JSON_BYTES_PER_CODE_UNIT * (MAX_BODY_CHARS + (1 + MAX_DECISION_IDS) * MAX_COMMENT_CHARS) + REVIEW_JSON_OVERHEAD_BYTES;
const DAY_MS = 24 * 3600_000;
const BRANCH_NOTE = /Local branch (agent\/[A-Za-z0-9._/-]+)/;
const ATTENTION_REPORT_STATUSES = new Set(["awaiting-review", "reviewed"]);
// Information-only reports stay in view this long, then move to the history.
const RECENT_INFO_MS = 7 * DAY_MS;
const MAX_HISTORY = 500;

async function hostStatus(store: ManagerStore): Promise<Record<string, unknown> | null> {
  try {
    const response = await callHostApi(store.paths.socket, "GET", "/status", undefined, 2_000);
    return response.status === 200 ? (response.body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function taskCost(task: Task): number {
  return task.runs.reduce((sum, run) => sum + (run.usage?.cost ?? 0), 0);
}

function taskRow(task: Task) {
  const run = task.runs[task.runs.length - 1];
  return {
    id: task.id,
    title: task.title,
    agent: task.agent,
    status: task.status,
    revision: task.revision,
    attempt: task.attempt,
    origin: task.origin,
    ...(task.base ? { base: task.base } : {}),
    cost: taskCost(task),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    lastRun: run ? { runId: run.runId, outcome: run.outcome ?? null, status: run.status ?? null, startedAt: run.startedAt, finishedAt: run.finishedAt ?? null } : null,
  };
}

// What the manager costs and how much of its work the owner takes up.
async function managerStats(store: ManagerStore, tasks: readonly Task[], reports: readonly ReportSummary[], projectRoot?: string) {
  const now = Date.now();
  const weekStart = now - 7 * DAY_MS;
  const monthStart = now - 30 * DAY_MS;
  const weekRuns = tasks.flatMap((task) => task.runs).filter((run) => Date.parse(run.startedAt) >= weekStart);
  let managerCost = 0;
  const managerUsage: unknown[] = [];
  const mergedBranches = new Set<unknown>();
  for (const event of await store.recentEvents(2_000)) {
    if (event.type === "cycle_finished" && Date.parse(event.at) >= weekStart) {
      managerCost += (event.usage as { cost?: number } | undefined)?.cost ?? 0;
      if (!event.skipped && Date.parse(event.at) <= now) managerUsage.push(event.usage);
    }
    if (event.type === "branch_merged") mergedBranches.add(event.branch);
  }
  const decisions: Record<string, number> = { approve: 0, reject: 0, revise: 0, pending: 0 };
  for (const report of reports) {
    if (Date.parse(report.created) < monthStart || report.decisions === 0) continue;
    const stored = await store.readReport(report.id).catch(() => undefined);
    for (const decision of stored?.report.decisions ?? []) decisions[decision.decision] = (decisions[decision.decision] ?? 0) + 1;
  }
  const branches = new Set<string>();
  for (const task of tasks) {
    if (Date.parse(task.createdAt) < monthStart) continue;
    for (const run of task.runs) {
      for (const artifact of run.artifacts ?? []) {
        const branch = BRANCH_NOTE.exec(artifact.summary)?.[1];
        if (branch && isValidBaseRef(branch)) branches.add(branch);
      }
    }
  }
  const branchCounts = { produced: branches.size, merged: 0, open: 0, gone: 0 };
  const states = projectRoot ? await readBranchStates(projectRoot, [...branches]).catch(() => undefined) : undefined;
  for (const branch of branches) {
    const state = states?.get(branch) ?? "gone";
    branchCounts[state === "gone" && mergedBranches.has(branch) ? "merged" : state] += 1;
  }
  return {
    week: {
      runs: weekRuns.length,
      completedRuns: weekRuns.filter((run) => run.outcome === "completed").length,
      workerCost: weekRuns.reduce((sum, run) => sum + (run.usage?.cost ?? 0), 0),
      managerCost,
      cache: {
        manager: summarizeInputCache(managerUsage),
        workers: summarizeInputCache(weekRuns.filter((run) => run.finishedAt && Date.parse(run.startedAt) <= now).map((run) => run.usage)),
      },
    },
    month: { decisions, branches: branchCounts },
  };
}

function indexedStatistics(store: ManagerStore) {
  const now = Date.now();
  const stats = store.readStatistics(now);
  if (!stats) return undefined;
  const { runs, completedRuns, workerCost, managerCost } = stats.week;
  const usage = store.readWeeklyUsageSamples(now);
  const cache = usage ? { manager: summarizeInputCache(usage.manager), workers: summarizeInputCache(usage.workers) } : undefined;
  return { week: { runs, completedRuns, workerCost, managerCost, cache }, month: stats.month };
}

export async function handleManagerStatistics(store: ManagerStore, projectRoot?: string): Promise<Response> {
  const indexed = indexedStatistics(store);
  if (indexed) return jsonResponse(200, indexed);
  const [tasks, { reports }] = await Promise.all([store.listTasks(), store.listReports()]);
  return jsonResponse(200, await managerStats(store, tasks, reports, projectRoot));
}

// The page shows what needs attention in full; the rest is history, fetched a page at a time. Reports and tasks are searched separately.
export type OverviewOptions = { readonly reportHistory?: number; readonly taskHistory?: number; readonly reportQuery?: string; readonly taskQuery?: string; readonly reportKind?: "development" | "monitoring"; readonly includeStats?: boolean };
export type ManagerOverviewOptions = OverviewOptions & { readonly readRun?: () => Promise<boolean | null> };

function historyLimit(value: number | undefined): number {
  return Number.isInteger(value) && value! >= 0 ? Math.min(value!, MAX_HISTORY) : 10;
}

// Matches id or title; a bare number finds the task or report with that number first, so "137" finds T-0137.
function searcher(raw: string | undefined) {
  const query = raw?.trim().toLowerCase().slice(0, 100) ?? "";
  const number = /^\d+$/.test(query) ? Number(query) : undefined;
  const exact = (item: { id: string }) => number !== undefined && Number(/(\d+)$/.exec(item.id)?.[1]) === number;
  return {
    active: query !== "",
    matches: (item: { id: string; title: string }) => !query || exact(item) || item.id.toLowerCase().includes(query) || item.title.toLowerCase().includes(query),
    rank: <T extends { id: string }>(items: T[]) => [...items.filter(exact), ...items.filter((item) => !exact(item))],
  };
}

export async function handleManagerOverview(store: ManagerStore, projectRoot?: string, options: ManagerOverviewOptions = {}): Promise<Response> {
  const recentAfter = new Date(Date.now() - RECENT_INFO_MS).toISOString();
  const indexed = store.readOverview({ reportLimit: historyLimit(options.reportHistory), taskLimit: historyLimit(options.taskHistory), reportQuery: options.reportQuery, taskQuery: options.taskQuery, reportKind: options.reportKind, recentAfter });
  if (indexed) {
    const [host, state, objectives, ideas, lessons, run] = await Promise.all([
      hostStatus(store), store.readState(), store.readObjectives(), store.readText(store.paths.ideas), store.readText(store.paths.lessons),
      options.readRun?.(),
    ]);
    return jsonResponse(200, {
      host, ...indexed, reportErrors: [], lastCycle: state.lastCycle ?? null, nextWakeAt: state.nextWakeAt ?? null,
      lastRetrospectiveAt: state.lastRetrospectiveAt ?? null, run: run ?? null, objectives, ideas, lessons,
      ...(options.includeStats === false ? {} : { stats: indexedStatistics(store) }), dataDir: store.root,
    });
  }
  const [host, { reports, errors }, tasks, state, objectives, ideas, lessons] = await Promise.all([
    hostStatus(store),
    store.listReports(),
    store.listTasks(),
    store.readState(),
    store.readObjectives(),
    store.readText(store.paths.ideas),
    store.readText(store.paths.lessons),
  ]);
  const reportSearch = searcher(options.reportQuery);
  const taskSearch = searcher(options.taskQuery);
  const now = Date.now();
  const pending = reports.filter((report) => report.status === "awaiting-review");
  const monitoringPending = pending.filter((report) => report.incidentId).length;
  const visibleReports = options.reportKind
    ? reports.filter((report) => (report.incidentId ? "monitoring" : "development") === options.reportKind)
    : reports;
  const attention = visibleReports.filter((report) => ATTENTION_REPORT_STATUSES.has(report.status));
  const recent = visibleReports.filter((report) => report.status === "for-info" && now - Date.parse(report.created) < RECENT_INFO_MS);
  const shown = new Set([...attention, ...recent].map((report) => report.id));
  const reportHistory = reportSearch.rank(visibleReports.filter((report) => !shown.has(report.id) && reportSearch.matches(report)));
  const newestFirst = [...tasks].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).filter(taskSearch.matches);
  const closedTasks = taskSearch.rank(newestFirst.filter((task) => !ACTIVE_TASK_STATUSES.has(task.status)));
  return jsonResponse(200, {
    host,
    reports: {
      awaitingReview: { development: pending.length - monitoringPending, monitoring: monitoringPending },
      attention,
      recent,
      history: reportHistory.slice(0, historyLimit(options.reportHistory)),
      historyTotal: reportHistory.length,
    },
    reportErrors: errors,
    tasks: {
      active: newestFirst.filter((task) => ACTIVE_TASK_STATUSES.has(task.status)).map(taskRow),
      closed: closedTasks.slice(0, historyLimit(options.taskHistory)).map(taskRow),
      closedTotal: closedTasks.length,
    },
    lastCycle: state.lastCycle ?? null,
    nextWakeAt: state.nextWakeAt ?? null,
    lastRetrospectiveAt: state.lastRetrospectiveAt ?? null,
    run: await options.readRun?.() ?? null,
    objectives,
    ideas,
    lessons,
    ...(options.includeStats === false ? {} : { stats: await managerStats(store, tasks, reports, projectRoot) }),
    dataDir: store.root,
  });
}

export async function handleGetReport(store: ManagerStore, id: string): Promise<Response> {
  try {
    const stored = await store.readReport(id);
    if (!stored) return jsonResponse(404, { error: "report not found" });
    return jsonResponse(200, { tag: stored.tag, meta: stored.report.meta, body: stored.report.body, decisions: stored.report.decisions, audit: (await store.readAudit(id)) ?? null });
  } catch (error) {
    if (error instanceof ManagerNotFoundError) return jsonResponse(404, { error: "report not found" });
    if (error instanceof ReportFormatError) return jsonResponse(422, { error: `report file cannot be read: ${error.message}` });
    throw error;
  }
}

class InvalidReview extends Error {}

function parseReview(body: unknown): { tag: string; review: ReportReview } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new InvalidReview("body must be a JSON object");
  const record = body as Record<string, unknown>;
  if (typeof record.tag !== "string" || !/^[0-9a-f]{16}$/.test(record.tag)) throw new InvalidReview("tag of the loaded report is required");
  const review: { body?: string; comment?: string; decisions?: Record<string, DecisionChange> } = {};
  if (record.body !== undefined) {
    if (typeof record.body !== "string" || record.body.length > MAX_BODY_CHARS) throw new InvalidReview(`body must be text of at most ${MAX_BODY_CHARS} characters`);
    review.body = record.body;
  }
  if (record.comment !== undefined) {
    if (typeof record.comment !== "string" || record.comment.length > MAX_COMMENT_CHARS) throw new InvalidReview(`comment must be text of at most ${MAX_COMMENT_CHARS} characters`);
    review.comment = record.comment;
  }
  if (record.decisions !== undefined) {
    if (typeof record.decisions !== "object" || record.decisions === null || Array.isArray(record.decisions)) throw new InvalidReview("decisions must be an object");
    const decisions: Record<string, DecisionChange> = {};
    for (const [id, value] of Object.entries(record.decisions as Record<string, unknown>)) {
      const change = value as Record<string, unknown> | null;
      if (!/^D\d{1,2}$/.test(id) || typeof change !== "object" || change === null) throw new InvalidReview(`invalid decision ${id}`);
      if (change.decision !== undefined && !(DECISION_VALUES as readonly unknown[]).includes(change.decision)) throw new InvalidReview(`decision must be one of ${DECISION_VALUES.join(", ")}`);
      if (change.comment !== undefined && (typeof change.comment !== "string" || change.comment.length > MAX_COMMENT_CHARS)) throw new InvalidReview(`comment of ${id} is too long`);
      decisions[id] = {
        ...(change.decision !== undefined ? { decision: change.decision as string } : {}),
        ...(change.comment !== undefined ? { comment: change.comment as string } : {}),
      };
    }
    review.decisions = decisions;
  }
  return { tag: record.tag, review };
}

// The owner's save on the page; see saveOwnerReview for what approval does.
export async function handleSaveReview(store: ManagerStore, id: string, body: unknown, username: string, projectRoot?: string): Promise<Response> {
  let parsed;
  try {
    parsed = parseReview(body);
  } catch (error) {
    if (error instanceof InvalidReview) return jsonResponse(400, { error: error.message });
    throw error;
  }
  let outcome;
  try {
    outcome = await saveOwnerReview(store, id, parsed.tag, parsed.review, { by: username, repository: projectRoot, via: "on the page" });
  } catch (error) {
    if (error instanceof ManagerNotFoundError) return jsonResponse(404, { error: "report not found" });
    if (error instanceof ReportConflictError) return jsonResponse(409, { error: error.message });
    if (error instanceof ReportFormatError) return jsonResponse(400, { error: error.message });
    throw error;
  }
  const { saved, audit, merges } = outcome;
  return jsonResponse(200, { tag: saved.tag, meta: saved.report.meta, body: saved.report.body, decisions: saved.report.decisions, audit, merges });
}

export async function handleSaveReviewRequest(store: ManagerStore, id: string, request: Request, username: string, projectRoot?: string): Promise<Response> {
  let body: unknown;
  try {
    body = await readJsonRequest(request, MAX_REVIEW_BODY_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyError) return jsonResponse(error.status, { error: error.message });
    throw error;
  }
  return handleSaveReview(store, id, body, username, projectRoot);
}

export async function handleGetTask(store: ManagerStore, id: string): Promise<Response> {
  const task = await store.readTask(id).catch(() => undefined);
  if (!task) return jsonResponse(404, { error: "task not found" });
  return jsonResponse(200, { task });
}

export async function handleManagerControl(store: ManagerStore, body: unknown, username: string, setRun?: (run: boolean) => Promise<void>): Promise<Response> {
  const action = (body as { action?: unknown } | null)?.action;
  if (action === "start" || action === "stop") {
    if (!setRun) return jsonResponse(501, { error: "manager start and stop are not configured" });
    const run = action === "start";
    try {
      await setRun(run);
    } catch (error) {
      return jsonResponse(500, { error: error instanceof Error ? error.message : String(error) });
    }
    await store.appendEvent({ at: new Date().toISOString(), type: "run_changed", run, by: username });
    return jsonResponse(200, { run });
  }
  if (action === "wake") {
    const response = await callHostApi(store.paths.socket, "POST", "/wake", { reason: `on the page by ${username}` }, 2_000).catch(() => undefined);
    if (response?.status !== 202) return jsonResponse(409, { error: "the manager is not running" });
    return jsonResponse(202, { ok: true });
  }
  return jsonResponse(400, { error: "action must be start, stop or wake" });
}
