import { BaseAgent } from "../agents/base-agent.ts";
import { DEFAULT_CONTEXT_BUDGET, type ContextBudget } from "../context/compact.ts";
import { runAgent, type RunLimits } from "../core/loop.ts";
import { effectPolicy } from "../policy/policy.ts";
import type { ModelAdapter } from "../providers/model.ts";
import { ToolRegistry } from "../tools/registry.ts";
import { resolveHistoryLimits } from "./conversations/store.ts";
import type { ExecuteHostedRunOptions } from "./execute.ts";
import { conversationMessages, parseAgentRunBody } from "./request.ts";

export type ChatRunnerOptions = Pick<ExecuteHostedRunOptions, "historyLimits" | "maxStoredAnswerChars"> & {
  readonly model: ModelAdapter;
  readonly lightModel?: ModelAdapter;
  readonly contextBudget?: ContextBudget | null;
  readonly instructions?: readonly string[];
  readonly limits?: Partial<RunLimits>;
  readonly openTrace?: ExecuteHostedRunOptions["openTrace"];
};

export function createChatRunner(options: ChatRunnerOptions): Omit<ExecuteHostedRunOptions, "signal" | "conversations"> {
  const agent = new class extends BaseAgent {
    protected define() {
      return { id: "chat", version: "1", description: "General assistant", instructions: options.instructions ?? ["Answer the user directly."], toolNames: [] };
    }
  }();
  const tools = new ToolRegistry();
  const contextBudget = options.contextBudget === null ? undefined : options.contextBudget ?? DEFAULT_CONTEXT_BUDGET;
  const historyLimits = options.historyLimits && resolveHistoryLimits(options.historyLimits);
  return {
    openTrace: options.openTrace,
    historyLimits,
    maxStoredAnswerChars: options.maxStoredAnswerChars,
    async prepare(request) {
      const { kind, input, history, conversationId, maxTokens } = parseAgentRunBody(request, { agents: ["chat"], defaultAgent: "chat", historyLimits });
      return {
        agent: kind, input, history, conversationId, userId: String(request.userId),
        async start({ runId, history, signal, trace }) {
          return {
            events: runAgent({
              agent, model: options.model, lightModel: options.lightModel, contextBudget, answerOnLimit: true,
              tools, context: {}, allowedTools: [], policy: effectPolicy([]), runId, signal, input,
              history: conversationMessages(history), trace: trace && ((record) => trace.write(record)),
              limits: { ...options.limits, ...(maxTokens === undefined ? {} : { maxTokens: Math.min(maxTokens, options.limits?.maxTokens ?? maxTokens) }) },
            }),
            async finish() { return []; },
          };
        },
      };
    },
  };
}