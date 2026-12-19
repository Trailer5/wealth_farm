import { randomUUID } from "node:crypto";
import type { SessionCheckpoint, WorkingSession } from "../context/session.ts";
import {
  ConversationError, conversationTitle, resolveHistoryLimits, resolveStoredAnswerLimit, selectHistory, STALE_CLAIM_MS, storedAnswer,
  type ChatTurn, type ConversationArtifact, type ConversationStore, type HistoryLimits,
} from "./conversations/store.ts";
import { RunRequestError, runStream, type HostedRun, type RunStreamLine } from "./runs.ts";
import { runTerminalTrace, type RunTraceOrigin } from "./trace.ts";

export type RunTrace = { write(record: object): void; close(): void };
export type RunnerErrorLine = { readonly kind: "error"; readonly status: number; readonly error: string };
export type HostedRunnerLine = RunStreamLine | RunnerErrorLine;
type ResultLine = Extract<RunStreamLine, { kind: "result" }>;
type RunConversations = Pick<ConversationStore, "claim" | "renew" | "complete" | "release">;

export type PreparedHostedRun = {
  readonly agent: string;
  readonly userId: string;
  readonly input: string;
  readonly history?: readonly ChatTurn[];
  readonly conversationId?: string;
  readonly conversationTitle?: string;
  readonly traceFields?: Readonly<Record<string, unknown>>;
  readonly origin?: RunTraceOrigin;
  readonly sessionScope?: string;
  readonly expectedRunId?: string;
  start(context: { readonly runId: string; readonly signal: AbortSignal; readonly history: readonly ChatTurn[]; readonly trace?: RunTrace; readonly session?: WorkingSession }): Promise<HostedRun>;
};

export type ExecuteHostedRunOptions = {
  readonly signal: AbortSignal;
  readonly conversations?: RunConversations;
  readonly historyLimits?: Partial<HistoryLimits>;
  readonly maxStoredAnswerChars?: number;
  prepare(request: Record<string, unknown>): Promise<PreparedHostedRun>;
  openTrace?(runId: string): RunTrace | undefined;
  onError?(error: unknown, context: string): void;
};

type Claim = { conversationId: string; userId: string; input: string; title?: string; first: boolean; startedAt: Date; checkpoint?: SessionCheckpoint };

function isDelta(line: HostedRunnerLine): boolean {
  if (line.kind !== "event") return false;
  const event = line.event.type === "subagent_event" ? line.event.event : line.event;
  return event.type === "model_delta";
}

async function saveExchange(store: RunConversations, claim: Claim, runId: string, result: ResultLine | undefined, artifacts: readonly ConversationArtifact[], maxStoredAnswerChars?: number): Promise<void> {
  const { conversationId, userId } = claim;
  if (!result) return store.release({ conversationId, userId, runId });
  await store.complete({
    conversationId, userId, runId, input: claim.input, answer: storedAnswer(result.finalText, maxStoredAnswerChars),
    ...(claim.checkpoint && result.status === "completed" ? { checkpoint: claim.checkpoint } : {}),
    ...(claim.first ? { title: conversationTitle(claim.title ?? claim.input) } : {}),
    run: {
      runId, status: result.status, startedAt: claim.startedAt, finishedAt: new Date(),
      ...(result.turns !== undefined ? { turns: result.turns } : {}),
      ...(result.toolCalls !== undefined ? { toolCalls: result.toolCalls } : {}),
      ...(result.usage ?? {}),
      ...(result.error ? { error: result.error } : {}),
      artifacts,
    },
  });
}

