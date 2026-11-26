import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createDelegateTool, DELEGATE_TOOL_NAME } from "../src/builtin-tools/delegate.ts";
import { runAgent, runToCompletion, type AgentEvent } from "../src/core/loop.ts";
import { allow, deny, effectPolicy, type ToolPolicy } from "../src/policy/policy.ts";
import type { ModelAdapter, ModelObserver, ModelRequest, ModelResponse } from "../src/providers/model.ts";
import { OpenAICompatibleModel } from "../src/providers/openai-compatible.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import type { ToolDefinition } from "../src/tools/tool.ts";
import { answer, call, callTools, ScriptedModel, TestAgent } from "./helpers.ts";

const allowAll: ToolPolicy<unknown> = { name: "allow-all", decide: () => allow() };

function tool(name: string, overrides: Partial<ToolDefinition<unknown>> = {}): ToolDefinition<unknown> {
  return {
    name,
    description: `${name} tool`,
    effect: "read",
    inputSchema: { type: "object", additionalProperties: true, properties: {} },
    execute: () => ({ content: `${name} ok` }),
    ...overrides,
  };
}

async function collect(iterator: AsyncGenerator<AgentEvent, unknown>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for (let step = await iterator.next(); !step.done; step = await iterator.next()) events.push(step.value);
  return events;
}

describe("streaming", () => {
  it("yields text deltas while the model request is still running", async () => {
    const model: ModelAdapter = {
      async generate(_request: ModelRequest, _signal: AbortSignal, observer?: ModelObserver): Promise<ModelResponse> {
        for (const part of ["Hel", "lo", " world"]) {
          observer?.onTextDelta?.(part);
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        return answer("Hello world");
      },
    };
    const events = await collect(
      runAgent({ agent: new TestAgent([]), model, tools: new ToolRegistry(), allowedTools: [], policy: allowAll, context: {}, input: "hi" }),
    );
    const deltas = events.filter((event) => event.type === "model_delta");
    assert.ok(deltas.length >= 2, "deltas arrive separately");
    assert.equal(deltas.map((event) => (event.type === "model_delta" ? event.text : "")).join(""), "Hello world");
    const responseIndex = events.findIndex((event) => event.type === "model_response");
    const lastDelta = events.map((event) => event.type).lastIndexOf("model_delta");
    assert.ok(lastDelta < responseIndex);
  });

  it("parses OpenAI-compatible server-sent events, including split tool calls and usage", async () => {
    const chunks = [
      { choices: [{ index: 0, delta: { role: "assistant", content: "Let me " } }] },
      { choices: [{ index: 0, delta: { content: "check." } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "read", arguments: "{\"pa" } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "th\":1}" } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "c2", function: { name: "list", arguments: "{}" } }] } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
      { choices: [], usage: { prompt_tokens: 11, completion_tokens: 7 } },
    ];
    const text = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\r\n\r\n`).join("")}data: [DONE]\r\n\r\n`;
    const bodies: string[] = [];
    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(String(init?.body));
      const encoded = new TextEncoder().encode(text);
      // Byte-sized pieces exercise events split across reads.
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let offset = 0; offset < encoded.length; offset += 7) controller.enqueue(encoded.slice(offset, offset + 7));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }) as typeof fetch;
    const model = new OpenAICompatibleModel({ baseUrl: "https://gateway.example/v1", model: "m", stream: true, fetch: fakeFetch });
    const deltas: string[] = [];
    const response = await model.generate({ messages: [{ role: "user", content: "hi" }], tools: [] }, new AbortController().signal, {
      onTextDelta: (delta) => deltas.push(delta),
    });
    assert.deepEqual(JSON.parse(bodies[0]!).stream, true);
    assert.deepEqual(deltas, ["Let me ", "check."]);
    assert.deepEqual(response, {
      content: "Let me check.",
      toolCalls: [
        { id: "c1", name: "read", arguments: "{\"path\":1}" },
        { id: "c2", name: "list", arguments: "{}" },
      ],
      finishReason: "tool_calls",
      usage: { inputTokens: 11, outputTokens: 7 },
    });
  });

  it("falls back to a regular completion when the gateway ignores the stream flag", async () => {
    const fakeFetch = (async () =>
      new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "plain" } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;
    const model = new OpenAICompatibleModel({ baseUrl: "https://gateway.example/v1", model: "m", stream: true, fetch: fakeFetch });
    const deltas: string[] = [];
    const response = await model.generate({ messages: [], tools: [] }, new AbortController().signal, { onTextDelta: (delta) => deltas.push(delta) });
    assert.equal(response.content, "plain");
    assert.deepEqual(deltas, ["plain"]);
  });

  it("reports an error event inside the stream as a model error", async () => {
    const fakeFetch = (async () =>
      new Response(`data: ${JSON.stringify({ error: { message: "quota exceeded" } })}\n\n`, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      })) as unknown as typeof fetch;
    const model = new OpenAICompatibleModel({ baseUrl: "https://gateway.example/v1", model: "m", stream: true, fetch: fakeFetch });
    await assert.rejects(model.generate({ messages: [], tools: [] }, new AbortController().signal), /quota exceeded/);
  });
});

