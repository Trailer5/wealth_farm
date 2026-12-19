import type { JsonObject, Usage } from "../core/types.ts";
import type { AgentEvent, TraceSink } from "../core/loop.ts";
import type { ContextBudget } from "../context/compact.ts";
import type { PermissionDecision, ToolPolicy } from "../policy/policy.ts";
import type { ModelAdapter } from "../providers/model.ts";
import type { ToolRegistry } from "./registry.ts";
import type { JsonSchema } from "./schema.ts";

export type ToolEffect = "read" | "write" | "external";

// What the current run may hand to nested work: never more tools, policy or budget than the run itself has.
export type RunScope<TContext> = {
  readonly depth: number;
  readonly model: ModelAdapter;
  // For delegated sub-agents; falls back to model.
  readonly lightModel?: ModelAdapter;
  readonly tools: ToolRegistry<TContext>;
  readonly exposedTools: readonly string[];
  readonly policy: ToolPolicy<TContext>;
  readonly contextBudget?: ContextBudget;
  workingContext?(input: JsonObject): string;
  // Epoch milliseconds when the run times out.
  readonly deadline: number;
  // Takes up to `requested` tool calls from the run's remaining budget; returns how many were granted.
  reserveToolCalls(requested: number): number;
  releaseToolCalls(unused: number): void;
  addUsage(usage: Usage): void;
  // Tokens the run may still spend, including usage already reported by nested work.
  remainingTokens(): number;
  // Surfaces progress of nested work in the parent's event stream.
  forward?(toolCallId: string, event: AgentEvent): void;
  // Diagnostics sink of the run, passed on to nested runs.
  readonly trace?: TraceSink;
};

export type ToolExecution<TContext> = {
  readonly runId: string;
  readonly toolCallId: string;
  readonly turn?: number;
  readonly signal: AbortSignal;
  // Trusted host context (identity handles, scopes); never shown to the model.
  readonly context: TContext;
  readonly scope?: RunScope<TContext>;
};

export type ToolOutput = {
  readonly content: string;
  readonly isError?: boolean;
};

export type ToolDefinition<TContext = unknown> = {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchema;
  readonly effect: ToolEffect;
  // True only when calls neither conflict with each other nor depend on order; such calls may run in parallel.
  readonly concurrencySafe?: boolean;
  readonly timeoutMs?: number;
  readonly maxResultChars?: number;
  authorize?(input: JsonObject, execution: ToolExecution<TContext>): PermissionDecision | Promise<PermissionDecision>;
  execute(input: JsonObject, execution: ToolExecution<TContext>): ToolOutput | Promise<ToolOutput>;
};
