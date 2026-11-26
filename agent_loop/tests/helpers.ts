import { BaseAgent, type AgentDefinition } from "../src/agents/base-agent.ts";
import type { ModelAdapter, ModelRequest, ModelResponse } from "../src/providers/model.ts";
import type { ToolCall } from "../src/core/types.ts";

export type ScriptStep = ModelResponse | Error | ((request: ModelRequest, signal: AbortSignal) => Promise<ModelResponse>);

export class ScriptedModel implements ModelAdapter {
  readonly requests: ModelRequest[] = [];
  readonly #steps: ScriptStep[];

  constructor(steps: ScriptStep[]) {
    this.#steps = [...steps];
  }

  async generate(request: ModelRequest, signal: AbortSignal): Promise<ModelResponse> {
    this.requests.push(structuredClone(request));
    const step = this.#steps.shift();
    if (step === undefined) throw new Error("script exhausted");
    if (step instanceof Error) throw step;
    if (typeof step === "function") return step(request, signal);
    return step;
  }
}

export function callTools(...calls: ToolCall[]): ModelResponse {
  return { content: "", toolCalls: calls, finishReason: "tool_calls", usage: { inputTokens: 10, outputTokens: 5 } };
}

export function answer(content: string): ModelResponse {
  return { content, toolCalls: [], finishReason: "stop", usage: { inputTokens: 7, outputTokens: 3 } };
}

export function call(id: string, name: string, args: unknown = {}): ToolCall {
  return { id, name, arguments: typeof args === "string" ? args : JSON.stringify(args) };
}

export class TestAgent extends BaseAgent {
  readonly #toolNames: string[];

  constructor(toolNames: string[]) {
    super();
    this.#toolNames = toolNames;
  }

  protected define(): AgentDefinition {
    return { id: "test", version: "1", description: "test agent", instructions: ["Test instructions."], toolNames: this.#toolNames };
  }
}