describe("parallel tool calls", () => {
  it("runs consecutive concurrency-safe calls together and keeps transcript order", async () => {
    let active = 0;
    let peak = 0;
    const order: string[] = [];
    const slow = (name: string, delay: number, safe: boolean) =>
      tool(name, {
        ...(safe ? { concurrencySafe: true } : {}),
        async execute() {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((resolve) => setTimeout(resolve, delay));
          active -= 1;
          order.push(name);
          return { content: `${name} done` };
        },
      });
    const registry = new ToolRegistry().register(slow("a", 30, true)).register(slow("b", 5, true)).register(slow("w", 5, false)).register(slow("c", 5, true));
    const model = new ScriptedModel([callTools(call("1", "a"), call("2", "b"), call("3", "w"), call("4", "c")), answer("done")]);
    const result = await runToCompletion({
      agent: new TestAgent(["a", "b", "w", "c"]),
      model,
      tools: registry,
      allowedTools: ["a", "b", "w", "c"],
      policy: allowAll,
      context: {},
      input: "go",
    });
    assert.equal(result.status, "completed");
    assert.equal(peak, 2, "a and b overlap; w runs alone");
    assert.deepEqual(order, ["b", "a", "w", "c"], "the write call waits for the batch before it");
    const toolMessages = result.messages.filter((message) => message.role === "tool");
    assert.deepEqual(toolMessages.map((message) => (message.role === "tool" ? message.toolCallId : "")), ["1", "2", "3", "4"]);
  });

  it("respects the parallel and total tool-call limits", async () => {
    let active = 0;
    let peak = 0;
    const safe = tool("r", {
      concurrencySafe: true,
      async execute() {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return { content: "ok" };
      },
    });
    const calls = Array.from({ length: 5 }, (_, index) => call(String(index), "r", { n: index }));
    const result = await runToCompletion({
      agent: new TestAgent(["r"]),
      model: new ScriptedModel([callTools(...calls)]),
      tools: new ToolRegistry().register(safe),
      allowedTools: ["r"],
      policy: allowAll,
      context: {},
      input: "go",
      limits: { maxParallelToolCalls: 2, maxToolCalls: 3 },
    });
    assert.equal(result.status, "max_tool_calls");
    assert.equal(peak, 2);
    assert.equal(result.toolCalls, 3);
    const answered = result.messages.filter((message) => message.role === "tool");
    assert.equal(answered.length, 5, "every call is answered");
    assert.match(answered[4]!.content, /tool call limit/);
  });
});

