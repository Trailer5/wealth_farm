export const REVIEW_VERSION = 1;
export const REQUEST_BYTES = 64 * 1024;
export const RESPONSE_BYTES = 2 * 1024 * 1024;
export const SEARCH_WINDOW = 200;
export const REPORT_STATUSES = ["awaiting-review", "for-info", "reviewed", "acknowledged", "closed", "discarded"] as const;
export const REVIEW_CHOICES = ["approve", "revise", "reject"] as const;
export const ERROR_CODES = ["invalid_request", "not_found", "conflict", "config_unavailable", "unavailable", "timeout"] as const;

export type ReportStatus = typeof REPORT_STATUSES[number];
export type ReportGroup = "active" | "completed";
export type ReviewChoice = typeof REVIEW_CHOICES[number];
export type ReviewErrorCode = typeof ERROR_CODES[number];
export type ReportSummary = { id: string; title: string; status: ReportStatus; updated: string; pendingDecisions: number };
export type Decision = { id: string; title: string; detail: string; proposal: string; decision: string; comment: string };
export type TaskReference = { id: string; title: string; status: string; note: string };
export type Evidence = { decisionId: string; reference: string; commit: string | null; reviewTask: string | null; reviewRun: string | null; reason: string | null; files: string[];
  hostReplay?: { by: string; at: string; check: string; logSha256: string } };
export type ReportDetail = ReportSummary & { body: string; revision: number; tag: string; decisions: Decision[]; tasks: TaskReference[]; evidence: Evidence[];
  reviewWritable?: boolean };
export function calendarLocator(report: ReportDetail): { id: string; at: string } | undefined {
  if (report.status !== "for-info" || !/^执行日历提醒：(到期|逾期|阻塞|延期)$/.test(report.title)) return;
  const match = /匿名节点 (CAL-[a-f0-9]{16})：(?:到期|逾期|阻塞|延期)。期限（UTC）：[^。]+。日历快照：(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z)。/.exec(report.body);
  if (match) return { id: match[1], at: match[2] };
}
export type ReportList = { reports: ReportSummary[]; nextOffset: number | null; windowLimited: boolean };
export type SavedReview = { report: ReportDetail; result: "recorded"; recordedAt: string };
export type ListReports = { version: 1; op: "listReports"; status?: ReportStatus; group?: ReportGroup; query?: string; limit: number; offset: number };
export type GetReport = { version: 1; op: "getReport"; id: string };
export type ReviewChange = { id: string; decision?: ReviewChoice; comment?: string };
export type SaveReview = { version: 1; op: "saveReview"; id: string; tag: string; decisions: ReviewChange[]; comment?: string };
export type GetOverview = { version: 1; op: "getOverview" };
export type ControlManager = { version: 1; op: "controlManager"; action: "wake" | "start" | "stop" };
export type GetTask = { version: 1; op: "getTask"; id: string; task: string; run?: string };
export type GetDiff = { version: 1; op: "getDiff"; id: string; decision: string; commit: string; reference: string; file: string };
export const MANAGER_STATES = ["running", "waiting", "paused", "starting", "stopping", "stopped", "failed", "unavailable"] as const;
export type ManagerOverview = {
  consoleRevision?: 1;
  reviewHandoff?: true;
  runtime?: { sha256: string; sourceHead: string; sourceState: "clean" | "modified" };
  state: typeof MANAGER_STATES[number]; canWake: boolean; canStart: boolean; canStop: boolean;
  lastCycle: string | null; nextWake: string | null; running: string[]; queued: number; concurrency: number;
  sampledRuns: number; cacheHit: number | null; cacheCoverage: number | null;
  managerCacheHit?: number | null;
  missingUsageRuns?: number; missingCacheMetricRuns?: number;
};
export type WorkerDetail = {
  id: string; title: string; status: string; agent: string; instructions: string; review: string;
  notes: { at: string; note: string }[];
  runs: { id: string; at: string; status: string; answer: string; error: string; artifacts: { name: string; summary: string }[] }[];
  evidence: Evidence[];
  truncated: boolean;
};
export type ReviewDiff = { before: string | null; after: string | null };
export type ReadRequest = ListReports | GetReport;
export type ReviewRequest = ReadRequest | SaveReview | GetOverview | GetTask | GetDiff | ControlManager;
export type ResultData = { listReports: ReportList; getReport: ReportDetail; saveReview: SavedReview;
  getOverview: ManagerOverview; getTask: WorkerDetail;
  getDiff: ReviewDiff; controlManager: { accepted: true } };
