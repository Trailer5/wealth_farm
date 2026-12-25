import type { Message } from "../core/types.ts";

export type ContextBudget = {
  readonly tokens?: {
    readonly count: (text: string) => number;
    readonly max: number;
    readonly summarizeAt: number;
    readonly keepRecent: number;
    readonly maxSummary: number;
  };
  // Characters are a provider-independent proxy for tokens.
  readonly maxChars: number;
  readonly keepRecentToolResults?: number;
  // When set, older steps are replaced by a model-written summary once the unsummarized part exceeds this size.
  readonly summarizeAtChars?: number;
  readonly keepRecentChars?: number;
  readonly maxSummaryChars?: number;
};

export type CompactionResult = {
  readonly messages: Message[];
  readonly omittedToolOutputs: number;
  readonly droppedMessages: number;
  readonly overBudgetChars?: number;
  readonly overBudgetTokens?: number;
};

export const DEFAULT_CONTEXT_BUDGET: ContextBudget = Object.freeze({
  maxChars: 400_000,
  keepRecentToolResults: 6,
  summarizeAtChars: 200_000,
  keepRecentChars: 60_000,
  maxSummaryChars: 12_000,
});

export const OMITTED_TOOL_OUTPUT = "[earlier tool output omitted to fit the context budget]";

export function assertContextBudget(budget: ContextBudget): void {
  const tokens = budget.tokens;
  if (tokens && (typeof tokens.count !== "function" || ![tokens.max, tokens.summarizeAt, tokens.keepRecent, tokens.maxSummary].every(value => Number.isSafeInteger(value) && value > 0)
    || tokens.keepRecent + tokens.maxSummary >= tokens.summarizeAt || tokens.summarizeAt >= tokens.max)) {
    throw new TypeError("Invalid token context budget");
  }
  if (!(Number.isInteger(budget.maxChars) && budget.maxChars > 0)) throw new TypeError("context maxChars must be a positive integer");
  const keep = budget.keepRecentToolResults;
  if (keep !== undefined && !(Number.isInteger(keep) && keep >= 0)) {
    throw new TypeError("context keepRecentToolResults must be a non-negative integer");
  }
  for (const key of ["summarizeAtChars", "keepRecentChars", "maxSummaryChars"] as const) {
    const value = budget[key];
    if (value !== undefined && !(Number.isInteger(value) && value > 0)) throw new TypeError(`context ${key} must be a positive integer`);
  }
  if (budget.summarizeAtChars !== undefined && (budget.keepRecentChars ?? 0) >= budget.summarizeAtChars) {
    throw new TypeError("context keepRecentChars must be smaller than summarizeAtChars");
  }
}

export function messageChars(message: Message): number {
  if (message.role !== "assistant") return message.content.length;
  const items = message.providerItems ? JSON.stringify(message.providerItems).length : 0;
  return message.toolCalls.reduce((sum, call) => sum + call.name.length + call.arguments.length, message.content.length + items);
}

export function tokenMeter(tokens: NonNullable<ContextBudget["tokens"]>, tools: readonly unknown[]) {
  const cache = new WeakMap<Message, number>();
  const overhead = tools.length ? tokens.count(JSON.stringify(tools)) : 0;
  let scale = 1;
  function raw(message: Message) {
    const cached = cache.get(message);
    if (cached !== undefined) return cached;
    const size = 4 + tokens.count(message.content) + (message.role === "assistant"
      ? tokens.count(JSON.stringify(message.toolCalls)) + (message.providerItems ? tokens.count(JSON.stringify(message.providerItems)) : 0)
      : message.role === "tool" ? tokens.count(message.toolCallId) : 0);
    cache.set(message, size);
    return size;
  }
  return {
    size: (message: Message) => Math.ceil(raw(message) * scale),
    overhead,
    calibrate(sent: readonly Message[], actual: number) {
      const estimate = sent.reduce((sum, item) => sum + raw(item), 0);
      if (actual > 0 && estimate) scale = Math.max(1, (actual - overhead) / estimate);
    },
  };
}

export function compactMessages(messages: readonly Message[], budget: ContextBudget, currentTask?: Message, meter = budget.tokens && tokenMeter(budget.tokens, [])): CompactionResult {
  assertContextBudget(budget);
  const first = trimMessages(messages, budget.maxChars, budget.keepRecentToolResults ?? 4, messageChars, currentTask);
  if (!budget.tokens || !meter) return first;
  const second = trimMessages(first.messages, budget.tokens.max - meter.overhead, budget.keepRecentToolResults ?? 4, meter.size, currentTask);
  const excess = second.messages.reduce((sum, item) => sum + messageChars(item), 0) - budget.maxChars;
  return { messages: second.messages, omittedToolOutputs: first.omittedToolOutputs + second.omittedToolOutputs,
    droppedMessages: first.droppedMessages + second.droppedMessages, ...(excess > 0 && { overBudgetChars: excess }),
    ...(second.overBudgetChars && { overBudgetTokens: second.overBudgetChars }) };
}

function trimMessages(messages: readonly Message[], max: number, keep: number, measure: (item: Message) => number, currentTask?: Message): CompactionResult {
  const result = [...messages];
  let total = result.reduce((sum, message) => sum + measure(message), 0);
  if (total <= max) return { messages: result, omittedToolOutputs: 0, droppedMessages: 0 };

  let omittedToolOutputs = 0;
  const toolIndexes = result.flatMap((message, index) => (message.role === "tool" ? [index] : []));
  for (const index of toolIndexes.slice(0, Math.max(0, toolIndexes.length - keep))) {
    if (total <= max) break;
    const message = result[index];
    if (message?.role !== "tool" || message.content.length <= OMITTED_TOOL_OUTPUT.length) continue;
    const replacement = { ...message, content: OMITTED_TOOL_OUTPUT };
    const saved = measure(message) - measure(replacement);
    if (saved <= 0) continue;
    total -= saved;
    result[index] = replacement;
    omittedToolOutputs += 1;
  }

  const conversationStart = result.findIndex((message) => message.role !== "system");
  if (conversationStart === -1) return { messages: result, omittedToolOutputs, droppedMessages: 0 };
  const head = result.slice(0, conversationStart);
  let body = result.slice(conversationStart);
  let droppedMessages = 0;
  while (total > max) {
    const nextTurn = body.findIndex((message, index) => index > 0 && message.role === "user");
    if (nextTurn === -1 || (currentTask && body.slice(0, nextTurn).includes(currentTask))) break;
    for (const message of body.slice(0, nextTurn)) total -= measure(message);
    droppedMessages += nextTurn;
    body = body.slice(nextTurn);
  }
  return { messages: [...head, ...body], omittedToolOutputs, droppedMessages,
    ...(total > max ? { overBudgetChars: total - max } : {}) };
}
