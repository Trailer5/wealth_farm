import type { BaseAgent } from "../agents/base-agent.ts";
import { assertContextBudget, compactMessages, messageChars, tokenMeter, type ContextBudget } from "../context/compact.ts";
import { SUMMARY_PREFIX, summarizeTranscript, summaryBoundary } from "../context/summarize.ts";
import { WorkingEvidence } from "../context/working.ts";
import { resumeSession, sessionSignature, type WorkingSession } from "../context/session.ts";
import { UsageObserver, type UsageObservation } from "../observability/usage.ts";
import { ModelHttpError } from "../providers/http.ts";
import { evaluateDecision, type PermissionDecision, type ToolPolicy } from "../policy/policy.ts";
import { ModelResponseError, type FinishReason, type ModelAdapter, type ModelObserver, type ModelRequestDiagnostics, type ModelResponse, type ModelStreamDiagnostics, type ToolSpec } from "../providers/model.ts";
import type { ToolRegistry } from "../tools/registry.ts";
import { validateJson } from "../tools/schema.ts";
import type { ToolDefinition, ToolExecution, ToolOutput, RunScope } from "../tools/tool.ts";
import { raceAbort } from "./abort.ts";
import type { JsonObject, Message, ToolCall, Usage } from "./types.ts";
import { errorMessage, quoteName } from "./util.ts";

function contextRejected(error: unknown) {
  return ((error instanceof ModelHttpError && [400, 413, 422].includes(error.status)) || error instanceof ModelResponseError)
    && /\bcontext_length_exceeded\b|maximum context length|exceeds? (?:the |your )?(?:model.s )?context window/i.test(error.message);
}

function modelFailure(error: unknown) {
  const diagnostics = error instanceof ModelResponseError ? error.streamDiagnostics : undefined;
  return { error: errorMessage(error, 300), ...(diagnostics ? { streamDiagnostics: diagnostics } : {}) };
}

export type RunLimits = {
  readonly maxTurns: number;
  readonly maxToolCalls: number;
  readonly maxDurationMs: number;
  readonly defaultToolTimeoutMs: number;
  readonly defaultMaxToolResultChars: number;
  readonly maxRepeatedFailures: number;
  // Upper bound on concurrency-safe calls from one model response that run at the same time.
  readonly maxParallelToolCalls: number;
  // Optional cap on provider-reported usage (summaries and sub-agents included), checked before each model call.
  readonly maxTokens: number;
};

export const DEFAULT_RUN_LIMITS: RunLimits = Object.freeze({
  maxTurns: 20,
  maxToolCalls: 50,
  maxDurationMs: 10 * 60_000,
  defaultToolTimeoutMs: 60_000,
  defaultMaxToolResultChars: 20_000,
  maxRepeatedFailures: 3,
  maxParallelToolCalls: 4,
  maxTokens: Number.MAX_SAFE_INTEGER,
});

export type RunStatus =
  | "completed"
  | "incomplete"
  | "cancelled"
  | "timeout"
  | "max_turns"
  | "max_tool_calls"
  | "max_tokens"
  | "no_progress"
  | "model_error"
  | "protocol_error";

export type ToolCallStatus = "succeeded" | "failed" | "invalid" | "denied" | "timed_out" | "cancelled";
export type RunObservations = { readonly usage: UsageObservation };

export type AgentEvent =
  | { readonly type: "run_started"; readonly runId: string; readonly agentId: string; readonly tools: readonly string[] }
  | {
      readonly type: "model_request";
      readonly runId: string;
      readonly turn: number;
      readonly compaction?: { readonly omittedToolOutputs: number; readonly droppedMessages: number; readonly overBudgetChars?: number; readonly overBudgetTokens?: number };
    }
  // Partial assistant text from a streaming model; the following model_response carries the complete text.
  | { readonly type: "model_delta"; readonly runId: string; readonly turn: number; readonly text: string }
  | {
      readonly type: "context_summarized";
      readonly runId: string;
      readonly turn: number;
      readonly summarizedMessages: number;
      readonly summaryChars: number;
      readonly error?: string;
    }
  // Progress of a delegated run, reported by the tool call that started it.
  | { readonly type: "subagent_event"; readonly runId: string; readonly toolCallId: string; readonly event: AgentEvent }
  | {
      readonly type: "model_response";
      readonly runId: string;
      readonly turn: number;
      readonly content: string;
      readonly toolCalls: readonly { readonly id: string; readonly name: string }[];
      readonly finishReason: FinishReason;
      readonly usage?: Usage;
    }
  | { readonly type: "tool_started"; readonly runId: string; readonly toolCallId: string; readonly name: string }
  | {
      readonly type: "tool_finished";
      readonly runId: string;
      readonly toolCallId: string;
      readonly name: string;
      readonly status: ToolCallStatus;
      readonly truncated: boolean;
      readonly durationMs: number;
      // Start of the tool's error output when the call did not succeed.
      readonly error?: string;
    }
  | { readonly type: "run_finished"; readonly runId: string; readonly status: RunStatus; readonly error?: string };