export type ReviewResponse<Op extends ReviewRequest["op"] = ReviewRequest["op"]> =
  | { version: 1; ok: true; op: Op; data: ResultData[Op] }
  | { version: 1; ok: false; error: { code: ReviewErrorCode; message: string } };

const REPORT_ID = /^R-[0-9]{8}-[0-9]{3}$/;
const DECISION_ID = /^D[0-9]{1,2}$/;
const TAG = /^[a-f0-9]{16}$/;
const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
export const WORKER_TASK_ID = /^T-\d{4,20}$/;
export const WORKER_RUN_ID = /^[\w.-]{1,120}$/;

export function isReviewFile(value: unknown): value is string {
  return typeof value === "string" && value.length <= 512 && !/[:\\\x00-\x1f\x7f]/.test(value) &&
    value.split("/").every((part) => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}

function invalid(): never { throw new TypeError("Invalid Manager review protocol data"); }

function object(value: unknown, allowed?: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  const record = value as Record<string, unknown>;
  if (allowed && Object.keys(record).some((key) => !allowed.includes(key))) return invalid();
  return record;
}

function text(value: unknown, max = RESPONSE_BYTES, pattern?: RegExp): string {
  if (typeof value !== "string" || value.length > max || (pattern && (value.trim() !== value || !pattern.test(value)))) return invalid();
  return value;
}

function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) return invalid();
  return value;
}

function choice<Value extends string>(value: unknown, choices: readonly Value[]): Value {
  if (typeof value !== "string" || !choices.includes(value as Value)) return invalid();
  return value as Value;
}

function array<Value>(value: unknown, parse: (entry: unknown) => Value, max = RESPONSE_BYTES): Value[] {
  if (!Array.isArray(value) || value.length > max) return invalid();
  return value.map(parse);
}

function nullableText(value: unknown, pattern?: RegExp): string | null {
  return value === null ? null : text(value, RESPONSE_BYTES, pattern);
}

export function parseReviewRequest(value: unknown): ReviewRequest {
  const input = object(value);
  if (input.version !== REVIEW_VERSION) return invalid();
  if (input.op === "listReports") {
    object(input, ["version", "op", "status", "group", "query", "limit", "offset"]);
    return { version: REVIEW_VERSION, op: input.op,
      ...(input.status === undefined ? {} : { status: choice(input.status, REPORT_STATUSES) }),
      ...(input.group === undefined ? {} : { group: choice(input.group, ["active", "completed"] as const) }),
      ...(input.query === undefined ? {} : { query: text(input.query, 120).trim() }),
      limit: input.limit === undefined ? 20 : integer(input.limit, 1, 50),
      offset: input.offset === undefined ? 0 : integer(input.offset, 0, SEARCH_WINDOW - 1) };
  }
  if (input.op === "getReport") {
    object(input, ["version", "op", "id"]);
    return { version: REVIEW_VERSION, op: input.op, id: text(input.id, 14, REPORT_ID) };
  }
  if (input.op === "getOverview") {
    object(input, ["version", "op"]);
    return { version: REVIEW_VERSION, op: input.op };
  }
  if (input.op === "controlManager") {
    object(input, ["version", "op", "action"]);
    return { version: REVIEW_VERSION, op: input.op, action: choice(input.action, ["wake", "start", "stop"] as const) };
  }
  if (input.op === "getTask") {
    object(input, ["version", "op", "id", "task", "run"]);
    return { version: REVIEW_VERSION, op: input.op, id: text(input.id, 14, REPORT_ID), task: text(input.task, 22, WORKER_TASK_ID),
      run: input.run === undefined ? undefined : text(input.run, 120, WORKER_RUN_ID) };
  }
  if (input.op === "getDiff") {
    object(input, ["version", "op", "id", "decision", "commit", "reference", "file"]);
    return { version: REVIEW_VERSION, op: input.op, id: text(input.id, 14, REPORT_ID), decision: text(input.decision, 3, DECISION_ID),
      commit: text(input.commit, 64, COMMIT), reference: text(input.reference, 120), file: isReviewFile(input.file) ? input.file : invalid() };
  }
  if (input.op === "saveReview") {
    object(input, ["version", "op", "id", "tag", "decisions", "comment"]);
    const decisions = array(input.decisions, (entry): ReviewChange => {
      const change = object(entry, ["id", "decision", "comment"]);
      const id = text(change.id, 3, DECISION_ID);
      const decision = change.decision === undefined ? undefined : choice(change.decision, REVIEW_CHOICES);
      const comment = change.comment === undefined ? undefined : text(change.comment, 2_000);
      if (decision === undefined && comment === undefined) return invalid();
      return { id, decision, comment };
    }, 40);
    const comment = input.comment === undefined ? undefined : text(input.comment, 4_000);
    if (new Set(decisions.map(({ id }) => id)).size !== decisions.length) return invalid();
    return { version: REVIEW_VERSION, op: input.op, id: text(input.id, 14, REPORT_ID), tag: text(input.tag, 64, TAG), decisions,
      comment: comment?.trim() ? comment : undefined };
  }
  return invalid();
}

