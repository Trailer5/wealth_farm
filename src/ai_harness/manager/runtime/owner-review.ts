import path from "node:path";
import { realpath } from "node:fs/promises";
import { stdin, stdout } from "node:process";
import {
  isReviewFile, paginateReports, parseReviewRequest, parseReviewResponse, reportGroup, REQUEST_BYTES, RESPONSE_BYTES, REVIEW_VERSION,
  reviewFailure, SEARCH_WINDOW, type Evidence, type ReportDetail, type ReviewResponse,
} from "../review_contract/protocol.ts";
import { pendingDecisionCount, ReportFormatError } from "../../../../agent_loop/src/manager/reports.ts";
import { ManagerNotFoundError, ManagerStore, ReportConflictError, type StoredReport } from "../../../../agent_loop/src/manager/store.ts";
import type { ReportAudit } from "../../../../agent_loop/src/manager/types.ts";
import { PILOT_CONFIG, readHostConfig, type HostConfig } from "./config.ts";
import { control, overview, reportTaskIds, reviewDiff, workerDetail } from "./owner-console.ts";
import { OWNER_CONSOLE, recordOwnerReview, type ReplayedDeliverable } from "./delivery.ts";

async function readRequest(): Promise<unknown> {
  if (stdin.isTTY) throw new TypeError("JSON stdin required");
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of stdin) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > REQUEST_BYTES) throw new TypeError("request too large");
    chunks.push(buffer);
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
}

async function reportDetail(store: ManagerStore, stored: StoredReport, audit: ReportAudit | null, reviewWritable: boolean): Promise<ReportDetail> {
  const { meta, body, decisions } = stored.report;
  const taskIds = reportTaskIds(meta.tasks, audit);
  const tasks = await Promise.all([...taskIds].map(async (id) => {
    const task = /^T-[0-9]{4,}$/.test(id) ? await store.readTask(id) : undefined;
    return { id, title: task?.title ?? id, status: task?.status ?? "unavailable", note: task?.review?.note ?? "" };
  }));
  return { id: meta.id, title: meta.title, status: meta.status, updated: meta.updated, pendingDecisions: pendingDecisionCount(decisions),
    body, revision: meta.revision, tag: stored.tag, decisions: [...decisions], tasks, evidence: reportEvidence(stored, audit), reviewWritable };
}

function reportEvidence(stored: StoredReport, audit: ReportAudit | null): Evidence[] {
  return stored.report.decisions.flatMap((decision): Evidence[] => {
    const deliveries = audit?.items.find((item) => item.ref === decision.id)?.deliverables;
    if (!deliveries?.length) return [{ decisionId: decision.id, reference: decision.title, commit: null, reviewTask: null,
      reviewRun: null, reason: audit ? "no_deliverable" : "no_audit", files: [] }];
    return deliveries.map((delivery) => {
      const locked = delivery.head && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(delivery.head) && delivery.review;
      const { hostReplay } = delivery as ReplayedDeliverable;
      return { decisionId: decision.id, reference: delivery.name, commit: locked ? delivery.head! : null,
        reviewTask: delivery.review?.taskId ?? null, reviewRun: delivery.review?.runId ?? null,
        reason: locked ? null : "not_locked", files: delivery.files.map((file) => file.path).filter(isReviewFile),
        ...(locked && hostReplay ? { hostReplay } : {}) };
    });
  });
}