// Detailed records for diagnostics (tool arguments and outputs, model replies); unlike events they are not meant for end users.
export type TraceRecord =
  | {
      readonly type: "run_started";
      readonly runId: string;
      readonly parentRunId?: string;
      readonly depth: number;
      readonly agentId: string;
      readonly agentVersion: string;
      readonly roleFingerprint?: string;
      readonly configFingerprint?: string;
      readonly executionProfile?: string;
      readonly input: string;
      readonly historyMessages: number;
      readonly resumedFromRunId?: string;
      readonly tools: readonly string[];
      readonly limits: RunLimits;
    }
  | {
      readonly type: "model_call";
      readonly runId: string;
      readonly turn: number;
      readonly purpose: "turn" | "summary" | "final_answer" | "reporter";
      readonly model?: string;
      readonly messagesSent: number;
      readonly charsSent: number;
      readonly summarizedMessages?: number;
      readonly contextRetry?: boolean;
      readonly estimatedInputTokens?: number;
      readonly compaction?: { readonly omittedToolOutputs: number; readonly droppedMessages: number; readonly overBudgetChars?: number; readonly overBudgetTokens?: number };
      readonly requestDiagnostics?: ModelRequestDiagnostics;
      readonly durationMs: number;
      readonly content?: string;
      readonly toolCalls?: readonly ToolCall[];
      readonly finishReason?: FinishReason;
      readonly usage?: Usage;
      readonly error?: string;
      readonly streamDiagnostics?: ModelStreamDiagnostics;
    }
  | {
      readonly type: "tool_call";
      readonly runId: string;
      readonly turn: number;
      readonly toolCallId: string;
      readonly name: string;
      readonly arguments: string;
      readonly status: ToolCallStatus;
      readonly output: string;
      readonly truncated: boolean;
      readonly durationMs: number;
    }
  | { readonly type: "run_finished"; readonly runId: string; readonly status: RunStatus; readonly error?: string; readonly finalText: string; readonly usage: Usage; readonly observations?: RunObservations; readonly turns: number; readonly toolCalls: number };

export type TraceSink = (record: TraceRecord & { readonly at: string }) => void;

type ModelCallTrace = Extract<TraceRecord, { type: "model_call" }>;
type ModelCallResultTrace = Pick<ModelCallTrace, "model" | "content" | "toolCalls" | "finishReason" | "usage" | "error" | "streamDiagnostics">;

export type RunResult = {
  readonly sessionResumed?: boolean;
  readonly runId: string;
  readonly status: RunStatus;
  readonly finalText: string;
  // Complete transcript including the system prompt; every tool call has a matching tool message.
  readonly messages: readonly Message[];
  readonly usage: Usage;
  readonly observations?: RunObservations;
  readonly turns: number;
  readonly toolCalls: number;
  readonly finishReason?: FinishReason;
  readonly error?: string;
};

type TurnUpdate = { readonly userMessages?: readonly string[]; readonly instruction?: string } | null;

export type RunOptions<TContext> = {
  readonly control?: {
    readonly beforeTurn: () => TurnUpdate | Promise<TurnUpdate>;
    readonly allowAuxiliaryCall: () => boolean | Promise<boolean>;
  };
  readonly agent: BaseAgent;
  readonly model: ModelAdapter;
  // Cheaper model for context summaries and delegated sub-agents; defaults to model.
  readonly lightModel?: ModelAdapter;
  readonly tools: ToolRegistry<TContext>;
  // Capabilities granted by the host before the run; tools outside this set stay invisible to the model.
  readonly allowedTools: Iterable<string>;
  readonly policy: ToolPolicy<TContext>;
  readonly context: TContext;
  readonly input: string;
  // Prior conversation without a system message; the agent definition supplies the system prompt.
  readonly history?: readonly Message[];
  readonly limits?: Partial<RunLimits>;
  // Applied to what is sent to the model each turn; the returned transcript stays complete.
  readonly contextBudget?: ContextBudget;
  readonly runtimeStatus?: boolean;
  readonly session?: WorkingSession;
  readonly signal?: AbortSignal;
  readonly runId?: string;
  // Nesting level for delegated runs; set by delegation tools, not by hosts.
  readonly depth?: number;
  readonly parentRunId?: string;
  // When the tool-call or turn budget runs out, ask the model once more, without tools, for an answer from what it has.
  readonly answerOnLimit?: boolean;
  readonly trace?: TraceSink;
};

type ToolCallOutcome = { readonly status: ToolCallStatus; readonly content: string; readonly truncated: boolean };

const FAILURE_STATUSES = new Set<ToolCallStatus>(["failed", "invalid", "denied", "timed_out"]);