describe("delegation", () => {
  class NamedAgent extends TestAgent {
    readonly #id: string;
    constructor(id: string, toolNames: string[]) {
      super(toolNames);
      this.#id = id;
    }
    protected override define() {
      return { ...super.define(), id: this.#id, description: `${this.#id} agent` };
    }
  }

  it("gives the sub-agent only the parent's tools, the parent's policy, and part of its budget", async () => {
    const child = new NamedAgent("reader", ["read_x", "write_y", DELEGATE_TOOL_NAME]);
    const registry = new ToolRegistry()
      .register(tool("read_x"))
      .register(tool("write_y", { effect: "write" }))
      .register(createDelegateTool({ agents: [child] }));
    const denySecret: ToolPolicy<unknown> = {
      name: "no-secret",
      decide: ({ input }) => (input.path === "secret" ? deny("secret is off limits") : allow()),
    };
    const model = new ScriptedModel([
      callTools(call("p1", DELEGATE_TOOL_NAME, { agent: "reader", task: "read things", maxToolCalls: 50 })),
      callTools(call("c1", "read_x", { path: "public" }), call("c2", "read_x", { path: "secret" })),
      answer("child summary"),
      answer("parent done"),
    ]);
    const result = await runToCompletion({
      agent: new NamedAgent("parent", ["read_x", "write_y", DELEGATE_TOOL_NAME]),
      model,
      tools: registry,
      allowedTools: ["read_x", DELEGATE_TOOL_NAME],
      policy: denySecret,
      context: {},
      input: "go",
      limits: { maxToolCalls: 5 },
    });
    assert.equal(result.status, "completed");
    const childTools = model.requests[1]!.tools.map((spec) => spec.name);
    assert.deepEqual(childTools, ["read_x"], "no write tool and no further delegation");
    const childTranscript = JSON.stringify(model.requests[2]!.messages);
    assert.match(childTranscript, /secret is off limits/, "parent policy applies inside the sub-agent");
    assert.equal(result.toolCalls, 3, "delegate call plus the sub-agent's two calls");
    assert.equal(result.usage.inputTokens, 10 + 10 + 7 + 7);
    const delegated = JSON.parse(result.messages.find((message) => message.role === "tool")!.content);
    assert.equal(delegated.answer, "child summary");
    assert.equal(delegated.toolCalls, 2);
  });

  it("runs sub-agents on the light model when the run has one", async () => {
    const child = new NamedAgent("reader", ["read_x"]);
    const registry = new ToolRegistry().register(tool("read_x")).register(createDelegateTool({ agents: [child] }));
    const main = new ScriptedModel([
      { ...callTools(call("p1", DELEGATE_TOOL_NAME, { agent: "reader", task: "read" })), usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 8, cacheReportedInputTokens: 10 } },
      answer("parent done"),
    ]);
    const light = new ScriptedModel([
      { ...callTools(call("c1", "read_x", {})), usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, cacheReportedInputTokens: 10 } },
      { ...answer("child summary"), usage: { inputTokens: 7, outputTokens: 3, cachedInputTokens: 7, cacheReportedInputTokens: 7 } },
    ]);
    const result = await runToCompletion({
      agent: new NamedAgent("parent", ["read_x", DELEGATE_TOOL_NAME]),
      model: main,
      lightModel: light,
      tools: registry,
      allowedTools: ["read_x", DELEGATE_TOOL_NAME],
      policy: { name: "allow", decide: () => allow() },
      context: {},
      input: "go",
    });
    assert.equal(result.status, "completed");
    assert.equal(main.requests.length, 2);
    assert.equal(light.requests.length, 2);
    assert.match(JSON.stringify(main.requests[1]!.messages), /child summary/);
    assert.deepEqual(result.usage, { inputTokens: 34, outputTokens: 16, cachedInputTokens: 15, cacheReportedInputTokens: 27 });
  });

  it("caps the sub-agent at the parent's remaining tool calls and run time", async () => {
    const child = new NamedAgent("reader", ["read_x"]);
    const registry = new ToolRegistry().register(tool("read_x")).register(createDelegateTool({ agents: [child] }));
    const model = new ScriptedModel([
      callTools(call("p1", DELEGATE_TOOL_NAME, { agent: "reader", task: "t" })),
      callTools(call("c1", "read_x", { n: 1 }), call("c2", "read_x", { n: 2 }), call("c3", "read_x", { n: 3 })),
      answer("parent saw the limit"),
    ]);
    const result = await runToCompletion({
      agent: new NamedAgent("parent", ["read_x", DELEGATE_TOOL_NAME]),
      model,
      tools: registry,
      allowedTools: ["read_x", DELEGATE_TOOL_NAME],
      policy: allowAll,
      context: {},
      input: "go",
      limits: { maxToolCalls: 3 },
    });
    const delegated = JSON.parse(result.messages.find((message) => message.role === "tool")!.content);
    assert.equal(delegated.status, "max_tool_calls");
    assert.equal(delegated.toolCalls, 2, "only the two calls left after the delegation itself");
    assert.equal(result.toolCalls, 3);
  });

  it("never lets parallel delegations exceed the parent budget", async () => {
    const child = new NamedAgent("reader", ["read_x"]);
    const registry = new ToolRegistry().register(tool("read_x")).register(createDelegateTool({ agents: [child], concurrencySafe: true }));
    const childStep = async (): Promise<ModelResponse> => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return callTools(call(`c${Math.random()}`, "read_x"));
    };
    const model = new ScriptedModel([
      callTools(call("p1", DELEGATE_TOOL_NAME, { agent: "reader", task: "a", maxToolCalls: 10 }), call("p2", DELEGATE_TOOL_NAME, { agent: "reader", task: "b", maxToolCalls: 10 })),
      childStep,
      childStep,
      childStep,
      childStep,
      childStep,
      answer("parent done"),
    ]);
    const result = await runToCompletion({
      agent: new NamedAgent("parent", ["read_x", DELEGATE_TOOL_NAME]),
      model,
      tools: registry,
      allowedTools: ["read_x", DELEGATE_TOOL_NAME],
      policy: allowAll,
      context: {},
      input: "go",
      limits: { maxToolCalls: 6 },
    });
    assert.ok(result.toolCalls <= 6, `total ${result.toolCalls}`);
    const outputs = result.messages.filter((message) => message.role === "tool").map((message) => message.content);
    assert.ok(outputs.some((content) => /no tool-call budget left/.test(content)), "the second delegation finds no budget");
  });

  it("refuses to delegate without a run scope or beyond the depth limit", async () => {
    const delegate = createDelegateTool<unknown>({ agents: [new NamedAgent("reader", [])] });
    const base = { runId: "r", toolCallId: "t", signal: new AbortController().signal, context: {} };
    assert.match((await delegate.execute({ agent: "reader", task: "x" }, base)).content, /outside an agent run/);
    const scope = {
      depth: 1,
      model: new ScriptedModel([]),
      tools: new ToolRegistry(),
      exposedTools: [],
      policy: allowAll,
      deadline: Date.now() + 60_000,
      reserveToolCalls: () => 5,
      releaseToolCalls: () => {},
      addUsage: () => {},
      remainingTokens: () => 1_000,
    };
    assert.match((await delegate.execute({ agent: "reader", task: "x" }, { ...base, scope })).content, /cannot delegate further/);
  });

  it("is subject to the parent's effect policy like any other tool", async () => {
    const result = await runToCompletion({
      agent: new NamedAgent("parent", [DELEGATE_TOOL_NAME]),
      model: new ScriptedModel([callTools(call("p1", DELEGATE_TOOL_NAME, { agent: "reader", task: "x" })), answer("ok")]),
      tools: new ToolRegistry().register(createDelegateTool({ agents: [new NamedAgent("reader", [])] })),
      allowedTools: [DELEGATE_TOOL_NAME],
      policy: effectPolicy(["write"]),
      context: {},
      input: "go",
    });
    assert.match(result.messages.find((message) => message.role === "tool")!.content, /permission denied/);
  });
});
