import type { Message } from "../core/types.ts";
import { CONVERSATION_ID_PATTERN, resolveHistoryLimits, type ChatTurn, type HistoryLimits } from "./conversations/store.ts";
import { RunRequestError } from "./runs.ts";

export class RequestValidationError extends RunRequestError {
  constructor(message: string) {
    super(400, message);
    this.name = "RequestValidationError";
  }
}

export type ParsedAgentRun<Kind extends string = string> = {
  kind: Kind;
  input: string;
  history: ChatTurn[];
  maxTokens?: number;
  conversationId?: string;
};

export function parseAgentRunBody<Kind extends string>(body: unknown, options: {
  readonly agents: readonly Kind[];
  readonly defaultAgent: Kind;
  readonly maxInputChars?: number;
  readonly historyLimits?: Partial<HistoryLimits>;
}): ParsedAgentRun<Kind> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new RequestValidationError("Body must be a JSON object.");
  const record = body as Record<string, unknown>;
  const kind = record.agent ?? options.defaultAgent;
  if (!options.agents.includes(kind as Kind)) throw new RequestValidationError(`agent must be one of ${options.agents.join(", ")}.`);
  const input = typeof record.input === "string" ? record.input.trim() : "";
  if (!input) throw new RequestValidationError("input is required.");
  if (options.maxInputChars !== undefined && input.length > options.maxInputChars) throw new RequestValidationError(`input exceeds ${options.maxInputChars} characters.`);
  const limits = resolveHistoryLimits(options.historyLimits);
  const rawHistory = record.history ?? [];
  if (!Array.isArray(rawHistory) || rawHistory.length > limits.maxMessages) {
    throw new RequestValidationError(`history must be an array of at most ${limits.maxMessages} messages.`);
  }
  let chars = 0;
  const history = rawHistory.map((item): ChatTurn => {
    const turn = item as Record<string, unknown> | null;
    if (!turn || (turn.role !== "user" && turn.role !== "assistant") || typeof turn.content !== "string") {
      throw new RequestValidationError("history items must be {role: 'user' | 'assistant', content: string}.");
    }
    chars += turn.content.length;
    return { role: turn.role, content: turn.content };
  });
  if (chars > limits.maxChars) throw new RequestValidationError(`history exceeds ${limits.maxChars} characters.`);
  const maxTokens = record.maxTokens;
  if (maxTokens !== undefined && !(Number.isSafeInteger(maxTokens) && (maxTokens as number) > 0)) {
    throw new RequestValidationError("maxTokens must be a positive integer.");
  }
  const conversationId = record.conversationId;
  if (conversationId !== undefined && !(typeof conversationId === "string" && CONVERSATION_ID_PATTERN.test(conversationId))) {
    throw new RequestValidationError("conversationId must be 8-64 letters, digits or dashes.");
  }
  return {
    kind: kind as Kind, input, history,
    ...(maxTokens !== undefined ? { maxTokens: maxTokens as number } : {}),
    ...(conversationId !== undefined ? { conversationId: conversationId as string } : {}),
  };
}

export function conversationMessages(history: readonly ChatTurn[] = []): Message[] {
  return history.map((turn) =>
    turn.role === "user" ? { role: "user", content: turn.content } : { role: "assistant", content: turn.content, toolCalls: [] },
  );
}