export async function executeOwnerReview(configFile: string, input: unknown): Promise<ReviewResponse> {
  let request;
  try { request = parseReviewRequest(input); }
  catch { return reviewFailure("invalid_request", "Invalid review request."); }
  let config: HostConfig;
  try { configFile = await realpath(configFile); config = await readHostConfig(configFile); }
  catch { return reviewFailure("config_unavailable", "Owner configuration is missing or unreadable."); }
  if (!config.manager) return reviewFailure("config_unavailable", "Owner configuration lacks a Manager section.");
  const reviewWritable = configFile !== PILOT_CONFIG && !config.manager.calendarReports;
  const store = new ManagerStore(path.join(config.dataDir, "manager"));
  try {
    if (request.op === "getOverview") {
      const data = await overview(store, configFile, config.manager);
      return parseReviewResponse({ version: REVIEW_VERSION, ok: true, op: request.op, data }, request.op);
    }
    if (request.op === "controlManager") {
      if (!await control(store, configFile, { ...config, manager: config.manager }, request.action)) {
        return reviewFailure("unavailable", "此实例或服务状态不支持该操作。启动需要已安装且绑定正确的正式服务。");
      }
      return { version: REVIEW_VERSION, ok: true, op: request.op, data: { accepted: true } };
    }
    if (request.op === "listReports") {
      const { reports, errors } = await store.listReports(undefined, SEARCH_WINDOW + 1);
      if (errors.length) return reviewFailure("unavailable", "Some Manager reports could not be read.");
      const candidates = reports.slice(0, SEARCH_WINDOW);
      const searchable = new Map<string, string>();
      if (request.query) {
        for (const report of candidates) {
          if ((request.status && report.status !== request.status) || (request.group && reportGroup(report.status) !== request.group)) continue;
          const stored = await store.readReport(report.id);
          searchable.set(report.id, stored ? [stored.report.body, ...stored.report.decisions.flatMap((decision) =>
            [decision.title, decision.detail, decision.proposal, decision.comment])].join("\n") : "");
        }
      }
      const data = paginateReports(candidates, request, (report) => searchable.get(report.id) ?? "", reports.length > SEARCH_WINDOW);
      return parseReviewResponse({ version: REVIEW_VERSION, ok: true, op: request.op, data }, request.op);
    }
    if (request.op === "getTask" || request.op === "getDiff") {
      const stored = await store.readReport(request.id);
      if (!stored) return reviewFailure("not_found", "找不到报告。");
      const audit = await store.readAudit(request.id) ?? null;
      if (request.op === "getDiff") {
        const data = await reviewDiff(config.repository?.path, audit, request).catch(() => undefined);
        return data ? { version: REVIEW_VERSION, ok: true, op: request.op, data } :
          reviewFailure("not_found", "没有可显示的已锁定文本快照。文件可能是二进制、过大，或历史提交已被清理。");
      }
      const task = reportTaskIds(stored.report.meta.tasks, audit).has(request.task) ? await store.readTask(request.task) : undefined;
      const data = task && workerDetail(task, request, audit);
      if (!data) return reviewFailure("not_found", "找不到此报告关联的任务或运行。");
      const evidence = reportEvidence(stored, audit).filter((entry) => entry.files.length && (entry.reviewTask === request.task ||
        audit?.items.some((item) => item.ref === entry.decisionId && item.tasks?.includes(request.task))));
      return parseReviewResponse({ version: REVIEW_VERSION, ok: true, op: request.op,
        data: { ...data, evidence: evidence.slice(0, 40), truncated: data.truncated || evidence.length > 40 } }, request.op);
    }
    if (request.op === "getReport") {
      const stored = await store.readReport(request.id);
      if (!stored) return reviewFailure("not_found", "Report not found.");
      const data = await reportDetail(store, stored, await store.readAudit(request.id) ?? null, reviewWritable);
      return parseReviewResponse({ version: REVIEW_VERSION, ok: true, op: request.op, data }, request.op);
    }
    if (!reviewWritable) return reviewFailure("unavailable", "历史试点和日历知会只读。");
    const outcome = await recordOwnerReview(store, request.id, request.tag, {
      decisions: Object.fromEntries(request.decisions.map(({ id, ...change }) => [id, change])),
      comment: request.comment?.replace(/\r\n?/g, "\n").replace(/^(?= {0,3}#{1,6}(?:\s|$))/gm, "\\"),
    }, config.manager.owner, OWNER_CONSOLE);
    const report = await reportDetail(store, outcome.saved, outcome.audit, reviewWritable);
    return parseReviewResponse({ version: REVIEW_VERSION, ok: true, op: request.op,
      data: { report, result: "recorded", recordedAt: report.updated } }, request.op);
  } catch (error) {
    if (error instanceof ReportConflictError) return reviewFailure("conflict", "Report changed; reload before reviewing again.");
    if (error instanceof ManagerNotFoundError) return reviewFailure("not_found", "Report not found.");
    if (error instanceof ReportFormatError && request.op === "saveReview") return reviewFailure("invalid_request", "Decision does not exist or the review is invalid.");
    return reviewFailure("unavailable", "Manager storage could not complete the request.");
  }
}

export async function ownerReviewMain(args: readonly string[]): Promise<number> {
  if (args.length === 1 && args[0] === "--help") {
    stdout.write("Usage: manager owner-review --config FILE\nRead one bounded UTF-8 JSON request from stdin (version 1).\nRead: listReports [group: active|completed], getReport, getOverview, getTask (report id, task, optional run), getDiff (report id, decision, commit, reference, file).\nWrite: saveReview (requires read tag; empty reviews hand off without approving, waking or merging; pilot/calendar are read-only); controlManager (wake a running non-pilot host, stop a bound unit, or start the bound formal unit after host preflight).\nResponds with one versioned JSON envelope.\n");
    return 0;
  }
  let response: ReviewResponse;
  try {
    if (args.length !== 2 || args[0] !== "--config" || !args[1] || args[1].startsWith("--")) throw new TypeError("Invalid arguments");
    response = await executeOwnerReview(args[1], await readRequest());
  } catch {
    response = reviewFailure("invalid_request", "Expected --config FILE and one bounded JSON request on stdin.");
  }
  const output = JSON.stringify(response);
  stdout.write(`${Buffer.byteLength(output) >= RESPONSE_BYTES ? JSON.stringify(reviewFailure("unavailable", "Report response exceeds the review limit.")) : output}\n`);
  return 0;
}