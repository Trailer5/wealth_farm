import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runToCompletion, type TraceRecord } from "../src/core/loop.ts";
import type { Message } from "../src/core/types.ts";
import { allow } from "../src/policy/policy.ts";
import type { ModelRequestDiagnostics } from "../src/providers/model.ts";
import { OpenAIResponsesModel, parseResponse } from "../src/providers/openai-responses.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { TestAgent } from "./helpers.ts";

type Captured = { url: string; body: Record<string, unknown> };

function fakeFetch(responses: Response[], captured: Captured[]): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    captured.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    const next = responses.shift();
    if (!next) throw new Error("no fake response left");
    return next;
  }) as typeof fetch;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque" };

describe("OpenAIResponsesModel", () => {
  it("preserves cache reads, writes and reasoning without inventing missing metrics", () => {
    const usage = (details: unknown) => parseResponse({ status: "completed", output: [], usage: { input_tokens: 100, output_tokens: 20, ...details as object } }).usage;
    assert.deepEqual(usage({ input_tokens_details: { cached_tokens: 90, cache_write_tokens: 5 }, output_tokens_details: { reasoning_tokens: 12 } }), {
      inputTokens: 100, outputTokens: 20, cachedInputTokens: 90, cacheReportedInputTokens: 100, cacheWriteInputTokens: 5, reasoningTokens: 12,
    });
    assert.deepEqual(usage({ input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } }), {
      inputTokens: 100, outputTokens: 20, cachedInputTokens: 0, cacheReportedInputTokens: 100, cacheWriteInputTokens: 0, reasoningTokens: 0,
    });
    for (const cached_tokens of [undefined, null, "90", -1, 101, 1.5]) {
      assert.deepEqual(usage({ input_tokens_details: { cached_tokens } }), { inputTokens: 100, outputTokens: 20 });
    }
    assert.deepEqual(usage({}), { inputTokens: 100, outputTokens: 20 });
  });

  it("sends instructions, items, tools and effort, and maps calls, reasoning and cost back", async () => {
    const captured: Captured[] = [];
    const model = new OpenAIResponsesModel({
      baseUrl: "https://gateway.example/v1/",
      model: "m",
      reasoningEffort: "xhigh",
      fetch: fakeFetch(
        [
          json({
            status: "completed",
            output: [reasoning, { type: "function_call", call_id: "call_2", name: "echo", arguments: '{"text":"b"}' }],
            usage: { input_tokens: 30, output_tokens: 5, total_cost: 0.002 },
          }),
        ],
        captured,
      ),
    });
    const messages: Message[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "", toolCalls: [{ id: "call_1", name: "echo", arguments: '{"text":"a"}' }], providerItems: [{ type: "reasoning", id: "rs_0", encrypted_content: "x" }] },
      { role: "tool", toolCallId: "call_1", content: "echo:a" },
    ];
    const response = await model.generate(
      { messages, tools: [{ name: "echo", description: "Echo", inputSchema: { type: "object", additionalProperties: false, properties: {} } }] },
      new AbortController().signal,
    );
    assert.equal(captured[0]!.url, "https://gateway.example/v1/responses");
    const body = captured[0]!.body;
    assert.equal(body.instructions, "sys");
    assert.deepEqual(body.input, [
      { role: "user", content: "hi" },
      { type: "reasoning", id: "rs_0", encrypted_content: "x" },
      { type: "function_call", call_id: "call_1", name: "echo", arguments: '{"text":"a"}' },
      { type: "function_call_output", call_id: "call_1", output: "echo:a" },
    ]);
    assert.deepEqual(body.reasoning, { effort: "xhigh" });
    assert.deepEqual(body.include, ["reasoning.encrypted_content"]);
    assert.equal(body.store, false);
    assert.equal((body.tools as { name: string }[])[0]!.name, "echo");
    assert.deepEqual(response, {
      content: "",
      toolCalls: [{ id: "call_2", name: "echo", arguments: '{"text":"b"}' }],
      finishReason: "tool_calls",
      usage: { inputTokens: 30, outputTokens: 5, cost: 0.002 },
      providerItems: [reasoning],
    });
  });

  it("can move only the joined system instructions to the front of input", async () => {
    const captured: Captured[] = [];
    const fetch = fakeFetch(Array.from({ length: 3 }, () => json({ status: "completed", output: [] })), captured);
    const options = { baseUrl: "https://gateway.example/v1", model: "m", reasoningEffort: "xhigh", fetch };
    const messages: Message[] = [
      { role: "system", content: "first" },
      { role: "system", content: "second" },
      { role: "user", content: "previous turn" },
      { role: "assistant", content: "", toolCalls: [{ id: "call_1", name: "echo", arguments: '{"text":"a"}' }], providerItems: [reasoning] },
      { role: "tool", toolCallId: "call_1", content: "echo:a" },
      { role: "user", content: "new input" },
    ];
    const request = { messages, tools: [{ name: "echo", description: "Echo", inputSchema: { type: "object" as const, properties: {} } }] };
    const signal = new AbortController().signal;
    const diagnostics: ModelRequestDiagnostics[] = [];
    const observer = { onRequestDiagnostics: (entry: ModelRequestDiagnostics) => diagnostics.push(entry) };
    await new OpenAIResponsesModel(options).generate(request, signal, observer);
    const model = new OpenAIResponsesModel({ ...options, instructionsInInput: true });
    await model.generate(request, signal, observer);
    await model.generate({ ...request, tools: [{ ...request.tools[0]!, description: "Echo a different description" }] }, signal, observer);
    const { instructions, input, ...unchanged } = captured[0]!.body;
    assert.equal(instructions, "first\n\nsecond");
    assert.ok(Array.isArray(input));
    assert.deepEqual(captured[1]!.body, { ...unchanged, input: [{ role: "system", content: instructions }, ...input] });
    const [topLevel, inInput, changedTool] = diagnostics;
    assert.match(topLevel!.instructionsHash, /^[0-9a-f]{16}$/);
    assert.match(topLevel!.toolsHash, /^[0-9a-f]{16}$/);
    assert.deepEqual(topLevel, { instructionsPlacement: "top_level", instructionsHash: topLevel!.instructionsHash, toolsHash: topLevel!.toolsHash, toolCount: 1, reasoningEffort: "xhigh" });
    assert.deepEqual(inInput, { ...topLevel, instructionsPlacement: "input" });
    assert.notEqual(changedTool!.toolsHash, inInput!.toolsHash);
    assert.deepEqual(changedTool, { ...inInput, toolsHash: changedTool!.toolsHash });
  });

  it("streams text deltas and returns the final response", async () => {
    const events = [
      { type: "response.created", response: { status: "in_progress", output: [] } },
      { type: "response.output_text.delta", delta: "Hel" },
      { type: "response.output_text.delta", delta: "lo" },
      { type: "response.completed", response: { status: "completed", model: "resolved-model", output: [{ type: "message", content: [{ type: "output_text", text: "Hello" }] }], usage: { input_tokens: 3, output_tokens: 1, input_tokens_details: { cached_tokens: 2 }, output_tokens_details: { reasoning_tokens: 0 } } } },
    ];
    const stream = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
    const deltas: string[] = [];
    const model = new OpenAIResponsesModel({
      baseUrl: "https://gateway.example/v1",
      model: "m",
      stream: true,
      fetch: fakeFetch([new Response(stream, { headers: { "Content-Type": "text/event-stream" } })], []),
    });
    const response = await model.generate({ messages: [{ role: "user", content: "hi" }], tools: [] }, new AbortController().signal, { onTextDelta: (text) => deltas.push(text) });
    assert.deepEqual(deltas, ["Hel", "lo"]);
    assert.equal(response.content, "Hello");
    assert.equal(response.finishReason, "stop");
    assert.equal(response.model, "resolved-model");
    assert.deepEqual(response.usage, { inputTokens: 3, outputTokens: 1, cachedInputTokens: 2, cacheReportedInputTokens: 3, reasoningTokens: 0 });
  });

  it("reports truncation and failures", () => {
    assert.equal(parseResponse({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] }).finishReason, "length");
    assert.throws(() => parseResponse({ status: "failed", error: { message: "boom" }, output: [] }), /boom/);
    assert.throws(() => parseResponse({ status: "completed" }), /no output/);
  });

  it("records bounded diagnostics when a stream fails", async () => {
    const created = 'data: {"type":"response.created","response":{"id":"resp_test"}}\n\n';
    const delta = 'data: {"type":"response.output_text.delta","delta":"partial"}\n\n';
    const interrupted = new ReadableStream<Uint8Array>({
      pull(controller) { controller.error(new Error("terminated")); },
    });
    for (const fixture of [
      { body: created + delta, end: "eof", error: "stream ended without a final response", events: 2, lastEvent: "response.output_text.delta" },
      { body: created + delta + "data: [DONE]\n\n", end: "done", error: "stream ended without a final response", events: 2, lastEvent: "response.output_text.delta" },
      { body: created + 'data: {"type":"error","message":"token rate limit"}\n\n', end: "stream_error", error: "stream error: token rate limit", events: 2, lastEvent: "error" },
      { body: interrupted, end: "read_error", error: "terminated", events: 0 },
    ]) {
      const headers = { "Content-Type": "text/event-stream", "apim-request-id": "gateway-test", "x-request-id": "invalid id", "x-private": "not recorded" };
      const model = new OpenAIResponsesModel({
        baseUrl: "https://gateway.example/v1", model: "m", stream: true,
        fetch: fakeFetch([new Response(fixture.body, { headers })], []),
      });
      const failures: unknown[] = [];
      const result = await runToCompletion({
        agent: new TestAgent([]), model, tools: new ToolRegistry(), allowedTools: [],
        policy: { name: "allow", decide: () => allow() }, context: {}, input: "go",
        trace: (event) => { if (event.type === "model_call") failures.push(event.streamDiagnostics); },
      });
      assert.equal(result.status, "model_error");
      assert.equal(result.error, fixture.error);
      assert.deepEqual(failures, [{ httpStatus: 200, requestIds: { "apim-request-id": "gateway-test" }, events: fixture.events, end: fixture.end, ...(fixture.lastEvent ? { responseId: "resp_test", lastEvent: fixture.lastEvent } : {}) }]);
    }
  });

  it("keeps reasoning items across turns of a run and sums the reported cost", async () => {
    const captured: Captured[] = [];
    const trace: TraceRecord[] = [];
    const model = new OpenAIResponsesModel({
      baseUrl: "https://gateway.example/v1",
      model: "m",
      reasoningEffort: "high",
      fetch: fakeFetch(
        [
          json({ status: "completed", output: [reasoning, { type: "function_call", call_id: "c1", name: "echo", arguments: "{}" }], usage: { input_tokens: 10, output_tokens: 2, total_cost: 0.01 } }),
          json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "done" }] }], usage: { input_tokens: 20, output_tokens: 3, total_cost: 0.02 } }),
        ],
        captured,
      ),
    });
    const tools = new ToolRegistry().register({ name: "echo", description: "Echo", effect: "read", inputSchema: { type: "object", additionalProperties: true, properties: {} }, execute: () => ({ content: "ok" }) });
    const result = await runToCompletion({ agent: new TestAgent(["echo"]), model, tools, allowedTools: ["echo"], policy: { name: "allow", decide: () => allow() }, context: {}, input: "go", trace: (record) => trace.push(record) });
    assert.equal(result.status, "completed");
    assert.deepEqual((captured[1]!.body.input as unknown[])[1], reasoning, "the reasoning item goes back with the next request");
    assert.deepEqual(result.usage, { inputTokens: 30, outputTokens: 5, cost: 0.03 });
    const [first, second] = trace.filter((record) => record.type === "model_call");
    assert.equal(first?.requestDiagnostics?.toolCount, 1);
    assert.equal(first?.requestDiagnostics?.reasoningEffort, "high");
    assert.deepEqual(second?.requestDiagnostics, first?.requestDiagnostics);
  });
});
