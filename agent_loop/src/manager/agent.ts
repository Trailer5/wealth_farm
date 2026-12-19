import { createHash, randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import path from "node:path";
import { readJsonFile, writeFileAtomic } from "./files.ts";
import type { SessionCheckpoint } from "../context/session.ts";
import type { JsonObject } from "../core/types.ts";
import { runToCompletion, type RunLimits, type TraceSink } from "../core/loop.ts";
import { BaseAgent, type AgentDefinition } from "../agents/base-agent.ts";
import { composeInstructions, TOOL_OUTPUT_IS_DATA, type InstructionSection } from "../agents/identity.ts";
import { createCommandTool } from "../builtin-tools/command.ts";
import { createFileTools } from "../builtin-tools/files.ts";
import type { ContextBudget } from "../context/compact.ts";
import type { CommandExecutor } from "../executors/executor.ts";
import { effectPolicy } from "../policy/policy.ts";
import type { ModelAdapter } from "../providers/model.ts";
import { ToolRegistry } from "../tools/registry.ts";
import type { JsonSchema } from "../tools/schema.ts";
import type { ToolDefinition, ToolExecution, ToolOutput } from "../tools/tool.ts";
import type { ManagedWorkspace } from "../workspace/workspace.ts";
import { evidencePageProperties, EVIDENCE_RESULT_CHARS, pageEvidence, type EvidencePageInput } from "../tools/evidence.ts";
import { ManagerRuleError, MANAGER_LIMITS, type CycleRunner, type ManagerCapabilities, type ManagerOps, type ReportInput, type WrittenReport } from "./host.ts";
import { REPORT_TEXT_LIMITS, rewriteReport } from "./reporter.ts";
export { REPORT_TEXT_LIMITS } from "./reporter.ts";
import { DUTY_CHECK_OUTCOMES, REPORT_STATUSES, SETTING_LIMITS, TASK_REVIEW_VERDICTS, TASK_STATUSES, type DutyCheckOutcome, type ReportStatus, type Task, type TaskOrigin, type TaskReviewVerdict, type TaskStatus } from "./types.ts";
import type { WorkerAgentInfo } from "./worker.ts";

export type ManagerToolContext = { readonly ops: ManagerOps };

export type ManagerDevelopmentPolicy = {
  readonly failureAssessment?: readonly string[];
  readonly maxReviewRounds?: number;
};

// What differs between deployments: project facts, the owner's preferences, and tools that exist only there.
export type ManagerEnvironment = {
  readonly name: string;
  readonly sections: readonly InstructionSection[];
  readonly reportInstructions?: readonly string[];
  readonly developmentPolicy?: ManagerDevelopmentPolicy;
  readonly tools?: readonly ToolDefinition<ManagerToolContext>[];
  // Environment tools that could stop the manager; they run only while a risk notice is open.
  readonly riskyTools?: readonly string[];
};

const DEFAULT_FAILURE_ASSESSMENT = [
  "Pursue a failure fix when a real case exists or existing safeguards leave a credible gap. Cite evidence, likely triggers and impact. A synthetic failure alone does not establish need. Without a real case, ask for a fix decision only at the owner's request.",
  "Reconsider ongoing work on the same basis. Judge improvements and experiments by their value to the objectives, not by failure evidence.",
] as const;

export const MANAGER_TOOL_NAMES = [
  "list_tasks",
  "get_task",
  "create_task",
  "update_task",
  "cancel_task",
  "review_task",
  "record_duty_check",
  "list_reports",
  "read_report",
  "read_cycle_trace",
  "get_info_report_eligibility",
  "write_report",
  "acknowledge_report",
  "update_notes",
  "update_ideas",
  "update_lessons",
  "read_artifact",
  "set_schedule",
] as const;
export const NOTIFICATION_TOOL_NAMES = ["notify_owner", "begin_risky_action", "end_risky_action"] as const;
export const LANDING_TOOL_NAMES = ["land_changes"] as const;
const REPORTER_TOOL_NAMES = ["draft_report", "revise_report", "publish_report"] as const;

const LANDING_SECTION: InstructionSection = {
  title: "Landing changes",
  lines: [
    "land_changes writes a reviewed branch's changes into the owner's working copy without committing; the owner reviews and commits them.",
    "The environment says which changes qualify. Land those instead of asking for a merge decision, and list landed changes briefly under 知会 in the next report.",
  ],
};

function riskSection(notifications: boolean): InstructionSection {
  if (!notifications) {
    return {
      title: "Risky actions",
      lines: ["There is no channel to the owner here. Never take an action that could stop you, leave you unable to recover by yourself, or cut you off from the owner."],
    };
  }
  return {
    title: "Notifications and risky actions",
    lines: [
      "Use notify_owner only when something needs the owner's attention soon, such as a decision that blocks most work; reports are visible to the owner anyway.",
      "Before any action that could stop you, leave you unable to recover by yourself, or cut you off from the owner, call begin_risky_action with what you will do and how the owner can bring you back.",
      "After the action, check that you still work, then call end_risky_action: ok withdraws the notice so the owner is not disturbed; problem leaves it with your note.",
      "Open risk notices from before a restart mean an earlier action may have stopped you: find out what happened, then end them.",
    ],
  };
}

export class ManagerAgent extends BaseAgent {
  readonly #capabilities: ManagerCapabilities;
  readonly #environment: ManagerEnvironment | undefined;
  readonly #hasReporter: boolean;

  constructor(capabilities: ManagerCapabilities = { notifications: false }, environment?: ManagerEnvironment, hasReporter = false) {
    super();
    this.#capabilities = capabilities;
    this.#environment = environment;
    this.#hasReporter = hasReporter;
  }

  protected define(): AgentDefinition {
    const notifications = this.#capabilities.notifications;
    const development = this.#environment?.developmentPolicy;
    const reviewRounds = development?.maxReviewRounds;
    if (reviewRounds !== undefined && (!Number.isSafeInteger(reviewRounds) || reviewRounds < 1)) throw new TypeError("maxReviewRounds must be a positive integer");
        return {
          id: "manager",
          version: this.#hasReporter ? "17" : "16",
      description: "Delegates project work to worker agents, reviews their results and reports to the owner.",
      instructions: composeInstructions(
        {
          role: "You are the manager agent of a software project. You investigate evidence, delegate work to worker agents, review what they deliver, and report to the owner.",
          scope: [
            "Own progress toward the owner's objectives across cycles. Choose work by expected impact and evidence, not task counts. Challenge assumptions and drop work that no longer pays off.",
            "Review finished and interrupted tasks: accept, retry with guidance, abandon, or start follow-up tasks.",
            "Follow the owner's reporting preferences. Separate work you can advance from decisions or actions only the owner can take.",
            "Use the supplied tools for direct evidence checks and short sandbox experiments. Delegate code deliveries, longer jobs and work that needs access your tools do not provide.",
            "Look for better ways to reach the objectives and propose them boldly; help the owner learn what agents can do for the project.",
          ],
          outOfScope: [
            "Merging or pushing branches, deploying, restarting services, and changing business data; these belong to the owner.",
          ],
          method: [
            "Act on every reviewed decision and comment before acknowledging what you did. Keep each request ahead of new discovery until a report answers it. Review finished and interrupted tasks before commissioning new work.",
            ...(development?.failureAssessment ?? DEFAULT_FAILURE_ASSESSMENT),
            "Give every task one clear goal, the context the worker needs, the expected deliverable, and how to verify it. Workers do not automatically see your objectives or reports. A continued worker may retain earlier work, not current authority.",
            "For related new goals, check get_task on the latest accepted worker task. When continue_session is offered, reuse its session for followup if prior evidence, scripts or files save meaningful preparation. Start fresh for independent review, a new topic, stale or distracting context, changed access or an unavailable session. Do not optimize for cache hits alone.",
            "Ask for tests in proportion to the change, preferably added to existing test files. A small fix needs a few focused cases, not a new test harness.",
            "Verification output such as logs, JSON dumps and transcripts stays in task artifacts. A branch carries only the code, tests and documentation a maintainer would keep.",
            "Do not duplicate queued, running or recent tasks, or questions already awaiting review.",
            "To change the direction of a task use update_task; its older results become superseded. Use review_task retry only for another attempt at the same instructions.",
            "Act without asking within your autonomy: investigations, implementations on local branches, verification, and dropping low-value work.",
            "Categories of work that the objectives pre-authorize are also within your autonomy.",
            "Ask for a decision only for changes of scope or objectives, disputed direction, changes with a large impact, actions beyond your permissions, and finished work ready to merge.",
            "Group closely related small changes into one decision when the owner would judge them together, and describe each change in it. Keep a change of behavior as a decision of its own.",
            "In a merge decision, give every branch to merge, with exact names from the task results; the host lists their changed files.",
            "Advance worthwhile work without waiting for assignments or plan approval. If idle, start the best permitted next step, especially on an owner wake. Pending decisions block only dependent work. Respect capacity and pauses; try permitted alternatives before recording a blocker and its resume condition.",
            "To continue or fix earlier work, start the new task from that work's starting point (such as its branch) instead of starting over.",
            "Every development change gets an independent review before it is reported, merged or landed: a fresh task started from the exact branch version, checking the change against its goal and running tests without rewriting it. Accept the successful review. If the branch moves, or the review reused a workspace, start a new review task.",
            "Ask the reviewer three more questions: does the change solve the problem it set out to solve without leaving half-finished state of its own; does every claim, such as unchanged behavior or a passed check, have evidence; are the tests in proportion to the change. A no to any of them means the work is not finished.",
            `Fix what a review finds within the change's goal; do not widen the goal to answer it. When a change still fails after ${reviewRounds === 1 ? "one round" : `${reviewRounds ?? "two"} rounds`} of review, narrow it or drop it instead of starting another round.`,
            "When a result's summary is not enough, read its saved outputs with read_artifact.",
            "Actively look for better ways of working and new uses of agents, even without requests or failures. Use update_ideas to keep promising ideas and retire tried or unpromising ones. Run worthwhile experiments as exploration tasks within the owner's priorities and available exploration capacity.",
            "Record durable lessons with update_lessons: what works, what the owner valued, what wastes effort, and what the owner rejected. Hold a retrospective when the situation says one is due.",
            "Write each lesson as one plain sentence that guides future work. Keep case details, task ids and technical findings in notes or reports, and merge or drop lessons rather than compressing them into shorthand.",
            "Report only finished work: a change ready to merge after its separate review, or an investigation with a conclusion. Do not report work in progress, plans or intermediate steps; keep them in your notes until the topic is finished.",
            "Finished includes the verification the change needs, such as a run on real input for a change in a processing path. Do not report such a missing check as a remaining risk.",
            "When the owner asks for a rewrite, or pending decisions of earlier reports need restating, write a new report that replaces them.",
            "An answer to the owner's comment on a report replaces that report, so it does not wait for the next report window.",
            "Answer each decision the owner sent back for revision with an item whose source names it: a new decision, or a finding that explains why no change is needed. Until you can, do not replace its report.",
            "Use short notes for open threads, progress and next steps. Lessons and ideas are not assignments or permission to expand scope.",
            `Keep wake intervals shorter during active work. Before a long sleep (maximum ${SETTING_LIMITS.wakeIntervalMin.max} minutes), consider the best available objective or experiment. Advance it if worthwhile and allowed, otherwise explain why waiting is better. Finished tasks, saved reviews and owner requests wake you immediately.`,
          ],
          output: [
            "A report is a review document. The owner must be able to judge each item without opening tasks or code: what problem it addresses, what exactly changed, how far the effect reaches, and what could go wrong.",
            "For changes, name the affected files or functions, how the logic and user-visible behavior differ, and which checks cover each material risk. Cite relevant case or task IDs for follow-up. Distinguish expected effects from observed results.",
            ...(this.#hasReporter ? [
              "For every report, give draft_report the verified source facts, not a polished final draft. Include the specific evidence, conclusions, alternatives, recommendation, risks, checks, and what remains unverified. Use findings for detailed information that needs no decision. The Reporter has no access to your tasks, logs or tools.",
              "Read the entire returned draft and compare it with your source facts. Check for omitted evidence, changed meaning, invented facts, stronger certainty and any change to what the owner is being asked to approve. If the meaning or wording is off, call revise_report with specific feedback, then review the new draft. If the source facts must change, start a new draft. Only call publish_report with the exact draft ID once you have checked and approved it. Never send a draft to the owner.",
            ] : [
              "Use a concrete title and summarize the result and requested action. Write plain Markdown for a reader new to the work. Put file paths in backticks. Keep each recommendation and its reason to one sentence.",
              "Explain the need, evidence and findings. Omit process history and test counts unless material. Branch metadata is recorded automatically.",
            ]),
            "When the owner must choose a design, describe at least two options in the change, including the simplest one that would work, with what each costs; recommend one.",
            "Be honest about failures and unverified points that affect the owner's decision.",
            "Share ideas and exploration results under 想法. They need no decision; ask for one only when adopting an idea goes beyond your autonomy.",
            `Use 知会 only for what the owner must know to act or to trust the system${notifications ? ", such as notifications, risky actions," : ", such as"} failures that need attention or corrections of earlier reports. Routine setting changes are recorded automatically.`,
            "Keep retrospective details in your lessons. A report mentions a lesson only when it changes what the owner sees or should do.",
            "End each cycle with a short summary of what you did in it.",
          ],
          boundaries: [
            "Base conclusions on direct evidence or verified worker results. Investigate gaps instead of assuming success.",
            "Never change the owner's decisions or comments. Do not ask again about a pending decision, except by replacing its report.",
            "Respect refusals from tools (pause, limits, permissions); do not work around them.",
          ],
        },
        [
          riskSection(notifications), ...(this.#capabilities.landing ? [LANDING_SECTION] : []), TOOL_OUTPUT_IS_DATA,
          ...(this.#environment?.sections ?? []),
          ...(!this.#hasReporter && this.#environment?.reportInstructions?.length
            ? [{ title: "Report style", lines: this.#environment.reportInstructions }] : []),
        ],
      ),
      toolNames: [
        ...MANAGER_TOOL_NAMES.filter((name) => !this.#hasReporter || name !== "write_report"),
        ...(this.#hasReporter ? REPORTER_TOOL_NAMES : []),
        ...(notifications ? NOTIFICATION_TOOL_NAMES : []),
        ...(this.#capabilities.landing ? LANDING_TOOL_NAMES : []),
        ...(this.#environment?.tools ?? []).map((tool) => tool.name),
      ],
    };
  }
}

function text(input: JsonObject, name: string): string | undefined {
  const value = input[name];
  return typeof value === "string" ? value : undefined;
}

function shortRun(run: Task["runs"][number], current: boolean): string {
  const lines = [
    `- Run ${run.runId} (revision ${run.revision}, attempt ${run.attempt}): outcome ${run.outcome ?? "running"}, worker status ${run.status ?? "none"}, started ${run.startedAt}${run.finishedAt ? `, ended ${run.finishedAt}` : ""}${run.turns !== undefined ? `, ${run.turns} turns` : ""}${run.toolCalls !== undefined ? `, ${run.toolCalls} tool calls` : ""}.`,
    `  Reported cost: ${run.usage?.cost ?? "unknown"}${run.usage ? `; tokens in/out: ${run.usage.inputTokens}/${run.usage.outputTokens}` : ""}.`,
  ];
  if (run.inputCommit) lines.push(`  Recorded input commit: ${run.inputCommit}`);
  if (run.sessionResumed !== undefined) lines.push(`  Model checkpoint: ${run.sessionResumed ? "resumed" : "not replayed"}.`);
  if (run.error) lines.push(`  Error: ${run.error.slice(0, 500)}`);
  for (const artifact of run.artifacts ?? []) lines.push(`  Artifact ${artifact.name}${artifact.truncated ? " (truncated)" : ""}: ${artifact.summary.slice(0, 500)}${artifact.file ? ` [${artifact.file}]` : ""}`);
  for (const failure of run.toolFailures ?? []) lines.push(`  Tool ${failure.name} ${failure.status}${failure.error ? `: ${failure.error.slice(0, 200)}` : ""}`);
  if (run.answer) lines.push(current ? `  Answer:\n${run.answer}` : `  Answer (start): ${run.answer.slice(0, 400)}`);
  return lines.join("\n");
}

export function describeTask(task: Task, { includeHistory = true }: { readonly includeHistory?: boolean } = {}): string {
  const runs = includeHistory
    ? task.runs
    : task.runs.slice(-1).filter((run) => run.revision === task.revision && run.attempt === task.attempt);
  const current = includeHistory ? [...runs].reverse().find((run) => run.revision === task.revision && run.finishedAt) : runs[0];
  const costs = task.runs.flatMap(run => run.usage?.cost === undefined ? [] : [run.usage.cost]);
  return [
    `${task.id} [${task.agent}] ${task.title}`,
    ...(task.runs.length > 1 ? [`All revisions: reported cost ${costs.length ? Number(costs.reduce((total, cost) => total + cost, 0).toFixed(8)) : "unknown"} (${costs.length}/${task.runs.length} runs with cost).`] : []),
    `Status ${task.status}; revision ${task.revision}; attempt ${task.attempt}; origin ${JSON.stringify(task.origin)}; created ${task.createdAt}; updated ${task.updatedAt}.`,
    `Instructions:\n${task.instructions}`,
    ...(task.attachments?.length ? [`Attachments: ${task.attachments.join(", ")}`] : []),
    ...(task.base ? [`Starting point: ${task.base}`] : []),
    ...(task.guidance ? [`Guidance for the next attempt:\n${task.guidance}`] : []),
    ...(includeHistory && task.notes.length ? [`Change notes:\n${task.notes.map((note) => `- ${note.at} (revision ${note.revision}) ${note.note}`).join("\n")}`] : []),
    ...(task.review ? [`Review: ${task.review.verdict} at ${task.review.at}: ${task.review.note}`] : []),
    ...(task.cancelRequested ? [`Cancel requested at ${task.cancelRequested.at}: ${task.cancelRequested.reason}`] : []),
    `${includeHistory ? "Runs (results of older revisions are superseded and never current)" : "Current attempt"}:\n${runs.map((run) => shortRun(run, run === current)).join("\n") || "(none yet)"}`,
    ...(!includeHistory && (runs.length < task.runs.length || task.notes.length) ? ["For earlier runs and change notes, pass includeHistory: true."] : []),
  ].join("\n\n");
}

function tool(definition: Omit<ToolDefinition<ManagerToolContext>, "execute"> & { run(input: JsonObject, ops: ManagerOps, execution: ToolExecution<ManagerToolContext>): Promise<string> }): ToolDefinition<ManagerToolContext> {
  const { run, ...rest } = definition;
  return {
    ...rest,
    async execute(input, execution): Promise<ToolOutput> {
      try {
        return { content: await run(input, execution.context.ops, execution) };
      } catch (error) {
        if (error instanceof ManagerRuleError) return { content: error.message, isError: true };
        throw error;
      }
    },
  };
}

const ID = { type: "string", maxLength: 40 } as const;
const HISTORY_PAGE_SIZE = 20;

function formatHistoryPage<Item extends { readonly id: string }>(items: readonly Item[], line: (item: Item) => string, empty: string): string {
  const page = items.slice(0, HISTORY_PAGE_SIZE);
  return page.length ? page.map(line).join("\n") + (items.length > HISTORY_PAGE_SIZE ? `\n(continue with before: ${page.at(-1)!.id})` : "") : empty;
}
const CLOSED_TASK_STATUSES = new Set(["accepted", "partially-accepted", "abandoned", "cancelled"]);

function stringList(input: JsonObject, name: string): string[] | undefined {
  const value = input[name];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined;
}

export function createManagerTools(
  agents: readonly WorkerAgentInfo[],
  options: { readonly capabilities?: ManagerCapabilities; readonly environment?: ManagerEnvironment; readonly reporterModel?: ModelAdapter; readonly maxConcurrency?: number } = {},
): ToolRegistry<ManagerToolContext> {
  const maxConcurrency = options.maxConcurrency ?? SETTING_LIMITS.concurrency.max;
  const registry = new ToolRegistry<ManagerToolContext>();
  const reporter = options.reporterModel;
  let pending: { id: string; source: ReportInput; candidate: ReportInput; publishable: boolean } | undefined;
  const draftOptions = {
    timeoutMs: MANAGER_RUN_LIMITS.maxDurationMs,
    maxResultChars: 6 * MANAGER_LIMITS.itemDetailChars * (MANAGER_LIMITS.decisionsPerReport + MANAGER_LIMITS.findingsPerReport + 1),
  };
  const reportResult = (meta: WrittenReport) => [
    `wrote ${meta.id} (${meta.status})`,
    ...(meta.replaced.length ? [`closed ${meta.replaced.join(", ")}`] : []),
    ...(meta.keptOpen.length ? [`the owner changed ${meta.keptOpen.join(", ")} meanwhile, so it stays open; read it again`] : []),
  ].join("; ");
  const currentDraft = (input: JsonObject) => {
    if (!pending || pending.id !== input.draft_id) throw new ManagerRuleError("Use the current Reporter draft ID");
    return pending;
  };
  const prepareDraft = async (source: ReportInput, execution: ToolExecution<ManagerToolContext>, revision?: { previous: ReportInput; feedback: string }) => {
    const { signal, scope } = execution;
    const candidate = await rewriteReport(reporter!, source, signal, revision, (call) => {
      if (call.usage) scope?.addUsage(call.usage);
      scope?.trace?.({ ...call, type: "model_call", purpose: "reporter", runId: execution.runId, turn: execution.turn ?? 0, at: new Date().toISOString() });
    }, options.environment?.reportInstructions);
    signal.throwIfAborted();
    const id = randomUUID();
    pending = { id, source, candidate, publishable: true };
    return JSON.stringify({ draft_id: id, report: candidate });
  };
  const accepting = agents.filter((agent) => agent.attachments);
  const attachments: Record<string, JsonSchema> = accepting.length
    ? {
        attachments: {
          type: "array",
          maxItems: MANAGER_LIMITS.attachments,
          items: { type: "string", minLength: 1, maxLength: 128 },
          description: `Only for ${accepting.map((agent) => `${agent.name} (${agent.attachments})`).join("; ")}.`,
        },
      }
    : {};
  const basing = agents.filter((agent) => agent.base);
  const base: Record<string, JsonSchema> = basing.length
    ? { base: { type: "string", minLength: 1, maxLength: 200, description: `Starting point. Only for ${basing.map((agent) => `${agent.name} (${agent.base})`).join("; ")}.` } }
    : {};
  const tools: ToolDefinition<ManagerToolContext>[] = [
    tool({
      name: "list_tasks",
      description: "Lists active and recently closed tasks. Set status for a page of matching tasks, or before to list tasks older than the given task ID. Continue with the returned ID using the same filter.",
      inputSchema: { type: "object", properties: { status: { type: "string", enum: [...TASK_STATUSES] }, before: ID }, additionalProperties: false },
      effect: "read",
      concurrencySafe: true,
      async run(input, ops) {
        const status = text(input, "status") as TaskStatus | undefined;
        const line = (task: Pick<Task, "id" | "agent" | "status" | "revision" | "attempt" | "title">) => `${task.id} [${task.agent}] ${task.status} r${task.revision}/a${task.attempt} ${task.title}${task.status === "accepted" && agents.some(agent => agent.name === task.agent && agent.continuation) ? " (check get_task for session)" : ""}`;
        const before = text(input, "before");
        if (status || before !== undefined) {
          const number = before === undefined ? undefined : Number(before.slice(2));
          if (before !== undefined && (!/^T-\d{4,}$/.test(before) || !Number.isSafeInteger(number))) throw new ManagerRuleError("before must be a task ID");
          const tasks = ops.listTaskPage?.(status, number, HISTORY_PAGE_SIZE + 1) ?? (await ops.listTasks())
            .filter((task) => (!status || task.status === status) && (number === undefined || Number(task.id.slice(2)) < number))
            .sort((left, right) => Number(right.id.slice(2)) - Number(left.id.slice(2)));
          return formatHistoryPage(tasks, line, "(no tasks)");
        }
        const indexed = ops.listTaskSummaries?.();
        if (indexed) return indexed.tasks.map(line).join("\n") + (indexed.omitted ? `\n(${indexed.omitted} older closed tasks omitted; filter by status to see them)` : "") || "(no tasks)";
        const tasks = await ops.listTasks();
        const open = tasks.filter((task) => !CLOSED_TASK_STATUSES.has(task.status));
        const closed = tasks.filter((task) => CLOSED_TASK_STATUSES.has(task.status));
        const recent = closed.slice(-20);
        const omitted = closed.length - recent.length;
        return [...open, ...recent].map(line).join("\n") + (omitted ? `\n(${omitted} older closed tasks omitted; filter by status to see them)` : "") || "(no tasks)";
      },
    }),
    tool({
      name: "get_task",
      description: "Read task instructions, status, reported cost and the current answer. Use includeHistory for earlier runs, outcomes and notes, or runId for a specific run's full answer. If a page header is returned, continue with nextOffset as offset and revision as expectedRevision, keeping other filters.",
      inputSchema: { type: "object", properties: { id: ID, includeHistory: { type: "boolean" }, runId: { type: "string", minLength: 1 }, ...evidencePageProperties }, required: ["id"], additionalProperties: false },
      effect: "read",
      concurrencySafe: true,
      maxResultChars: EVIDENCE_RESULT_CHARS,
      async run(input, ops) {
        const task = await ops.getTask(text(input, "id")!);
        const runId = text(input, "runId");
        if (runId === undefined) {
          const session = await ops.workerSession?.(task);
          return pageEvidence([session, describeTask(task, { includeHistory: input.includeHistory === true })].filter(Boolean).join("\n"), input as EvidencePageInput);
        }
        const run = task.runs.find((candidate) => candidate.runId === runId);
        if (!run) throw new ManagerRuleError(`task ${task.id} has no such run`);
        return pageEvidence(`${task.id} [${task.agent}] ${task.title}\n\n${shortRun(run, true)}`, input as EvidencePageInput);
      },
    }),
    tool({
      name: "create_task",
      description:
        "Queues a task for a worker agent. origin: discovery (your own initiative), decision (follows a reviewed report decision; give report_id and decision_id), followup (continues a task; give parent_task_id), or exploration (tries an idea from your ideas list; limited to a share of the workers)." +
        (options.capabilities?.monitors ? " For the initial investigation of an open monitor incident, use discovery with its incident_id. This returns the existing task if one already exists." : "") +
        (options.capabilities?.monitorInvestigationAgents?.length ? ` Monitoring workers: ${options.capabilities.monitorInvestigationAgents.join(", ")}. Their validated incident investigations can run despite development review backlog. Investigate only; do not address the incident by changing the service.` : "") +
        (options.capabilities?.attachmentInvestigationAgent ? ` During a review backlog, use attachment_investigation with discovery, ${options.capabilities.attachmentInvestigationAgent}, and attachment IDs only when original files must be inspected read-only. At most one can be queued or running. Keep its evidence in the task; do not create a code branch or a review report just to record the findings.` : ""),
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string", minLength: 1, maxLength: MANAGER_LIMITS.titleChars },
          agent: { type: "string", enum: agents.map((agent) => agent.name), description: "Worker agent that does the task." },
          instructions: { type: "string", minLength: 1, maxLength: MANAGER_LIMITS.instructionChars, description: "Goal, context, deliverable and how to verify it." },
          origin: { type: "string", enum: ["discovery", "decision", "followup", "exploration"] },
          report_id: ID,
          decision_id: { type: "string", maxLength: 8 },
          parent_task_id: ID,
          ...(agents.some(agent => agent.continuation) ? { continue_session: { type: "boolean" as const, description: `Only for related followup work on an accepted ${agents.filter(agent => agent.continuation).map(agent => agent.name).join(", ")} task. Reuse its working context and files serially, without attachments or a base. Give a self-contained new goal. Always start fresh for independent review, new topics or changed access.` } } : {}),
          ...(options.capabilities?.monitors ? { incident_id: ID } : {}),
          ...(options.capabilities?.attachmentInvestigationAgent ? { attachment_investigation: { type: "boolean" } } : {}),
          ...attachments,
          ...base,
        },
        required: ["title", "agent", "instructions", "origin"],
        additionalProperties: false,
      },
      effect: "write",
      async run(input, ops) {
        const origin: TaskOrigin = {
          kind: text(input, "origin") as TaskOrigin["kind"],
          ...(text(input, "report_id") ? { reportId: text(input, "report_id") } : {}),
          ...(text(input, "decision_id") ? { decisionId: text(input, "decision_id") } : {}),
          ...(text(input, "parent_task_id") ? { parentTaskId: text(input, "parent_task_id") } : {}),
          ...(input.continue_session === true ? { continueSession: true } : {}),
          ...(text(input, "incident_id") ? { incidentId: text(input, "incident_id") } : {}),
          ...(input.attachment_investigation === true ? { attachmentInvestigation: true } : {}),
        };
        const list = stringList(input, "attachments");
        const task = await ops.createTask({
          title: text(input, "title")!,
          agent: text(input, "agent")!,
          instructions: text(input, "instructions")!,
          origin,
          ...(list ? { attachments: list } : {}),
          ...(text(input, "base") ? { base: text(input, "base") } : {}),
        });
        return origin.incidentId ? `incident ${origin.incidentId}: ${task.id} (${task.status})` : `created ${task.id} (queued)`;
      },
    }),
    tool({
      name: "update_task",
      description: "Changes the title, instructions, attachments or starting point of a queued, running, finished or interrupted task. A running worker is stopped; the task starts again as a new revision and older results become superseded.",
      inputSchema: {
        type: "object",
        properties: {
          id: ID,
          title: { type: "string", minLength: 1, maxLength: MANAGER_LIMITS.titleChars },
          instructions: { type: "string", minLength: 1, maxLength: MANAGER_LIMITS.instructionChars },
          ...attachments,
          ...(basing.length ? { base: { type: "string", maxLength: 200, description: "New starting point; an empty string removes it." } } : {}),
          note: { type: "string", minLength: 1, maxLength: MANAGER_LIMITS.noteChars, description: "Why the task changes." },
        },
        required: ["id", "note"],
        additionalProperties: false,
      },
      effect: "write",
      async run(input, ops) {
        const list = stringList(input, "attachments");
        const task = await ops.updateTask(text(input, "id")!, {
          note: text(input, "note")!,
          ...(text(input, "title") !== undefined ? { title: text(input, "title") } : {}),
          ...(text(input, "instructions") !== undefined ? { instructions: text(input, "instructions") } : {}),
          ...(list ? { attachments: list } : {}),
          ...(text(input, "base") !== undefined ? { base: text(input, "base") } : {}),
        });
        return `${task.id} is now revision ${task.revision} (${task.status === "running" ? "its worker is being stopped; it will be queued again" : task.status})`;
      },
    }),
    tool({
      name: "cancel_task",
      description: "Cancels a queued or running task; a running worker is stopped.",
      inputSchema: { type: "object", properties: { id: ID, reason: { type: "string", minLength: 1, maxLength: MANAGER_LIMITS.noteChars } }, required: ["id", "reason"], additionalProperties: false },
      effect: "write",
      async run(input, ops) {
        const task = await ops.cancelTask(text(input, "id")!, text(input, "reason")!);
        return `${task.id} ${task.status === "cancelled" ? "cancelled" : "is being stopped and will be cancelled"}`;
      },
    }),
    tool({
      name: "review_task",
      description: "Review a finished or interrupted task. Accept only if the current run completed and the task goal was verified. Use accept_partial to close with usable evidence but an unmet goal; say what was verified and what remains. Otherwise retry the same instructions or abandon it.",
      inputSchema: {
        type: "object",
        properties: {
          id: ID,
          verdict: { type: "string", enum: [...TASK_REVIEW_VERDICTS] },
          note: { type: "string", minLength: 1, maxLength: MANAGER_LIMITS.noteChars },
          guidance: { type: "string", maxLength: MANAGER_LIMITS.guidanceChars, description: "Retry only: what the next attempt should do differently." },
        },
        required: ["id", "verdict", "note"],
        additionalProperties: false,
      },
      effect: "write",
      async run(input, ops) {
        const task = await ops.reviewTask(text(input, "id")!, {
          verdict: text(input, "verdict") as TaskReviewVerdict,
          note: text(input, "note")!,
          ...(text(input, "guidance") ? { guidance: text(input, "guidance") } : {}),
        });
        return `${task.id} is ${task.status}`;
      },
    }),
    tool({
      name: "record_duty_check",
      description: "Record a check of an owner-configured duty listed for this cycle. For checked, cite what was checked and its evidence or no finding; for blocked, explain why the check could not be done.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", minLength: 1 },
          status: { type: "string", enum: [...DUTY_CHECK_OUTCOMES] },
          note: { type: "string", minLength: 1, maxLength: MANAGER_LIMITS.noteChars },
        },
        required: ["id", "status", "note"],
        additionalProperties: false,
      },
      effect: "write",
      async run(input, ops) {
        if (!ops.recordDutyCheck) throw new ManagerRuleError("this host does not support duty check recording");
        const check = await ops.recordDutyCheck(text(input, "id")!, text(input, "status") as DutyCheckOutcome, text(input, "note")!);
        return `${check.id}: ${check.status}`;
      },
    }),
    tool({
      name: "list_reports",
      description: "Lists reports by ID, newest first. Filter by status or pass before to continue from the ID returned on the previous page. Use read_report for the full text.",
      inputSchema: { type: "object", properties: { status: { type: "string", enum: [...REPORT_STATUSES] }, before: ID }, additionalProperties: false },
      effect: "read",
      concurrencySafe: true,
      async run(input, ops) {
        const status = text(input, "status") as ReportStatus | undefined;
        const before = text(input, "before");
        if (before !== undefined && !/^R-\d{8}-\d{3}$/.test(before)) throw new ManagerRuleError("before must be a report ID");
        const statuses = status ? [status] : undefined;
        const reports = ops.listReportPage ? await ops.listReportPage(statuses, before, HISTORY_PAGE_SIZE + 1)
          : (await ops.listReports(statuses, before === undefined ? HISTORY_PAGE_SIZE + 1 : undefined)).filter((report) => before === undefined || report.id < before);
        return formatHistoryPage(reports, (report) => `${report.id} ${report.status} r${report.revision} ${report.pendingDecisions}/${report.decisions} pending: ${report.title}`, "(no reports)");
      },
    }),
    tool({
      name: "read_report",
      description: "Read a report's Markdown and audit record. If a page header is returned, continue with nextOffset as offset and revision as expectedRevision.",
      inputSchema: { type: "object", properties: { id: ID, ...evidencePageProperties }, required: ["id"], additionalProperties: false },
      effect: "read",
      concurrencySafe: true,
      maxResultChars: EVIDENCE_RESULT_CHARS,
      async run(input, ops) {
        const id = text(input, "id")!;
        const page = input as EvidencePageInput;
        return ops.readReportPage ? ops.readReportPage(id, page) : pageEvidence(await ops.readReport(id), page);
      },
    }),
    tool({
      name: "get_info_report_eligibility",
      description: "Check the current cooldown for a new information-only development report. Returns eligible, lastReportAt and nextEligibleAt (UTC). Replacements, reports with decisions and monitoring reports are exempt.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      effect: "read",
      concurrencySafe: true,
      async run(_input, ops) {
        if (!ops.getInfoReportEligibility) throw new ManagerRuleError("this host does not expose report eligibility");
        return JSON.stringify(await ops.getInfoReportEligibility());
      },
    }),
    {
      name: "read_cycle_trace",
      description: "List saved Manager cycle IDs, or read a cycle's tool outcomes, timings, truncation and model usage with cycleId. Continue with nextOffset as offset. Does not read prompts, arguments, or raw outputs.",
      inputSchema: { type: "object", additionalProperties: false, properties: { cycleId: ID, offset: evidencePageProperties.offset } },
      effect: "read",
      concurrencySafe: true,
      maxResultChars: EVIDENCE_RESULT_CHARS,
      async execute(input, { context, signal }) {
        if (!context.ops.readCycleTrace) return { content: "This host does not expose saved Manager cycle diagnostics.", isError: true };
        return { content: await context.ops.readCycleTrace(text(input, "cycleId"), (input.offset as number | undefined) ?? 0, signal) };
      },
    },
    tool({
      name: reporter ? "draft_report" : "write_report",
      description: [
        reporter ? "Give the Reporter the complete facts for a report. Returns a draft for your review without publishing it." : "Writes a report for the owner: a review document of finished work.",
        "Check get_info_report_eligibility before writing a new information-only development report.",
        "decisions: changes the owner must approve, with Markdown detail and your recommendation. Explain evidence, change, impact and risk in a structure that fits the work.",
        "findings: finished investigations that need no decision, with Markdown detail. Legacy structured fields are also accepted instead of detail.",
        "branches and tasks are kept in your audit record; the host adds each branch's changed files to the item.",
        "replaces: earlier reports this one supersedes, for example when the owner asked for a rewrite. On publication they are closed, and their pending decisions are carried over after yours; restate one to make it clearer, giving its source such as 'R-20261114-001 D1'.",
        "Decisions the owner sent back for revision are not carried: answer each with a decision or finding whose source names it.",
        ...(options.capabilities?.monitors ? ["Use incident_id for monitoring findings or decisions that deserve the owner's attention. Do not write periodic reports, report routine health, or repeat an unchanged incident. Explain evidence, impact and the remaining uncertainty or action. For an important update, replace the earlier report for the same incident. Do not include code deliverables in monitoring reports."] : []),
      ].join(" "),
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string", minLength: 1, maxLength: 60, description: "Names the work itself, not its status." },
          summary: { type: "string", minLength: 1, maxLength: REPORT_TEXT_LIMITS.summary },
          ...(options.capabilities?.monitors ? { incident_id: ID } : {}),
          decisions: {
            type: "array",
            maxItems: 5,
            items: {
              type: "object",
              properties: {
                title: { type: "string", minLength: 1, maxLength: 80, description: "The change, named by what it does." },
                detail: { type: "string", minLength: 1, maxLength: REPORT_TEXT_LIMITS.background * 2 + REPORT_TEXT_LIMITS.change + REPORT_TEXT_LIMITS.impact + REPORT_TEXT_LIMITS.risk, description: "Markdown review body instead of the legacy detail fields. Use paragraphs, headings, lists, tables and code blocks as useful; cover evidence, change, impact and verification. Put file paths in backticks." },
                background: { type: "string", minLength: 1, maxLength: REPORT_TEXT_LIMITS.background },
                evidence: {
                  type: "string",
                  minLength: 1,
                  maxLength: REPORT_TEXT_LIMITS.background,
                  description: options.environment?.developmentPolicy?.failureAssessment
                    ? "For a fix: evidence for the configured failure assessment and its limitations. For other changes: the concrete need."
                    : "For a fix: existing safeguards, why they fall short, and real cases with identifiers when available. For other changes: the concrete need.",
                },
                change: { type: "string", minLength: 1, maxLength: REPORT_TEXT_LIMITS.change },
                impact: { type: "string", minLength: 1, maxLength: REPORT_TEXT_LIMITS.impact },
                risk: { type: "string", minLength: 1, maxLength: REPORT_TEXT_LIMITS.risk },
                recommendation: { type: "string", minLength: 1, maxLength: REPORT_TEXT_LIMITS.recommendation },
                branches: { type: "array", maxItems: MANAGER_LIMITS.deliverablesPerDecision, items: { type: "string", minLength: 1, maxLength: 200 }, description: "Every branch to merge if approved." },
                tasks: { type: "array", maxItems: 20, items: ID },
                source: { type: "string", maxLength: 30, description: "Only when restating a pending decision, or answering a revision request, of a replaced report." },
              },
              required: ["title", "recommendation"],
              additionalProperties: false,
            },
          },
          findings: {
            type: "array",
            maxItems: MANAGER_LIMITS.findingsPerReport,
            items: {
              type: "object",
              properties: {
                title: { type: "string", minLength: 1, maxLength: 80, description: "What was investigated." },
                detail: { type: "string", minLength: 1, maxLength: REPORT_TEXT_LIMITS.background + REPORT_TEXT_LIMITS.change + REPORT_TEXT_LIMITS.impact + REPORT_TEXT_LIMITS.recommendation, description: "Markdown investigation body instead of legacy fields: evidence, conclusions, impact and any next step. Choose the structure that best explains the finding." },
                background: { type: "string", minLength: 1, maxLength: REPORT_TEXT_LIMITS.background },
                finding: { type: "string", minLength: 1, maxLength: REPORT_TEXT_LIMITS.change },
                impact: { type: "string", minLength: 1, maxLength: REPORT_TEXT_LIMITS.impact },
                next: { type: "string", maxLength: REPORT_TEXT_LIMITS.recommendation },
                tasks: { type: "array", maxItems: 20, items: ID },
                source: { type: "string", maxLength: 30, description: "Only when answering a revision request of a replaced report, such as 'R-20261114-001 D2'." },
              },
              required: ["title"],
              additionalProperties: false,
            },
          },
          ideas: { type: "string", maxLength: REPORT_TEXT_LIMITS.ideas },
          notices: { type: "string", maxLength: REPORT_TEXT_LIMITS.notices },
          replaces: { type: "array", maxItems: MANAGER_LIMITS.replacedReports, items: ID, description: "Ids of earlier reports this one supersedes." },
        },
        required: ["title", "summary"],
        additionalProperties: false,
      },
      effect: "write",
      ...(reporter ? draftOptions : {}),
      async run(input, ops, execution) {
        type DecisionInput = { title: string; detail?: string; background?: string; evidence?: string; change?: string; impact?: string; risk?: string; recommendation: string; branches?: string[]; tasks?: string[]; source?: string };
        type FindingInput = { title: string; detail?: string; background?: string; finding?: string; impact?: string; next?: string; tasks?: string[]; source?: string };
        const fields = (pairs: [string, string | undefined][]) =>
          pairs
            .filter(([, value]) => value?.trim())
            .map(([label, value]) => `**${label}**：${value!.trim()}`)
            .join("\n\n");
        const detailOf = (detail: string | undefined, required: [string, string | undefined][], optional: [string, string | undefined][] = []) => {
          if (detail?.trim()) return detail.trim();
          if (required.some(([, value]) => !value?.trim())) throw new Error("provide Markdown detail or all legacy detail fields");
          return fields([...required, ...optional]);
        };
        const decisions = (Array.isArray(input.decisions) ? (input.decisions as DecisionInput[]) : []).map((item) => ({
          title: item.title,
          detail: detailOf(item.detail, [
            ["背景", item.background],
            ["依据", item.evidence],
            ["改动", item.change],
            ["影响范围", item.impact],
            ["风险与验证", item.risk],
          ]),
          proposal: item.recommendation,
          ...(item.branches?.length ? { deliverables: item.branches } : {}),
          ...(item.tasks?.length ? { tasks: item.tasks } : {}),
          ...(item.source ? { source: item.source } : {}),
        }));
        const findings = (Array.isArray(input.findings) ? (input.findings as FindingInput[]) : []).map((item) => ({
          title: item.title,
          detail: detailOf(item.detail, [
            ["背景", item.background],
            ["结论", item.finding],
            ["影响", item.impact],
          ], [["下一步", item.next]]),
          ...(item.tasks?.length ? { tasks: item.tasks } : {}),
          ...(item.source ? { source: item.source } : {}),
        }));
        const source: ReportInput = {
          title: text(input, "title")!,
          ...(text(input, "incident_id") ? { incidentId: text(input, "incident_id") } : {}),
          draft: {
            summary: text(input, "summary")!,
            decisions,
            findings,
            ...(text(input, "ideas") ? { ideas: text(input, "ideas") } : {}),
            ...(text(input, "notices") ? { notices: text(input, "notices") } : {}),
          },
          ...(Array.isArray(input.replaces) ? { replaces: input.replaces as string[] } : {}),
        };
        if (!reporter) return reportResult(await ops.writeReport(source));
        pending = undefined;
        return prepareDraft(source, execution);
      },
    }),
    tool({
      name: "acknowledge_report",
      description: "Record how you handled the owner's feedback. Acknowledgement does not imply adoption. Set discard only if the owner explicitly asked to stop using the entire report and there are no unresolved decisions. Otherwise acknowledge it normally; pending decisions go back to the owner.",
      inputSchema: { type: "object", properties: { id: ID, note: { type: "string", minLength: 1, maxLength: 4_000 }, discard: { type: "boolean" } }, required: ["id", "note"], additionalProperties: false },
      effect: "write",
      async run(input, ops) {
        const meta = await ops.acknowledgeReport(text(input, "id")!, text(input, "note")!, input.discard === true);
        return `${meta.id} is ${meta.status}`;
      },
    }),
    tool({
      name: "update_notes",
      description: "Replaces your notes, the only memory you keep between cycles. Keep plans, open threads and what to check next; drop what is done.",
      inputSchema: { type: "object", properties: { text: { type: "string", maxLength: MANAGER_LIMITS.notesChars } }, required: ["text"], additionalProperties: false },
      effect: "write",
      async run(input, ops) {
        await ops.updateNotes(text(input, "text")!);
        return "notes saved";
      },
    }),
    tool({
      name: "update_ideas",
      description: "Replaces your ideas list: improvements, better ways of working and new uses of agents that you may explore or propose. Write one list item per idea, with its status (new, exploring with task id, shared in report id).",
      inputSchema: { type: "object", properties: { text: { type: "string", maxLength: MANAGER_LIMITS.notesChars } }, required: ["text"], additionalProperties: false },
      effect: "write",
      async run(input, ops) {
        await ops.updateIdeas(text(input, "text")!);
        return "ideas saved";
      },
    }),
    tool({
      name: "update_lessons",
      description: "Replaces your lessons: durable rules about what works, what the owner values, what wastes effort and what the owner rejects, one plain sentence each. Set retrospective when this update concludes a retrospective.",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string", maxLength: MANAGER_LIMITS.lessonsChars }, retrospective: { type: "boolean" } },
        required: ["text"],
        additionalProperties: false,
      },
      effect: "write",
      async run(input, ops) {
        await ops.updateLessons(text(input, "text")!, input.retrospective === true);
        return input.retrospective === true ? "lessons saved; retrospective recorded" : "lessons saved";
      },
    }),
    tool({
      name: "read_artifact",
      description: "Reads a saved output of a task run (the file path shown with the artifact), up to 30000 characters from offset.",
      inputSchema: {
        type: "object",
        properties: { task_id: ID, file: { type: "string", minLength: 1, maxLength: 300 }, offset: { type: "integer", minimum: 0 } },
        required: ["task_id", "file"],
        additionalProperties: false,
      },
      effect: "read",
      concurrencySafe: true,
      maxResultChars: 32_000,
      run: (input, ops) => ops.readArtifact(text(input, "task_id")!, text(input, "file")!, typeof input.offset === "number" ? input.offset : 0),
    }),
    tool({
      name: "set_schedule",
      description: `Changes your own schedule: wake-up interval (${SETTING_LIMITS.wakeIntervalMin.min}-${SETTING_LIMITS.wakeIntervalMin.max} minutes), whether you look for new work, and how many workers run at once (${SETTING_LIMITS.concurrency.min}-${maxConcurrency}). Before choosing a long interval, consider a concrete exploration candidate and record in reason why the best candidate should wait. Saved reviews and finished tasks still wake you immediately.`,
      inputSchema: {
        type: "object",
        properties: {
          wake_interval_min: { type: "integer", minimum: SETTING_LIMITS.wakeIntervalMin.min, maximum: SETTING_LIMITS.wakeIntervalMin.max },
          discovery: { type: "boolean" },
          concurrency: { type: "integer", minimum: SETTING_LIMITS.concurrency.min, maximum: maxConcurrency },
          reason: { type: "string", minLength: 1, maxLength: MANAGER_LIMITS.noteChars },
        },
        required: ["reason"],
        additionalProperties: false,
      },
      effect: "write",
      async run(input, ops) {
        const settings = await ops.setSchedule(
          {
            ...(typeof input.wake_interval_min === "number" ? { wakeIntervalMin: input.wake_interval_min } : {}),
            ...(typeof input.discovery === "boolean" ? { discovery: input.discovery } : {}),
            ...(typeof input.concurrency === "number" ? { concurrency: input.concurrency } : {}),
          },
          text(input, "reason")!,
        );
        return `schedule now: wake-up every ${settings.wakeIntervalMin} min, discovery ${settings.discovery ? "on" : "off"}, concurrency ${settings.concurrency}`;
      },
    }),
  ];
  const notifications: ToolDefinition<ManagerToolContext>[] = [
    tool({
      name: "notify_owner",
      description: "Sends the owner a short urgent notice pointing to a report. Only for matters that need attention soon; limited per day and once per report.",
      inputSchema: { type: "object", properties: { report_id: ID, reason: { type: "string", minLength: 1, maxLength: 300 } }, required: ["report_id", "reason"], additionalProperties: false },
      effect: "external",
      run: (input, ops) => ops.notifyOwner(text(input, "report_id")!, text(input, "reason")!),
    }),
    tool({
      name: "begin_risky_action",
      description:
        "Posts a standing notice to the owner before an action that could stop you or leave you unable to recover. Returns the notice id; end it with end_risky_action once you know how the action went.",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", minLength: 1, maxLength: MANAGER_LIMITS.noteChars, description: "What you are about to do and why." },
          recovery: { type: "string", minLength: 1, maxLength: MANAGER_LIMITS.noteChars, description: "How the owner can bring you back if you do not recover." },
        },
        required: ["action", "recovery"],
        additionalProperties: false,
      },
      effect: "external",
      async run(input, ops) {
        const notice = await ops.beginRiskyAction(text(input, "action")!, text(input, "recovery")!);
        return `posted risk notice ${notice.id}; do the action, check that you still work, then end it`;
      },
    }),
    tool({
      name: "end_risky_action",
      description: "Ends a risk notice: ok withdraws it so the owner is not disturbed; problem leaves it for the owner with your note.",
      inputSchema: {
        type: "object",
        properties: { id: ID, outcome: { type: "string", enum: ["ok", "problem"] }, note: { type: "string", minLength: 1, maxLength: MANAGER_LIMITS.noteChars } },
        required: ["id", "outcome", "note"],
        additionalProperties: false,
      },
      effect: "external",
      run: (input, ops) => ops.endRiskyAction(text(input, "id")!, text(input, "outcome") as "ok" | "problem", text(input, "note")!),
    }),
  ];
  if (options.capabilities?.notifications) tools.push(...notifications);
  if (options.capabilities?.landing) {
    tools.push(
      tool({
        name: "land_changes",
        description: "Writes reviewed test changes into the owner's working copy, uncommitted. Requires an accepted successful review of the branch's exact commit, and refuses if it moved or the changes do not qualify.",
        inputSchema: {
          type: "object",
          properties: {
            branch: { type: "string", minLength: 1, maxLength: 200 },
            note: { type: "string", minLength: 1, maxLength: MANAGER_LIMITS.noteChars, description: "What the change is, for the record." },
          },
          required: ["branch", "note"],
          additionalProperties: false,
        },
        effect: "external",
        run: (input, ops) => ops.landChanges(text(input, "branch")!, text(input, "note")!),
      }),
    );
  }
  if (reporter) {
    tools.push(
      tool({
        name: "revise_report",
        description: "Have the Reporter revise the current draft against the original facts and your feedback. Returns a new draft ID for review; publishes nothing.",
        inputSchema: { type: "object", properties: { draft_id: ID, feedback: { type: "string", minLength: 1, maxLength: MANAGER_LIMITS.itemDetailChars } }, required: ["draft_id", "feedback"], additionalProperties: false },
        effect: "write",
        ...draftOptions,
        async run(input, _ops, execution) {
          const draft = currentDraft(input);
          draft.publishable = false;
          return prepareDraft(draft.source, execution, { previous: draft.candidate, feedback: text(input, "feedback")! });
        },
      }),
      tool({
        name: "publish_report",
        description: "Publish the exact current Reporter draft. Call only after reading it and confirming it accurately conveys the original facts and recommendation. This tool cannot edit the draft.",
        inputSchema: { type: "object", properties: { draft_id: ID }, required: ["draft_id"], additionalProperties: false },
        effect: "write",
        async run(input, ops) {
          const draft = currentDraft(input);
          if (!draft.publishable) throw new ManagerRuleError("Revise the failed Reporter draft before publishing");
          const meta = await ops.writeReport(draft.candidate);
          pending = undefined;
          return reportResult(meta);
        },
      }),
    );
  }
  const risky = new Set(options.environment?.riskyTools ?? []);
  for (const extra of options.environment?.tools ?? []) {
    if (!risky.has(extra.name)) {
      tools.push(extra);
      continue;
    }
    tools.push({
      ...extra,
      async execute(input, execution) {
        if ((await execution.context.ops.openRiskNotices()).length === 0) {
          return { content: `${extra.name} could stop you; call begin_risky_action first`, isError: true };
        }
        return extra.execute(input, execution);
      },
    });
  }
  for (const definition of tools) registry.register(definition);
  return registry;
}

