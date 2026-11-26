import type { BaseAgent } from "../agents/base-agent.ts";
import { runToCompletion } from "../core/loop.ts";
import { errorMessage } from "../core/util.ts";
import type { ToolDefinition } from "../tools/tool.ts";

export const DELEGATE_TOOL_NAME = "delegate_task";

export type DelegateToolOptions = {
  // Sub-agents the model may choose from; each still only gets tools its parent run already exposes.
  readonly agents: readonly BaseAgent[];
  readonly maxDepth?: number;
  readonly maxTurns?: number;
  readonly defaultToolCalls?: number;
  // Set only when every listed agent is read-only, so parallel delegations cannot conflict.
  readonly concurrencySafe?: boolean;
  readonly timeoutMs?: number;
};

const MIN_TIME_MS = 10_000;
const DEADLINE_MARGIN_MS = 5_000;

export function createDelegateTool<TContext>(options: DelegateToolOptions): ToolDefinition<TContext> {
  const definitions = new Map(options.agents.map((agent) => [agent.getDefinition().id, agent] as const));
  if (definitions.size === 0) throw new TypeError("delegate tool needs at least one agent");
  if (definitions.size !== options.agents.length) throw new TypeError("delegate tool agents must have unique ids");
  const maxDepth = options.maxDepth ?? 1;
  const maxTurns = options.maxTurns ?? 12;
  const defaultToolCalls = options.defaultToolCalls ?? 15;
  const catalog = [...definitions.values()].map((agent) => {
    const definition = agent.getDefinition();
    return `- ${definition.id}: ${definition.description}`;
  });

  return {
    name: DELEGATE_TOOL_NAME,
    description: [
      "Hand a self-contained subtask to a sub-agent with its own fresh context and get back its final answer.",
      "Use it to keep bulky intermediate reading out of your own context. The sub-agent sees only the task text you give it.",
      "Its tool calls count against your budget. Available sub-agents:",
      ...catalog,
    ].join("\n"),
    // The delegation itself has no side effects; every tool the sub-agent calls is checked by the parent's policy.
    effect: "read",
    ...(options.concurrencySafe ? { concurrencySafe: true } : {}),
    timeoutMs: options.timeoutMs ?? 15 * 60_000,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["agent", "task"],
      properties: {
        agent: { type: "string", enum: [...definitions.keys()] },
        task: { type: "string", minLength: 1, maxLength: 8_000, description: "Complete instructions, including identifiers the sub-agent needs." },
        maxToolCalls: { type: "integer", minimum: 1, maximum: Math.max(50, defaultToolCalls) },
      },
    },
    async execute(input, execution) {
      const scope = execution.scope;
      if (!scope) return { content: "Error: delegation is unavailable outside an agent run.", isError: true };
      if (scope.depth >= maxDepth) return { content: "Error: sub-agents cannot delegate further.", isError: true };
      const agent = definitions.get(input.agent as string) as BaseAgent;
      const timeLeft = scope.deadline - Date.now() - DEADLINE_MARGIN_MS;
      if (timeLeft < MIN_TIME_MS) return { content: "Error: not enough run time left to delegate.", isError: true };

      // Never more than the parent exposes; the delegate tool itself only while depth allows nesting.
      const parentTools = new Set(scope.exposedTools);
      const allowedTools = agent.getDefinition().toolNames.filter(
        (name) => parentTools.has(name) && (name !== DELEGATE_TOOL_NAME || scope.depth + 1 < maxDepth),
      );
      const granted = scope.reserveToolCalls((input.maxToolCalls as number | undefined) ?? defaultToolCalls);
      if (granted === 0) return { content: "Error: no tool-call budget left to delegate.", isError: true };
      const tokens = scope.remainingTokens();
      if (tokens <= 0) {
        scope.releaseToolCalls(granted);
        return { content: "Error: no token budget left to delegate.", isError: true };
      }

      let used = 0;
      try {
        const result = await runToCompletion<TContext>(
          {
            agent,
            model: scope.lightModel ?? scope.model,
            ...(scope.lightModel ? { lightModel: scope.lightModel } : {}),
            tools: scope.tools,
            allowedTools,
            policy: scope.policy,
            context: execution.context,
            input: `${input.task as string}\n\n[Budget for this task: at most ${granted} tool calls and ${maxTurns} model turns. Prefer targeted searches over reading everything.]`,
            limits: { maxTurns, maxToolCalls: granted, maxDurationMs: timeLeft, maxTokens: tokens },
            ...(scope.contextBudget ? { contextBudget: scope.contextBudget } : {}),
            signal: execution.signal,
            runId: `${execution.runId}/${execution.toolCallId}`,
            parentRunId: execution.runId,
            depth: scope.depth + 1,
            answerOnLimit: true,
            ...(scope.trace ? { trace: scope.trace } : {}),
          },
          (event) => scope.forward?.(execution.toolCallId, event),
        );
        used = result.toolCalls;
        scope.addUsage(result.usage);
        // A sub-agent that ran out of budget still returns what it found; only a missing answer is a failure.
        const partial = result.status === "max_tool_calls" || result.status === "max_turns" || result.status === "incomplete";
        const usable = result.status === "completed" || (partial && result.finalText.trim() !== "");
        const summary = {
          agent: input.agent,
          status: result.status,
          turns: result.turns,
          toolCalls: result.toolCalls,
          ...(result.error ? { error: result.error } : {}),
          ...(partial && usable ? { note: "The sub-agent stopped at its budget; this answer may be incomplete." } : {}),
          answer: result.finalText,
        };
        return { content: JSON.stringify(summary, null, 1), isError: !usable };
      } catch (error) {
        return { content: `Error: sub-agent failed: ${errorMessage(error)}`, isError: true };
      } finally {
        scope.releaseToolCalls(granted - Math.min(used, granted));
      }
    },
  };
}