function resolveLimits(overrides: Partial<RunLimits> | undefined): RunLimits {
  const limits = { ...DEFAULT_RUN_LIMITS, ...overrides };
  for (const [name, value] of Object.entries(limits)) {
    if (!(Number.isInteger(value) && value > 0)) throw new TypeError(`Run limit ${name} must be a positive integer`);
  }
  return limits;
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

function callFingerprint(call: ToolCall): string {
  try {
    return `${call.name}\u0000${stableStringify(JSON.parse(call.arguments))}`;
  } catch {
    return `${call.name}\u0000${call.arguments}`;
  }
}

function truncate(content: string, maxChars: number): { content: string; truncated: boolean } {
  if (content.length <= maxChars) return { content, truncated: false };
  return {
    content: `${content.slice(0, maxChars)}\n[output truncated: ${maxChars} of ${content.length} characters shown]`,
    truncated: true,
  };
}

function protocolProblem(response: ModelResponse): string | undefined {
  const ids = new Set<string>();
  for (const call of response.toolCalls) {
    if (typeof call.id !== "string" || call.id === "") return "model returned a tool call without an id";
    if (typeof call.name !== "string" || call.name === "") return "model returned a tool call without a name";
    if (typeof call.arguments !== "string") return "model returned non-string tool arguments";
    if (ids.has(call.id)) return `model returned duplicate tool call id ${quoteName(call.id)}`;
    ids.add(call.id);
  }
  return undefined;
}

export async function* runAgent<TContext>(options: RunOptions<TContext>): AsyncGenerator<AgentEvent, RunResult> {
  const runId = options.runId ?? crypto.randomUUID();
  const limits = resolveLimits(options.limits);
  if (options.contextBudget) assertContextBudget(options.contextBudget);
  const definition = options.agent.getDefinition();

  for (const name of definition.toolNames) {
    if (!options.tools.has(name)) throw new Error(`Agent "${definition.id}" references unregistered tool "${name}"`);
  }
  for (const message of options.history ?? []) {
    if (message.role === "system") throw new Error("history must not contain system messages");
  }

  const allowed = new Set(options.allowedTools);
  const exposed = new Map<string, ToolDefinition<TContext>>();
  for (const name of definition.toolNames) {
    if (allowed.has(name)) exposed.set(name, options.tools.get(name) as ToolDefinition<TContext>);
  }
  const toolSpecs: ToolSpec[] = [...exposed.values()].map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  }));

  const messages: Message[] = [];
  const evidence = new WorkingEvidence();
  if (definition.instructions.length > 0) messages.push({ role: "system", content: definition.instructions.join("\n\n") });
  const conversationStart = messages.length;
  const signature = options.session && sessionSignature(options.session.scope, [definition.id, definition.version, definition.instructions, options.model.model, toolSpecs]);
  const traceSetup = () => {
    if (!options.trace) return {};
    try {
      return {
        roleFingerprint: sessionSignature("role", definition.instructions.slice(0, options.agent.baseInstructionCount)),
        configFingerprint: sessionSignature("config", [definition.executionProfile, toolSpecs, limits, options.contextBudget]),
        ...(definition.executionProfile ? { executionProfile: definition.executionProfile } : {}),
      };
    } catch {
      return {};
    }
  };
  const task: Message = { role: "user", content: options.input };
  const tail: Message = options.session?.resumedInput ? { role: "user", content: options.session.resumedInput } : task;
  const tokens = options.contextBudget?.tokens;
  const meter = tokens && tokenMeter(tokens, toolSpecs);
  const resumed = signature && options.session ? resumeSession(options.session.previous, signature, [...messages, tail], tokens ? undefined : options.contextBudget) : undefined;
  const refOffset = resumed ? options.session?.previous?.lastRef ?? 0 : 0;
  const priorStatuses = new Set(resumed ? options.session?.previous?.statusPositions : []);
  messages.push(...(resumed?.filter((_, index) => !priorStatuses.has(index)) ?? options.history ?? []), resumed ? tail : task);
  const taskIndex = messages.length - 1;
  // Earlier steps replaced by a summary in what is sent to the model; the returned transcript stays complete.
  let summary: { text: string; coveredTo: number } | undefined;

  const controller = new AbortController();
  let stopCause: "cancelled" | "timeout" | undefined;
  const onExternalAbort = () => {
    stopCause ??= "cancelled";
    controller.abort(options.signal?.reason);
  };
  if (options.signal?.aborted) onExternalAbort();
  options.signal?.addEventListener("abort", onExternalAbort, { once: true });
  const deadlineAt = Date.now() + limits.maxDurationMs;
  const deadline = setTimeout(() => {
    stopCause ??= "timeout";
    controller.abort(new Error(`run exceeded ${limits.maxDurationMs}ms`));
  }, limits.maxDurationMs);

  let turns = 0;
  let previousTurnUsage: Usage | undefined;
  const statuses = new Set<Message>();
  if (resumed) for (const index of priorStatuses) statuses.add(resumed[index]!);
  let sentPrefix: { view: readonly Message[]; through: number } | undefined = resumed
    ? { view: [...messages.slice(0, conversationStart), ...resumed], through: taskIndex } : undefined;
  let summaryMessage: Message | undefined;
  let toolCallCount = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  // Stays undefined until the provider reports a cost.
  let cost: number | undefined;
  let cachedInputTokens: number | undefined;
  let cacheReportedInputTokens: number | undefined;
  let cacheWriteInputTokens: number | undefined;
  let reasoningTokens: number | undefined;
  const countUsage = (usage: Usage) => {
    inputTokens += usage.inputTokens;
    outputTokens += usage.outputTokens;
    if (typeof usage.cost === "number") cost = (cost ?? 0) + usage.cost;
    if (typeof usage.cachedInputTokens === "number") {
      cachedInputTokens = (cachedInputTokens ?? 0) + usage.cachedInputTokens;
      cacheReportedInputTokens = (cacheReportedInputTokens ?? 0) + (usage.cacheReportedInputTokens ?? usage.inputTokens);
    }
    if (typeof usage.cacheWriteInputTokens === "number") cacheWriteInputTokens = (cacheWriteInputTokens ?? 0) + usage.cacheWriteInputTokens;
    if (typeof usage.reasoningTokens === "number") reasoningTokens = (reasoningTokens ?? 0) + usage.reasoningTokens;
  };
  const failureCounts = new Map<string, number>();
  const usageObserver = new UsageObserver();
  const observe: TraceSink = (record) => {
    usageObserver.observe(record);
    try {
      options.trace?.(record);
    } catch {
      // Diagnostics are best effort.
    }
  };
  // A failing trace sink must never affect the run.
  const trace = (record: TraceRecord) => {
    observe({ ...record, at: new Date().toISOString() });
  };
  const charsOf = (list: readonly Message[]) => list.reduce((sum, message) => sum + messageChars(message), 0);

  function modelTrace(base: Omit<ModelCallTrace, "durationMs">) {
    const startedAt = performance.now();
    let requestDiagnostics: ModelRequestDiagnostics | undefined;
    const observer: ModelObserver = options.trace ? { onRequestDiagnostics: (value) => { requestDiagnostics = value; } } : {};
    return {
      observer,
      record(result: ModelCallResultTrace) {
        trace({ ...base, ...result, durationMs: Math.round(performance.now() - startedAt), ...(requestDiagnostics ? { requestDiagnostics } : {}) });
      },
    };
  }

  // Events produced while the loop awaits a model call or tool batch (stream deltas, sub-agent progress).
  const pending: AgentEvent[] = [];
  let wake: (() => void) | undefined;
  const emit = (event: AgentEvent) => {
    const last = pending[pending.length - 1];
    if (event.type === "model_delta" && last?.type === "model_delta" && last.turn === event.turn) {
      pending[pending.length - 1] = { ...last, text: last.text + event.text };
    } else {
      pending.push(event);
    }
    wake?.();
  };
  async function* waitFor<T>(promise: Promise<T>): AsyncGenerator<AgentEvent, T> {
    let settled: { ok: true; value: T } | { ok: false; error: unknown } | undefined;
    promise.then(
      (value) => {
        settled = { ok: true, value };
        wake?.();
      },
      (error: unknown) => {
        settled = { ok: false, error };
        wake?.();
      },
    );
    while (!settled || pending.length > 0) {
      if (pending.length > 0) {
        yield* pending.splice(0);
        continue;
      }
      await new Promise<void>((resolve) => {
        wake = resolve;
        if (settled || pending.length > 0) resolve();
      });
      wake = undefined;
    }
    const outcome = settled as { ok: true; value: T } | { ok: false; error: unknown };
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  }

  const scope: RunScope<TContext> = {
    depth: options.depth ?? 0,
    model: options.model,
    ...(options.lightModel ? { lightModel: options.lightModel } : {}),
    tools: options.tools,
    exposedTools: [...exposed.keys()],
    policy: options.policy,
    ...(options.contextBudget ? { contextBudget: options.contextBudget } : {}),
    deadline: deadlineAt,
    workingContext: input => evidence.execute(input, refOffset + (summary?.coveredTo ?? 0)),
    reserveToolCalls(requested) {
      const granted = Math.max(0, Math.min(Math.floor(requested), limits.maxToolCalls - toolCallCount));
      toolCallCount += granted;
      return granted;
    },
    releaseToolCalls(unused) {
      toolCallCount -= Math.max(0, Math.min(Math.floor(unused), toolCallCount));
    },
    addUsage(usage) {
      countUsage(usage);
    },
    remainingTokens() {
      return Math.max(0, limits.maxTokens - inputTokens - outputTokens);
    },
    forward(toolCallId, event) {
      if (!controller.signal.aborted) emit({ type: "subagent_event", runId, toolCallId, event });
    },
    trace: observe,
  };

  function* finish(
    status: RunStatus,
    details: { finalText?: string; finishReason?: FinishReason; error?: string } = {},
  ): Generator<AgentEvent, RunResult> {
    const result: RunResult = {
      runId,
      ...(options.session ? { sessionResumed: !!resumed } : {}),
      status,
      finalText: details.finalText ?? "",
      messages: [...messages],
      usage: {
        inputTokens,
        outputTokens,
        ...(cost !== undefined ? { cost } : {}),
        ...(cachedInputTokens !== undefined ? { cachedInputTokens, cacheReportedInputTokens } : {}),
        ...(cacheWriteInputTokens !== undefined ? { cacheWriteInputTokens } : {}),
        ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
      },
      observations: { usage: usageObserver.snapshot() },
      turns,
      toolCalls: toolCallCount,
      ...(details.finishReason ? { finishReason: details.finishReason } : {}),
      ...(details.error ? { error: details.error } : {}),
    };
    trace({ type: "run_finished", runId, status, ...(details.error ? { error: details.error } : {}), finalText: result.finalText, usage: result.usage, observations: result.observations, turns, toolCalls: toolCallCount });
    yield { type: "run_finished", runId, status, ...(details.error ? { error: details.error } : {}) };
    return result;
  }

  const closeUnanswered = (calls: readonly ToolCall[], reason: string) => {
    for (const call of calls) {
      messages.push({ role: "tool", toolCallId: call.id, content: `Error: tool call was not executed because ${reason}.` });
    }
  };

  const decide = (source: string, run: () => PermissionDecision | Promise<PermissionDecision>) =>
    evaluateDecision(source, run, controller.signal);

  // What is sent to the model: the transcript with earlier steps summarized and old outputs compacted to the budget.
  function buildRequest(finalAnswer = false) {
    let working: Message[];
    if (sentPrefix) {
      working = [...sentPrefix.view, ...messages.slice(sentPrefix.through)];
    } else if (summary) {
      summaryMessage = { role: "user", content: `${SUMMARY_PREFIX}\n${summary.text}` };
      const pinned = summary.coveredTo > taskIndex ? [task] : [];
      const recent = messages.slice(summary.coveredTo).map(message => message === tail ? task : message);
      working = [...messages.slice(0, conversationStart), ...pinned, summaryMessage, ...recent];
    } else {
      working = [...messages];
    }
    const budget = options.contextBudget;
    if (budget && resumed && tail !== task && working.includes(tail) && charsOf(working) > budget.maxChars) {
      working = [...messages.slice(0, conversationStart), task, ...messages.slice(taskIndex + 1)];
    }
    const compacted = budget ? compactMessages(working, budget, working.includes(task) ? task : messages[taskIndex], meter) : undefined;
    const requestMessages = [...(compacted?.messages ?? working)];
    if (options.runtimeStatus && turns > 1 && !finalAnswer) {
      const usage = usageObserver.snapshot().total;
      const status = [
        `[Runtime status; not a user request] Turn ${turns}/${limits.maxTurns}`,
        `${Math.max(0, Math.floor((deadlineAt - Date.now()) / 1000))}s left of ${limits.maxDurationMs / 1000}s`,
        `${limits.maxToolCalls - toolCallCount} tool calls left of ${limits.maxToolCalls}`,
        `messages ${charsOf(requestMessages)} chars${budget ? ` (target ${budget.maxChars})` : ""}`,
      ];
      if (limits.maxTokens !== Number.MAX_SAFE_INTEGER) status.push(`${scope.remainingTokens()} run tokens left`);
      if (budget?.summarizeAtChars) status.push(`unsummarized ${charsOf(messages.slice(summary?.coveredTo ?? conversationStart))}/${budget.summarizeAtChars} chars`);
      if (previousTurnUsage) {
        status.push(`last turn input ${previousTurnUsage.inputTokens} tokens`);
        if (previousTurnUsage.cachedInputTokens !== undefined) status.push(`${previousTurnUsage.cachedInputTokens} cached`);
      }
      if (usage.reportedCost !== null) status.push(`run reported cost ${usage.reportedCost} (${usage.costReportedCalls}/${usage.calls} calls incl. helpers)`);
      const snapshot: Message = { role: "user", content: status.join("; ") };
      requestMessages.push(snapshot);
      statuses.add(snapshot);
    }
    sentPrefix = { view: requestMessages, through: messages.length };
    return {
      requestMessages,
      ...(summary && summaryMessage && requestMessages.includes(summaryMessage) ? { summarizedMessages: summary.coveredTo - conversationStart } : {}),
      ...(compacted && (compacted.omittedToolOutputs || compacted.droppedMessages || compacted.overBudgetChars || compacted.overBudgetTokens)
        ? { compaction: { omittedToolOutputs: compacted.omittedToolOutputs, droppedMessages: compacted.droppedMessages,
          ...(compacted.overBudgetTokens && { overBudgetTokens: compacted.overBudgetTokens }),
          ...(compacted.overBudgetChars ? { overBudgetChars: compacted.overBudgetChars } : {}) } }
        : {}),
    };
  }

  async function* concludeAtLimit(status: "max_turns" | "max_tool_calls"): AsyncGenerator<AgentEvent, RunResult> {
    if (!options.answerOnLimit || controller.signal.aborted || await options.control?.allowAuxiliaryCall() === false) return yield* finish(status);
    const limitName = status === "max_turns" ? "turn" : "tool-call";
    messages.push({
      role: "user",
      content: `[The ${limitName} limit for this task has been reached.] Do not call tools. Using only the information gathered above, give your best answer now and state clearly what remains unverified or unfinished.`,
    });
    const { requestMessages, ...contextTrace } = buildRequest(true);
    const { compaction } = contextTrace;
    yield { type: "model_request", runId, turn: turns, ...(compaction ? { compaction } : {}) };
    if (await options.control?.allowAuxiliaryCall() === false) return yield* finish(status);
    const callTrace = modelTrace({ type: "model_call", runId, turn: turns, purpose: "final_answer", ...(options.model.model ? { model: options.model.model } : {}), messagesSent: requestMessages.length, charsSent: charsOf(requestMessages), ...contextTrace });
    try {
      const turn = turns;
      const response = yield* waitFor(
        raceAbort(
          options.model.generate({ messages: requestMessages, tools: [] }, controller.signal, { ...callTrace.observer, onTextDelta: (text) => text && emit({ type: "model_delta", runId, turn, text }) }),
          controller.signal,
        ),
      );
      if (response.usage) scope.addUsage(response.usage);
      callTrace.record({ ...(response.model ? { model: response.model } : {}), content: response.content, finishReason: response.finishReason, ...(response.usage ? { usage: response.usage } : {}) });
      messages.push({ role: "assistant", content: response.content, toolCalls: [] });
      yield { type: "model_response", runId, turn: turns, content: response.content, toolCalls: [], finishReason: response.finishReason, ...(response.usage ? { usage: response.usage } : {}) };
      return yield* finish(status, { finalText: response.content, finishReason: response.finishReason });
    } catch (error) {
      callTrace.record(modelFailure(error));
      if (controller.signal.aborted) return yield* finish(stopCause ?? "cancelled");
      return yield* finish(status);
    }
  }

  async function executeToolCall(call: ToolCall): Promise<ToolCallOutcome> {
    const tool = exposed.get(call.name);
    if (!tool) return { status: "invalid", content: `Error: tool ${quoteName(call.name)} is not available.`, truncated: false };

    let input: unknown;
    try {
      input = call.arguments.trim() === "" ? {} : JSON.parse(call.arguments);
    } catch {
      return { status: "invalid", content: "Error: tool arguments are not valid JSON.", truncated: false };
    }
    const problems = validateJson(tool.inputSchema, input);
    if (problems.length > 0) {
      return { status: "invalid", content: `Error: invalid tool arguments:\n- ${problems.join("\n- ")}`, truncated: false };
    }
    const validInput = input as JsonObject;

    const timeoutMs = tool.timeoutMs ?? limits.defaultToolTimeoutMs;
    const toolController = new AbortController();
    let timedOut = false;
    const onRunAbort = () => toolController.abort(controller.signal.reason);
    controller.signal.addEventListener("abort", onRunAbort, { once: true });
    const execution: ToolExecution<TContext> = {
      runId,
      toolCallId: call.id,
      turn: turns,
      signal: toolController.signal,
      context: options.context,
      scope,
    };

    try {
      if (tool.authorize) {
        const decision = await decide(`tool ${tool.name}`, () => tool.authorize!(validInput, execution));
        if (decision.behavior === "deny") return { status: "denied", content: `Error: permission denied: ${decision.reason}`, truncated: false };
      }
      const decision = await decide(`policy ${options.policy.name}`, () =>
        options.policy.decide({ tool, input: validInput, execution }),
      );
      if (decision.behavior === "deny") return { status: "denied", content: `Error: permission denied: ${decision.reason}`, truncated: false };

      const timer = setTimeout(() => {
        timedOut = true;
        toolController.abort(new Error(`tool exceeded ${timeoutMs}ms`));
      }, timeoutMs);
      let output: ToolOutput;
      try {
        output = await raceAbort(Promise.resolve().then(() => tool.execute(validInput, execution)), toolController.signal);
      } finally {
        clearTimeout(timer);
      }
      if (typeof output !== "object" || output === null || typeof output.content !== "string") {
        return { status: "failed", content: "Error: tool returned an invalid result.", truncated: false };
      }
      const limited = truncate(output.content, tool.maxResultChars ?? limits.defaultMaxToolResultChars);
      return { status: output.isError ? "failed" : "succeeded", ...limited };
    } catch (error) {
      if (controller.signal.aborted) {
        return { status: "cancelled", content: "Error: tool call was cancelled because the run stopped.", truncated: false };
      }
      if (timedOut) {
        const sideEffects = tool.effect === "read" ? "" : " Its side effects are unknown; verify the current state before retrying.";
        return { status: "timed_out", content: `Error: tool timed out after ${timeoutMs}ms.${sideEffects}`, truncated: false };
      }
      return { status: "failed", content: `Error: ${errorMessage(error)}`, truncated: false };
    } finally {
      controller.signal.removeEventListener("abort", onRunAbort);
    }
  }

  try {
    yield { type: "run_started", runId, agentId: definition.id, tools: [...exposed.keys()] };
    trace({
      type: "run_started",
      runId,
      ...(options.parentRunId ? { parentRunId: options.parentRunId } : {}),
      depth: options.depth ?? 0,
      agentId: definition.id,
      agentVersion: definition.version,
      ...traceSetup(),
      input: options.input,
      historyMessages: taskIndex - conversationStart,
      ...(resumed && options.session?.previous ? { resumedFromRunId: options.session.previous.runId } : {}),
      tools: [...exposed.keys()],
      limits,
    });

    while (true) {
      if (controller.signal.aborted) return yield* finish(stopCause ?? "cancelled");
      if (turns >= limits.maxTurns) return yield* concludeAtLimit("max_turns");
      if (inputTokens + outputTokens >= limits.maxTokens) return yield* finish("max_tokens");
      turns += 1;

      const budget = options.contextBudget;
      if (budget && (budget.summarizeAtChars || tokens)) {
        const from = summary?.coveredTo ?? conversationStart;
        const active = evidence.view(messages);
        const uncovered = messages.slice(from);
        const currentView = sentPrefix ? [...sentPrefix.view, ...messages.slice(sentPrefix.through)] : messages;
        const overTokens = tokens && meter && currentView.reduce((total, item) => total + meter.size(item), meter.overhead) > tokens.summarizeAt;
        const overChars = budget.summarizeAtChars && charsOf(uncovered) > budget.summarizeAtChars;
        let boundary = overTokens && tokens && meter ? summaryBoundary(active, from, tokens.keepRecent, meter.size)
          : summaryBoundary(active, from, budget.keepRecentChars ?? Math.floor((budget.summarizeAtChars ?? budget.maxChars) / 4));
        const oversizedResume = turns === 1 && resumed && (overTokens || overChars);
        if (oversizedResume && boundary === from) boundary = taskIndex;
        if ((overTokens || overChars) && boundary > from && await options.control?.allowAuxiliaryCall() !== false) {
          const covered = active.slice(from, boundary);
          const summaryModel = options.lightModel ?? options.model;
          const callTrace = modelTrace({ type: "model_call", runId, turn: turns, purpose: "summary", ...(summaryModel.model ? { model: summaryModel.model } : {}), messagesSent: covered.length, charsSent: charsOf(covered) });
          try {
            const { text, response } = await summarizeTranscript(
              summaryModel,
              summary?.text,
              covered,
              budget.maxSummaryChars ?? 8_000,
              budget.maxChars,
              controller.signal,
              callTrace.observer,
              tokens,
            );
            // Summarizing spends from the same run budget; it never resets turns, time or usage.
            if (response.usage) scope.addUsage(response.usage);
            if (inputTokens + outputTokens >= limits.maxTokens) {
              callTrace.record({ content: text, ...(response.usage ? { usage: response.usage } : {}) });
              return yield* finish("max_tokens");
            }
            callTrace.record({ ...(response.model ? { model: response.model } : {}), content: text, ...(response.usage ? { usage: response.usage } : {}) });
            summary = { text, coveredTo: boundary };
            sentPrefix = undefined;
            statuses.clear();
            yield { type: "context_summarized", runId, turn: turns, summarizedMessages: boundary - from, summaryChars: text.length };
          } catch (error) {
            callTrace.record(modelFailure(error));
            if (controller.signal.aborted) return yield* finish(stopCause ?? "cancelled");
            yield { type: "context_summarized", runId, turn: turns, summarizedMessages: 0, summaryChars: 0, error: errorMessage(error, 200) };
          }
        }
        if (oversizedResume && !summary) {
          sentPrefix = { view: [...messages.slice(0, conversationStart), ...(options.history ?? []), task], through: messages.length };
        }
      }

      const { requestMessages: view, ...contextTrace } = buildRequest();
      const { compaction } = contextTrace;
      yield { type: "model_request", runId, turn: turns, ...(compaction ? { compaction } : {}) };

      if (controller.signal.aborted) return yield* finish(stopCause ?? "cancelled");
      const update = options.control ? await options.control.beforeTurn() : undefined;
      if (controller.signal.aborted || update === null) return yield* finish(stopCause ?? "cancelled");
      if (update?.userMessages?.length) {
        for (const content of update.userMessages) {
          const message: Message = { role: "user", content };
          messages.push(message);
          view.push(message);
        }
        sentPrefix = { view, through: messages.length };
      }
      let requestMessages = update?.instruction
        ? [{ role: "system" as const, content: update.instruction }, ...view] : view;

      const turn = turns;
      let streamed = false;
      const onTextDelta = (text: string) => {
        if (text) streamed = true;
        if (text !== "") emit({ type: "model_delta", runId, turn, text });
      };
      const traceAttempt = (retry?: ReturnType<typeof compactMessages>) => modelTrace({ type: "model_call", runId, turn, purpose: "turn",
        ...(options.model.model ? { model: options.model.model } : {}), messagesSent: requestMessages.length, charsSent: charsOf(requestMessages),
        ...(meter && { estimatedInputTokens: requestMessages.reduce((sum, item) => sum + meter.size(item), meter.overhead) }),
        ...(retry ? { contextRetry: true, compaction: { omittedToolOutputs: retry.omittedToolOutputs, droppedMessages: retry.droppedMessages } } : contextTrace) });
      let callTrace = traceAttempt();
      let response: ModelResponse;
      for (let attempt = 0; ; attempt++) {
        try {
          response = yield* waitFor(
            raceAbort(options.model.generate({ messages: requestMessages, tools: toolSpecs }, controller.signal, { ...callTrace.observer, onTextDelta }), controller.signal),
          );
          break;
        } catch (error) {
          callTrace.record(modelFailure(error));
          if (controller.signal.aborted) return yield* finish(stopCause ?? "cancelled");
          if (attempt || streamed || !budget || update?.instruction || !contextRejected(error)) return yield* finish("model_error", { error: errorMessage(error) });
          const size = charsOf(requestMessages);
          const retry = compactMessages(requestMessages, { maxChars: Math.max(1, Math.floor(size / 2)), keepRecentToolResults: 0 }, requestMessages.includes(task) ? task : tail);
          if (charsOf(retry.messages) >= size || await options.control?.allowAuxiliaryCall() === false) return yield* finish("model_error", { error: errorMessage(error) });
          if (controller.signal.aborted) return yield* finish(stopCause ?? "cancelled");
          requestMessages = retry.messages;
          sentPrefix = { view: requestMessages, through: messages.length };
          callTrace = traceAttempt(retry);
        }
      }
      callTrace.record({
        ...(response.model ? { model: response.model } : {}),
        content: response.content,
        toolCalls: response.toolCalls,
        finishReason: response.finishReason,
        ...(response.usage ? { usage: response.usage } : {}),
      });

      previousTurnUsage = response.usage;
      if (response.usage) meter?.calibrate(requestMessages, response.usage.inputTokens);
      if (response.usage) countUsage(response.usage);
      const problem = protocolProblem(response);
      if (problem) return yield* finish("protocol_error", { error: problem });

      const reply: Message = {
        role: "assistant",
        content: response.content,
        toolCalls: [...response.toolCalls],
        ...(response.providerItems?.length ? { providerItems: response.providerItems } : {}),
      };
      messages.push(reply);
      yield {
        type: "model_response",
        runId,
        turn: turns,
        content: response.content,
        toolCalls: response.toolCalls.map((call) => ({ id: call.id, name: call.name })),
        finishReason: response.finishReason,
        ...(response.usage ? { usage: response.usage } : {}),
      };

      if (response.toolCalls.length === 0) {
        const status = response.finishReason === "stop" ? "completed" : "incomplete";
        if (status === "completed" && signature && options.session && !controller.signal.aborted) {
          const view = [...requestMessages.slice(conversationStart), reply];
          const statusPositions = view.flatMap((message, index) => statuses.has(message) ? [index] : []);
          options.session.capture({ signature, runId, messages: view, statusPositions, lastRef: refOffset + messages.length });
        }
        return yield* finish(status, { finalText: response.content, finishReason: response.finishReason });
      }

      const calls = response.toolCalls;
      let index = 0;
      while (index < calls.length) {
        if (controller.signal.aborted) {
          closeUnanswered(calls.slice(index), "the run stopped");
          return yield* finish(stopCause ?? "cancelled");
        }
        if (toolCallCount >= limits.maxToolCalls) {
          closeUnanswered(calls.slice(index), "the tool call limit was reached");
          return yield* concludeAtLimit("max_tool_calls");
        }

        // Consecutive concurrency-safe calls form one batch; any other call runs alone, preserving order around it.
        let end = index + 1;
        if (exposed.get(calls[index]!.name)?.concurrencySafe === true) {
          const capacity = Math.min(limits.maxParallelToolCalls, limits.maxToolCalls - toolCallCount);
          while (end < calls.length && end - index < capacity && exposed.get(calls[end]!.name)?.concurrencySafe === true) end += 1;
        }
        const batch = calls.slice(index, end);
        toolCallCount += batch.length;
        for (const call of batch) yield { type: "tool_started", runId, toolCallId: call.id, name: call.name };
        const outcomes = yield* waitFor(
          Promise.all(
            batch.map(async (call) => {
              const startedAt = performance.now();
              const result = await executeToolCall(call);
              return { call, result, durationMs: Math.round(performance.now() - startedAt) };
            }),
          ),
        );
        index = end;

        let stop: { status: RunStatus; error?: string; reason: string } | undefined;
        for (const { call, result, durationMs } of outcomes) {
          messages.push({ role: "tool", toolCallId: call.id, content: result.content });
          evidence.record(refOffset + messages.length, messages[messages.length - 1]!, call.name);
          trace({
            type: "tool_call",
            runId,
            turn,
            toolCallId: call.id,
            name: call.name,
            arguments: call.arguments,
            status: result.status,
            output: result.content,
            truncated: result.truncated,
            durationMs,
          });
          yield {
            type: "tool_finished",
            runId,
            toolCallId: call.id,
            name: call.name,
            status: result.status,
            truncated: result.truncated,
            durationMs,
            ...(result.status === "succeeded" ? {} : { error: errorMessage(result.content, 300) }),
          };
          if (result.status === "cancelled") stop ??= { status: stopCause ?? "cancelled", reason: "the run stopped" };
          if (FAILURE_STATUSES.has(result.status)) {
            const fingerprint = callFingerprint(call);
            const failures = (failureCounts.get(fingerprint) ?? 0) + 1;
            failureCounts.set(fingerprint, failures);
            if (failures >= limits.maxRepeatedFailures) {
              stop ??= {
                status: "no_progress",
                error: `tool ${quoteName(call.name)} failed ${failures} times with identical arguments`,
                reason: "the run stopped after repeated identical failures",
              };
            }
          }
        }
        if (stop) {
          closeUnanswered(calls.slice(index), stop.reason);
          return yield* finish(stop.status, stop.error ? { error: stop.error } : {});
        }
      }
    }
  } finally {
    clearTimeout(deadline);
    options.signal?.removeEventListener("abort", onExternalAbort);
    // Signals tools that outlived their timeout, or a consumer that stopped iterating early.
    controller.abort(new Error("run finished"));
  }
}

export async function runToCompletion<TContext>(
  options: RunOptions<TContext>,
  onEvent?: (event: AgentEvent) => void,
): Promise<RunResult> {
  const iterator = runAgent(options);
  while (true) {
    const step = await iterator.next();
    if (step.done) return step.value;
    onEvent?.(step.value);
  }
}