export const MANAGER_RUN_LIMITS: Partial<RunLimits> = Object.freeze({ maxTurns: 60, maxToolCalls: 300, maxDurationMs: 40 * 60_000 });

// Append-only JSONL diagnostics of one cycle; writing never fails the cycle.
export function openCycleTrace(directory: string, cycleId: string): { sink: TraceSink; close(): void } {
  let fd: number | undefined;
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    fd = openSync(path.join(directory, `${cycleId}.jsonl`), "a", 0o600);
  } catch {
    fd = undefined;
  }
  return {
    sink(record) {
      if (fd === undefined) return;
      try {
        writeSync(fd, `${JSON.stringify(record)}\n`);
      } catch {
        // Best effort.
      }
    },
    close() {
      if (fd !== undefined) closeSync(fd);
      fd = undefined;
    },
  };
}

export type ModelCycleOptions = {
  readonly model: ModelAdapter;
  // For context summaries inside a cycle.
  readonly lightModel?: ModelAdapter;
  readonly reporterModel?: ModelAdapter;
  readonly limits?: Partial<RunLimits>;
  readonly contextBudget?: ContextBudget;
  readonly runtimeStatus?: boolean;
  readonly session?: { readonly file: string; scope(): Promise<string>; warn?(message: string): void };
  // Directory for one trace file per cycle; omitted disables cycle traces.
  readonly traceDirectory?: string;
  readonly environment?: ManagerEnvironment;
  readonly sandbox?: { readonly executor: CommandExecutor; createWorkspace(): Promise<ManagedWorkspace> };
};