export async function* executeHostedRun(request: unknown, options: ExecuteHostedRunOptions): AsyncGenerator<HostedRunnerLine> {
  const requested = (request as { runId?: unknown } | null)?.runId;
  const runId = typeof requested === "string" && /^[A-Za-z0-9-]{8,64}$/.test(requested) ? requested : randomUUID();
  const trace = options.openTrace?.(runId);
  const onError = (error: unknown, context: string) => {
    trace?.write({ type: "error", at: new Date().toISOString(), context, error: error instanceof Error ? (error.stack ?? error.message) : String(error) });
    options.onError?.(error, context);
  };
  let claim: Claim | undefined;
  let renewTimer: ReturnType<typeof setInterval> | undefined;
  const artifacts: ConversationArtifact[] = [];
  let result: ResultLine | undefined;
  const output = (line: HostedRunnerLine): HostedRunnerLine => {
    if (!isDelta(line)) trace?.write({ type: "output", at: new Date().toISOString(), line });
    if (line.kind === "result" || line.kind === "error") trace?.write(runTerminalTrace(line));
    if (line.kind === "artifact") {
      artifacts.push({ name: line.name, mediaType: line.mediaType, summary: line.summary, truncated: line.truncated, chars: line.content.length });
    } else if (line.kind === "result") {
      result = line;
    }
    return line;
  };
  try {
    let run: HostedRun;
    try {
      if (typeof request !== "object" || request === null || Array.isArray(request)) throw new RunRequestError(400, "request must be a JSON object");
      const record = request as Record<string, unknown>;
      const prepared = await options.prepare(record);
      const { agent, userId, input, conversationId } = prepared;
      let history = prepared.history ?? [];
      let session: WorkingSession | undefined;
      let omittedExchanges = 0;
      if (conversationId !== undefined) {
        if (record.history !== undefined) throw new RunRequestError(400, "send either history or conversationId, not both");
        const store = options.conversations;
        if (!store) throw new RunRequestError(400, "conversationId requires conversation storage; send history for a stateless run");
        const historyLimits = resolveHistoryLimits(options.historyLimits);
        resolveStoredAnswerLimit(options.maxStoredAnswerChars);
        const startedAt = new Date();
        let messages;
        try {
          const saved = await store.claim({ conversationId, userId, agent, runId, now: startedAt,
            ...(prepared.sessionScope ? { sessionScope: prepared.sessionScope } : {}),
            ...(prepared.expectedRunId ? { expectedRunId: prepared.expectedRunId } : {}),
          });
          messages = saved.messages;
          if (prepared.sessionScope) {
            session = {
              scope: JSON.stringify([conversationId, userId, agent, prepared.sessionScope]),
              ...(saved.checkpoint ? { previous: saved.checkpoint } : {}),
              capture(value) { if (claim) claim.checkpoint = value; },
            };
          }
        } catch (error) {
          if (error instanceof ConversationError) throw new RunRequestError(error.status, error.message);
          throw error;
        }
        claim = { conversationId, userId, input, title: prepared.conversationTitle, first: messages.length === 0, startedAt };
        if (store.renew) {
          let renewing = false;
          renewTimer = setInterval(async () => {
            if (renewing) return;
            renewing = true;
            try {
              await store.renew?.({ conversationId, userId, runId, now: new Date() });
            } catch (error) {
              onError(error, "renew conversation");
            } finally {
              renewing = false;
            }
          }, Math.floor(STALE_CLAIM_MS / 3));
          renewTimer.unref();
        }
        ({ history, omittedExchanges } = selectHistory(messages, historyLimits));
      }
      trace?.write({
        ...prepared.traceFields, type: "request", origin: prepared.origin ?? "host", at: new Date().toISOString(), runId, agent, userId, input, history,
        ...(conversationId ? { conversationId } : {}),
        ...(omittedExchanges ? { omittedExchanges } : {}),
      });
      run = await prepared.start({ runId, signal: options.signal, history, trace, ...(session ? { session } : {}) });
    } catch (error) {
      if (error instanceof RunRequestError) {
        yield output({ kind: "error", status: error.status, error: error.message });
        return;
      }
      onError(error, "start run");
      yield output({ kind: "error", status: 503, error: "agent is unavailable" });
      return;
    }
    for await (const line of runStream(run, runId, { onError })) yield output(line);
  } finally {
    clearInterval(renewTimer);
    if (claim && options.conversations) await saveExchange(options.conversations, claim, runId, result, artifacts, options.maxStoredAnswerChars).catch((error) => onError(error, "save conversation"));
    trace?.close();
  }
}