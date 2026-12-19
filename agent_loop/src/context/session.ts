import { createHash } from "node:crypto";
import type { Message } from "../core/types.ts";
import { messageChars, type ContextBudget } from "./compact.ts";

export type SessionCheckpoint = {
  readonly signature: string;
  readonly runId: string;
  readonly messages: readonly Message[];
  readonly statusPositions?: readonly number[];
  readonly lastRef?: number;
};

export type WorkingSession = {
  readonly scope: string;
  readonly resumedInput?: string;
  readonly previous?: SessionCheckpoint;
  readonly capture: (checkpoint: SessionCheckpoint) => void;
};

export function sessionSignature(scope: string, configuration: unknown): string {
  return createHash("sha256").update(JSON.stringify([1, scope, configuration])).digest("hex");
}

export function resumeSession(previous: SessionCheckpoint | undefined, signature: string, current: readonly Message[], budget?: ContextBudget): readonly Message[] | undefined {
  if (!previous || previous.signature !== signature || !Array.isArray(previous.messages)) return;
  const history: readonly Message[] = previous.messages;
  if (previous.lastRef !== undefined && (!Number.isSafeInteger(previous.lastRef) || previous.lastRef < 0)) return;
  if (previous.statusPositions !== undefined && (!Array.isArray(previous.statusPositions) || previous.statusPositions.some(index => !Number.isSafeInteger(index) || index < 1 || history[index]?.role !== "user" || history[index + 1]?.role !== "assistant"))) return;
  const last = history.at(-1);
  if (history[0]?.role !== "user" || last?.role !== "assistant" || last.toolCalls?.length !== 0) return;
  const pending: string[] = [];
  for (const message of history) {
    if (typeof message?.content !== "string") return;
    if (message.role === "tool") {
      if (!pending.length || pending.shift() !== message.toolCallId) return;
    } else {
      if (pending.length) return;
      if (message.role === "assistant") {
        if (!Array.isArray(message.toolCalls) || message.toolCalls.some(call => typeof call?.id !== "string" || typeof call.name !== "string" || typeof call.arguments !== "string")) return;
        if (message.providerItems !== undefined && !Array.isArray(message.providerItems)) return;
        pending.push(...message.toolCalls.map(call => call.id));
      } else if (message.role !== "user") return;
    }
  }
  if (budget) {
    const chars = [...current, ...history].reduce((total, message) => total + messageChars(message), 0);
    if (chars > budget.maxChars || (budget.summarizeAtChars && chars > budget.summarizeAtChars)) return;
  }
  return history;
}