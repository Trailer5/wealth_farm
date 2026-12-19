import type { Usage } from "../core/types.ts";

// queued -> running -> finished | interrupted (awaiting review) -> accepted | partially-accepted | abandoned | queued (retry).
// cancelled ends a queued or running task. A changed task goes back to queued and its older results are superseded.
export const TASK_STATUSES = ["queued", "running", "finished", "interrupted", "accepted", "partially-accepted", "abandoned", "cancelled"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const REVIEWABLE_STATUSES: readonly TaskStatus[] = ["finished", "interrupted"];
export const ACTIVE_STATUSES: readonly TaskStatus[] = ["queued", "running"];
export const TASK_REVIEW_VERDICTS = ["accept", "accept_partial", "retry", "abandon"] as const;
export type TaskReviewVerdict = (typeof TASK_REVIEW_VERDICTS)[number];
export type TaskReviewInput = { readonly verdict: TaskReviewVerdict; readonly note: string; readonly guidance?: string };

export type TaskOrigin = {
  readonly continueSession?: boolean;
  // exploration: trying out one of the manager's own ideas, within the exploration share of the workers.
  readonly kind: "discovery" | "decision" | "followup" | "exploration";
  readonly reportId?: string;
  readonly decisionId?: string;
  readonly parentTaskId?: string;
  readonly incidentId?: string;
  readonly attachmentInvestigation?: boolean;
};

export type RunOutcome = "completed" | "failed" | "cancelled" | "superseded" | "interrupted" | "timed_out";

export type TaskArtifact = { readonly name: string; readonly summary: string; readonly truncated: boolean; readonly file?: string };
export type ToolFailure = { readonly name: string; readonly status: string; readonly error?: string };

export type TaskRun = {
  readonly runId: string;
  readonly revision: number;
  readonly attempt: number;
  readonly startedAt: string;
  pid?: number;
  finishedAt?: string;
  outcome?: RunOutcome;
  // The worker's own final status, for example completed, max_tool_calls or model_error.
  status?: string;
  inputCommit?: string;
  sessionResumed?: boolean;
  answer?: string;
  error?: string;
  turns?: number;
  toolCalls?: number;
  usage?: Usage;
  artifacts?: TaskArtifact[];
  toolFailures?: ToolFailure[];
};

export type TaskNote = { readonly at: string; readonly revision: number; readonly note: string };

export type Task = {
  readonly id: string;
  title: string;
  readonly agent: string;
  instructions: string;
  status: TaskStatus;
  // Increases whenever the instructions change; results of older revisions are never current.
  revision: number;
  attempt: number;
  readonly origin: TaskOrigin;
  continuedFromRunId?: string;
  // Ids of material the deployment hands to the worker, such as log ids; only for workers that accept attachments.
  attachments?: string[];
  // Starting point the worker builds on instead of the default, such as an earlier task's branch; only for workers that accept one.
  base?: string;
  readonly createdAt: string;
  updatedAt: string;
  // Lets a worker continue the same session across attempts (for example a kept workspace).
  sessionId: string;
  // Feedback for the next attempt, given when the manager asked for a retry.
  guidance?: string;
  cancelRequested?: { readonly at: string; readonly reason: string };
  review?: { readonly at: string; readonly verdict: TaskReviewVerdict; readonly note: string };
  notes: TaskNote[];
  runs: TaskRun[];
};

export const REPORT_STATUSES = ["awaiting-review", "for-info", "reviewed", "acknowledged", "closed", "discarded"] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];
export const DECISION_VALUES = ["pending", "approve", "reject", "revise"] as const;
export type DecisionValue = (typeof DECISION_VALUES)[number];

export type ReportMeta = {
  readonly id: string;
  readonly incidentId?: string;
  title: string;
  status: ReportStatus;
  revision: number;
  readonly created: string;
  updated: string;
  tasks: string[];
};

// detail: what the owner reads before the proposal (background, change, impact, risk).
export type ReportDecision = {
  readonly id: string;
  readonly title: string;
  readonly detail: string;
  readonly proposal: string;
  readonly decision: string;
  readonly comment: string;
};

export type DeliverableFile = { readonly path: string; readonly added: number; readonly deleted: number };
// Facts about a deliverable, such as a branch, gathered by the deployment rather than written by the model.
export type DeliverableFacts = {
  readonly name: string;
  readonly base?: string;
  readonly head?: string;
  readonly files: readonly DeliverableFile[];
  readonly review?: { readonly taskId: string; readonly runId: string };
};
// What the manager keeps for itself about a report item: the tasks behind it, its origin and exact deliverables.
export type ItemAudit = { readonly tasks?: readonly string[]; readonly source?: string; readonly deliverables?: readonly DeliverableFacts[] };
export type ReportAudit = {
  readonly report: string;
  readonly created: string;
  readonly replaces?: readonly string[];
  readonly items: readonly ({ readonly ref: string; readonly title: string } & ItemAudit)[];
};

export type ReportSummary = ReportMeta & { readonly pendingDecisions: number; readonly decisions: number };

// Owner-controlled values plus the few the manager may tune itself.
export type ManagerSettings = {
  readonly maxConcurrency?: number;
  readonly run: boolean;
  readonly wakeIntervalMin: number;
  readonly discovery: boolean;
  readonly concurrency: number;
  readonly pauseAbovePendingReports: number;
  readonly maxNotificationsPerDay: number;
  // Share of the workers that exploration tasks may use at once (0 disables exploration).
  readonly explorationShare: number;
};

export type TunableSettings = Pick<ManagerSettings, "wakeIntervalMin" | "discovery" | "concurrency">;

export const SETTING_LIMITS = Object.freeze({
  wakeIntervalMin: { min: 15, max: 24 * 60 },
  concurrency: { min: 1, max: 10 },
});

export type SettingsSource = {
  read(): Promise<ManagerSettings>;
  // Changes only the tunable values; returns the settings in effect afterwards.
  update(patch: Partial<TunableSettings>): Promise<ManagerSettings>;
};

export type ManagerDuty = { readonly id: string; readonly instructions: string };
export const DUTY_CHECK_OUTCOMES = ["checked", "blocked"] as const;
export type DutyCheckOutcome = (typeof DUTY_CHECK_OUTCOMES)[number];
export type DutyCheck = { readonly id: string } & (
  { readonly status: DutyCheckOutcome; readonly note: string } | { readonly status: "not-recorded" }
);

export type CycleRecord = {
  readonly id: string;
  readonly reasons: readonly string[];
  readonly startedAt: string;
  finishedAt?: string;
  status?: string;
  summary?: string;
  error?: string;
  usage?: Usage;
  skipped?: string;
  duties?: DutyCheck[];
};

export type NotificationRecord = { readonly at: string; readonly reportId: string; readonly reason: string };

// Posted to the owner before a risky action and withdrawn after it went well; one left behind means the manager may be down.
export type RiskNotice = {
  readonly id: string;
  readonly at: string;
  readonly action: string;
  // How the owner can bring the manager back if it does not recover by itself.
  readonly recovery: string;
  readonly hostPid: number;
  readonly cycleId?: string;
};

export type ManagerState = {
  sessionCycleId?: string;
  lastCycle?: CycleRecord;
  monitorHandled?: Record<string, string>;
  nextWakeAt?: string;
  lastReportAt?: string;
  notifications: NotificationRecord[];
  riskNotices?: RiskNotice[];
  lastRetrospectiveAt?: string;
};

export type ManagerEvent = { readonly at: string; readonly type: string } & Record<string, unknown>;
