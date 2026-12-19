import type { Usage } from "../../core/types.ts";

// Each saved conversation belongs to one user and one agent kind;
// only one run at a time may add to it.

export type ChatTurn = { readonly role: "user" | "assistant"; readonly content: string };

export const CONVERSATION_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/;
export const MAX_CONVERSATION_MESSAGES = 200;
export const MAX_STORED_ANSWER_CHARS = 50_000;
export const MAX_HISTORY_MESSAGES = 20;
export const MAX_HISTORY_CHARS = 60_000;
export const TITLE_CHARS = 80;

export type HistoryLimits = { readonly maxMessages: number; readonly maxChars: number };

export function resolveHistoryLimits(limits?: Partial<HistoryLimits>): HistoryLimits {
  const resolved = { maxMessages: limits?.maxMessages ?? MAX_HISTORY_MESSAGES, maxChars: limits?.maxChars ?? MAX_HISTORY_CHARS };
  for (const [name, value] of Object.entries(resolved)) {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`historyLimits.${name} must be a non-negative integer`);
  }
  return resolved;
}

export type ConversationMessage = {
  readonly role: "user" | "assistant";
  readonly content: string;
  readonly runId: string;
  readonly at: Date;
  // Assistant messages only: the run's final status, e.g. completed, cancelled, max_tool_calls.
  readonly status?: string;
};

export type ConversationArtifact = {
  readonly name: string;
  readonly mediaType: string;
  readonly summary: string;
  readonly truncated: boolean;
  readonly chars: number;
};

export type ConversationRun = Partial<Usage> & {
  readonly runId: string;
  readonly status: string;
  readonly startedAt: Date;
  readonly finishedAt: Date;
  readonly turns?: number;
  readonly toolCalls?: number;
  readonly error?: string;
  // Artifact contents are not stored; they can be downloaded only while the run is shown live.
  readonly artifacts: readonly ConversationArtifact[];
};

export type ConversationSummary = {
  readonly id: string;
  readonly agent: string;
  readonly title: string;
  readonly messageCount: number;
  readonly active: boolean;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};

export type ConversationDetail = ConversationSummary & {
  readonly messages: readonly ConversationMessage[];
  readonly runs: readonly ConversationRun[];
};

export class ConversationError extends Error {
  readonly status: 400 | 404 | 409;

  constructor(status: 400 | 404 | 409, message: string) {
    super(message);
    this.name = "ConversationError";
    this.status = status;
  }
}

export type ClaimRequest = { conversationId: string; userId: string; agent: string; runId: string; now: Date; sessionScope?: string; expectedRunId?: string };
export type CompleteRequest = {
  checkpoint?: import("../../context/session.ts").SessionCheckpoint;
  conversationId: string;
  userId: string;
  runId: string;
  input: string;
  answer: string;
  run: ConversationRun;
  // Set on the first exchange only.
  title?: string;
};

export type ConversationStore = {
  // Creates the conversation on first use. Throws ConversationError when it belongs to someone else (404),
  // to another agent kind (400), is full (409) or another run is still writing to it (409).
  claim(request: ClaimRequest): Promise<{ messages: readonly ConversationMessage[]; checkpoint?: import("../../context/session.ts").SessionCheckpoint }>;
  renew?(request: Omit<ClaimRequest, "agent">): Promise<void>;
  complete(request: CompleteRequest): Promise<void>;
  // Gives the conversation up without adding anything, e.g. when the run could not start.
  release(request: { conversationId: string; userId: string; runId: string }): Promise<void>;
  list(userId: string, limit: number): Promise<ConversationSummary[]>;
  get(userId: string, conversationId: string): Promise<ConversationDetail | null>;
  // Returns false when the conversation does not exist for this user; throws ConversationError(409) while a run is active.
  remove(userId: string, conversationId: string, now: Date): Promise<boolean>;
};

// A lease expires after this much time without renewal, even if a runner was killed.
export const STALE_CLAIM_MS = 35 * 60_000;

type HistoryMessage = ChatTurn & { readonly runId?: string };

// Most recent answered exchanges that fit the history limits; unanswered exchanges stay visible but are not sent to the model.
export function selectHistory(
  messages: readonly HistoryMessage[],
  limits: HistoryLimits,
): { history: ChatTurn[]; omittedExchanges: number } {
  const exchanges: [HistoryMessage, HistoryMessage][] = [];
  for (let index = 0; index + 1 < messages.length; index += 1) {
    const user = messages[index]!;
    const assistant = messages[index + 1]!;
    if (user.role === "user" && assistant.role === "assistant" && user.runId === assistant.runId) {
      if (assistant.content.trim() !== "") exchanges.push([user, assistant]);
      index += 1;
    }
  }
  const kept: ChatTurn[] = [];
  let chars = 0;
  let index = exchanges.length - 1;
  for (; index >= 0; index -= 1) {
    const [user, assistant] = exchanges[index]!;
    const size = user.content.length + assistant.content.length;
    if (kept.length + 2 > limits.maxMessages || chars + size > limits.maxChars) break;
    kept.unshift({ role: "user", content: user.content }, { role: "assistant", content: assistant.content });
    chars += size;
  }
  return { history: kept, omittedExchanges: index + 1 };
}

export function conversationTitle(input: string): string {
  const line = input.replace(/\s+/g, " ").trim();
  return line.length > TITLE_CHARS ? `${line.slice(0, TITLE_CHARS - 1)}…` : line;
}

export function resolveStoredAnswerLimit(maxChars = MAX_STORED_ANSWER_CHARS): number {
  if (!Number.isSafeInteger(maxChars) || maxChars < 1) throw new RangeError("maxStoredAnswerChars must be a positive integer");
  return maxChars;
}

export function storedAnswer(answer: string, maxChars = MAX_STORED_ANSWER_CHARS): string {
  return answer.length > maxChars ? `${answer.slice(0, maxChars)}\n\n[answer truncated for storage]` : answer;
}