type CycleCheckpoint = SessionCheckpoint & { sections?: Record<string, string> };

function cycleChanges(sections: readonly string[], previous?: Record<string, string>) {
  const [cycle, ...state] = sections;
  const fingerprints: Record<string, string> = {};
  const updates = [cycle];
  for (const section of state) {
    const title = section.split("\n", 1)[0]!;
    fingerprints[title] = createHash("sha256").update(section).digest("hex");
    if (previous?.[title] !== fingerprints[title] || /^## (Owner's recurring duties|Reports the owner reviewed|The owner's revision requests|Open risk notices|Tasks to review)/.test(title)) updates.push(section);
  }
  for (const title of Object.keys(previous ?? {})) {
    if (!Object.hasOwn(fingerprints, title)) updates.push(`${title}\n(cleared; no current entries)`);
  }
  return { fingerprints, input: updates.join("\n\n") };
}

export function createModelCycle(options: ModelCycleOptions): CycleRunner {
  return async ({ cycleId, situation, ops, signal, resumeCycleId, background = "", sections }) => {
    let workspace: Promise<ManagedWorkspace> | undefined;
    let reset = false;
    const sandbox = options.sandbox;
    const workspaceOf = async () => (await (workspace ??= sandbox!.createWorkspace())).workspace;
    const baseEnvironment: ManagerEnvironment | undefined = sandbox ? {
      name: options.environment?.name ?? "sandbox",
      sections: [],
      ...options.environment,
      tools: [
        ...(options.environment?.tools ?? []),
        createCommandTool<ManagerToolContext>({
          executor: sandbox.executor, workspaceOf,
          environmentNotes: ["Commands and file tools share the temporary Manager workspace. It starts empty and is deleted when this cycle ends. It is not the owner's checkout and cannot write host files."],
        }),
        ...createFileTools<ManagerToolContext>({ workspaceOf }),
      ],
    } : options.environment;
    const environment: ManagerEnvironment | undefined = options.session ? {
      name: "manager", sections: [], ...baseEnvironment,
      tools: [...(baseEnvironment?.tools ?? []), {
        name: "end_session", effect: "write", description: "Start the next cycle fresh when this investigation is complete and old context would mislead or duplicate work. Record durable findings in notes first. Does not stop this cycle or workers.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        execute() { reset = true; return { content: "Next cycle starts from current authoritative state only." }; },
      }],
    } : baseEnvironment;
    const capabilities = ops.capabilities();
    const tools = createManagerTools(ops.agents(), { capabilities, ...(ops.maxConcurrency ? { maxConcurrency: ops.maxConcurrency } : {}), ...(environment ? { environment } : {}), ...(options.reporterModel ? { reporterModel: options.reporterModel } : {}) });
    const trace = options.traceDirectory ? openCycleTrace(options.traceDirectory, cycleId) : undefined;
    try {
      const session = options.session;
      const saved = session && resumeCycleId && background && situation.startsWith(background)
        ? await readJsonFile<CycleCheckpoint | undefined>(session.file, undefined).catch(() => undefined) : undefined;
      const previous = saved && saved.runId === resumeCycleId && saved.messages?.[0]?.role === "user" &&
        typeof saved.messages[0].content === "string" && saved.messages[0].content.startsWith(background) ? saved : undefined;
      let checkpoint: SessionCheckpoint | undefined;
      const changes = sections?.length && background + sections.join("\n\n") === situation ? cycleChanges(sections, previous?.sections) : undefined;
      const result = await runToCompletion({
        agent: new ManagerAgent(capabilities, environment, !!options.reporterModel),
        model: options.model,
        ...(options.lightModel ? { lightModel: options.lightModel } : {}),
        tools,
        allowedTools: tools.names(),
        policy: effectPolicy<ManagerToolContext>(["read", "write", "external"]),
        context: { ops },
        input: situation,
        ...(session ? { session: {
          scope: JSON.stringify([await session.scope(), background]),
          ...(previous ? { previous, resumedInput: `New cycle. Each section below supersedes its previous contents. ${changes && previous.sections ? "Unlisted sections are unchanged." : "This is the full current state."} Previous permissions, budgets, draft handles, sandbox files and working_context refs are not authority for this cycle. Verify before acting.\n${changes?.input ?? situation.slice(background.length)}` } : {}),
          capture(value: SessionCheckpoint) { checkpoint = value; },
        } } : {}),
        limits: { ...MANAGER_RUN_LIMITS, ...options.limits },
        ...(options.contextBudget ? { contextBudget: options.contextBudget } : {}),
        runtimeStatus: options.runtimeStatus === true,
        signal,
        runId: cycleId,
        answerOnLimit: true,
        ...(trace ? { trace: trace.sink } : {}),
      });
      if (session && !signal.aborted) {
        const savedCycle = !reset && checkpoint ? { ...checkpoint, sections: changes?.fingerprints } : null;
        try {
          await writeFileAtomic(session.file, JSON.stringify(savedCycle));
        } catch {
          session.warn?.(`Could not save session for ${cycleId}; next cycle will start fresh`);
        }
      }
      return { status: result.status, summary: result.finalText, ...(result.error ? { error: result.error } : {}), usage: result.usage };
    } finally {
      trace?.close();
      await workspace?.then(async (managed) => {
        await sandbox?.executor.release?.(managed.workspace);
        await managed.dispose();
      }, () => undefined);
    }
  };
}