function summary(value: unknown): ReportSummary {
  const item = object(value);
  return { id: text(item.id, 14, REPORT_ID), title: text(item.title), status: choice(item.status, REPORT_STATUSES),
    updated: text(item.updated, 40), pendingDecisions: integer(item.pendingDecisions, 0) };
}

function detail(value: unknown): ReportDetail {
  const item = object(value);
  return { ...summary(item), body: text(item.body), revision: integer(item.revision, 1), tag: text(item.tag, 64, TAG),
    ...(item.reviewWritable === undefined ? {} : { reviewWritable: bool(item.reviewWritable) }),
    decisions: array(item.decisions, (value) => {
      const decision = object(value);
      return { id: text(decision.id, 3, DECISION_ID), title: text(decision.title), detail: text(decision.detail),
        proposal: text(decision.proposal), decision: text(decision.decision), comment: text(decision.comment) };
    }),
    tasks: array(item.tasks, (value) => {
      const task = object(value);
      return { id: text(task.id), title: text(task.title), status: text(task.status), note: text(task.note) };
    }),
    evidence: array(item.evidence, parseEvidence) };
}

function parseEvidence(value: unknown): Evidence {
  const evidence = object(value);
  const replay = evidence.hostReplay === undefined ? undefined : object(evidence.hostReplay);
  return { decisionId: text(evidence.decisionId), reference: text(evidence.reference), commit: nullableText(evidence.commit, COMMIT),
    reviewTask: nullableText(evidence.reviewTask), reviewRun: nullableText(evidence.reviewRun), reason: nullableText(evidence.reason),
    files: array(evidence.files, (file) => text(file)),
    ...(replay ? { hostReplay: { by: text(replay.by), at: text(replay.at, 40), check: text(replay.check, 500),
      logSha256: text(replay.logSha256, 64, /^[a-f0-9]{64}$/) } } : {}) };
}

function bool(value: unknown): boolean { return typeof value === "boolean" ? value : invalid(); }

function rate(value: unknown): number | null {
  return value === null || (typeof value === "number" && value >= 0 && value <= 1) ? value : invalid();
}

