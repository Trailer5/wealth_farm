import type { Message } from "../core/types.ts";

export type ContextBudget = {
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

// Never removes a tool call without its result: old outputs are replaced, then whole user turns are dropped.
export function compactMessages(messages: readonly Message[], budget: ContextBudget, currentTask?: Message): CompactionResult {
  assertContextBudget(budget);
  const result = [...messages];
  let total = result.reduce((sum, message) => sum + messageChars(message), 0);
  if (total <= budget.maxChars) return { messages: result, omittedToolOutputs: 0, droppedMessages: 0 };

  let omittedToolOutputs = 0;
  const toolIndexes = result.flatMap((message, index) => (message.role === "tool" ? [index] : []));
  const keep = budget.keepRecentToolResults ?? 4;
  for (const index of toolIndexes.slice(0, Math.max(0, toolIndexes.length - keep))) {
    if (total <= budget.maxChars) break;
    const message = result[index];
    if (message?.role !== "tool" || message.content.length <= OMITTED_TOOL_OUTPUT.length) continue;
    total -= message.content.length - OMITTED_TOOL_OUTPUT.length;
    result[index] = { ...message, content: OMITTED_TOOL_OUTPUT };
    omittedToolOutputs += 1;
  }

  const conversationStart = result.findIndex((message) => message.role !== "system");
  if (conversationStart === -1) return { messages: result, omittedToolOutputs, droppedMessages: 0 };
  const head = result.slice(0, conversationStart);
  let body = result.slice(conversationStart);
  let droppedMessages = 0;
  while (total > budget.maxChars) {
    const nextTurn = body.findIndex((message, index) => index > 0 && message.role === "user");
    if (nextTurn === -1 || (currentTask && body.slice(0, nextTurn).includes(currentTask))) break;
    for (const message of body.slice(0, nextTurn)) total -= messageChars(message);
    droppedMessages += nextTurn;
    body = body.slice(nextTurn);
  }
  return { messages: [...head, ...body], omittedToolOutputs, droppedMessages,
    ...(total > budget.maxChars ? { overBudgetChars: total - budget.maxChars } : {}) };
}