function overview(data: Record<string, unknown>): ManagerOverview {
  const runtime = data.runtime === undefined ? undefined : object(data.runtime);
  return { state: choice(data.state, MANAGER_STATES), canWake: bool(data.canWake), canStart: bool(data.canStart), canStop: bool(data.canStop),
    ...(data.consoleRevision === 1 ? { consoleRevision: 1 as const } : {}),
    ...(data.reviewHandoff === true ? { reviewHandoff: true as const } : {}),
    ...(runtime ? { runtime: { sha256: text(runtime.sha256, 64, /^[a-f0-9]{64}$/), sourceHead: text(runtime.sourceHead, 64, COMMIT),
      sourceState: choice(runtime.sourceState, ["clean", "modified"] as const) } } : {}),
    lastCycle: nullableText(data.lastCycle), nextWake: nullableText(data.nextWake), running: array(data.running, (item) => text(item, 22, WORKER_TASK_ID), 50),
    queued: integer(data.queued, 0), concurrency: integer(data.concurrency, 1), sampledRuns: integer(data.sampledRuns, 0),
    cacheHit: rate(data.cacheHit), cacheCoverage: rate(data.cacheCoverage),
    ...(data.managerCacheHit === undefined ? {} : { managerCacheHit: rate(data.managerCacheHit) }),
    ...(data.missingUsageRuns === undefined ? {} : { missingUsageRuns: integer(data.missingUsageRuns, 0) }),
    ...(data.missingCacheMetricRuns === undefined ? {} : { missingCacheMetricRuns: integer(data.missingCacheMetricRuns, 0) }) };
}

function worker(data: Record<string, unknown>): WorkerDetail {
  return { id: text(data.id, 22, WORKER_TASK_ID), title: text(data.title), status: text(data.status), agent: text(data.agent),
    instructions: text(data.instructions), review: text(data.review), truncated: bool(data.truncated), evidence: array(data.evidence, parseEvidence, 40),
    notes: array(data.notes, (entry) => { const note = object(entry); return { at: text(note.at, 40), note: text(note.note) }; }, 12),
    runs: array(data.runs, (entry) => {
      const run = object(entry);
      return { id: text(run.id, 120, WORKER_RUN_ID), at: text(run.at, 40), status: text(run.status), answer: text(run.answer), error: text(run.error),
        artifacts: array(run.artifacts, (entry) => { const item = object(entry); return { name: text(item.name), summary: text(item.summary) }; }, 12) };
    }, 13) };
}

export function parseReviewResponse<Op extends ReviewRequest["op"]>(value: unknown, op: Op): ReviewResponse<Op> {
  const envelope = object(value);
  if (envelope.version !== REVIEW_VERSION) return invalid();
  if (envelope.ok === false) {
    const error = object(envelope.error);
    return reviewFailure(choice(error.code, ERROR_CODES), text(error.message));
  }
  if (envelope.ok !== true || envelope.op !== op) return invalid();
  const data = object(envelope.data);
  const parsed = op === "listReports" ? {
    reports: array(data.reports, summary, 50),
    nextOffset: data.nextOffset === null ? null : integer(data.nextOffset, 1, SEARCH_WINDOW - 1),
    windowLimited: typeof data.windowLimited === "boolean" ? data.windowLimited : invalid(),
  } satisfies ReportList : op === "getReport" ? detail(data) : op === "getOverview" ? overview(data) : op === "getTask" ? worker(data) :
    op === "getDiff" ? { before: nullableText(data.before), after: nullableText(data.after) } satisfies ReviewDiff :
    op === "controlManager" ? { accepted: data.accepted === true ? true : invalid() } : {
    report: detail(data.report), result: choice(data.result, ["recorded"]), recordedAt: text(data.recordedAt, 40),
  } satisfies SavedReview;
  return { version: REVIEW_VERSION, ok: true, op, data: parsed as ResultData[Op] };
}

export function reviewFailure(code: ReviewErrorCode, message: string): Extract<ReviewResponse, { ok: false }> {
  return { version: REVIEW_VERSION, ok: false, error: { code, message } };
}

export function paginateReports<Report extends ReportSummary>(reports: readonly Report[], request: ListReports,
  searchable: (report: Report) => string, windowLimited = false): ReportList {
  const query = request.query?.toLowerCase();
  const matches = reports.filter((report) => (!request.status || report.status === request.status) && (!request.group || request.group === reportGroup(report.status)) &&
    (!query || report.title.toLowerCase().includes(query) || searchable(report).toLowerCase().includes(query)));
  const end = request.offset + request.limit;
  const page = matches.slice(request.offset, end).map(({ id, title, status, updated, pendingDecisions }) => ({ id, title, status, updated, pendingDecisions }));
  return { reports: page, nextOffset: end < matches.length ? end : null, windowLimited };
}

export function reportGroup(status: ReportStatus): ReportGroup {
  return status === "awaiting-review" || status === "for-info" ? "active" : "completed";
}