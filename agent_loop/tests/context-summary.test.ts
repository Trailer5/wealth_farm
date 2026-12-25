import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createDelegateTool, DELEGATE_TOOL_NAME } from "../src/builtin-tools/delegate.ts";
import { assertContextBudget, compactMessages, tokenMeter } from "../src/context/compact.ts";
import { createWorkingContextTool, WorkingEvidence } from "../src/context/working.ts";
import { renderTranscript, SUMMARY_PREFIX, summaryBoundary } from "../src/context/summarize.ts";
import { runAgent, type AgentEvent, type RunResult, type TraceRecord } from "../src/core/loop.ts";
import type { Message } from "../src/core/types.ts";
import { allow, type ToolPolicy } from "../src/policy/policy.ts";
import { describeErrorBody, ModelHttpError } from "../src/providers/http.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import type { ToolDefinition } from "../src/tools/tool.ts";
import { answer, call, callTools, ScriptedModel, TestAgent } from "./helpers.ts";

const allowAll: ToolPolicy<unknown> = { name: "allow-all", decide: () => allow() };

function bigTool(name: string, size: number): ToolDefinition<unknown> {
  return {
    name,
    description: `${name} tool`,
    effect: "read",
    inputSchema: { type: "object", additionalProperties: true, properties: {} },
    execute: (input) => ({ content: `${String(input.n)}:${"x".repeat(size)}` }),
  };
}

async function drive(iterator: AsyncGenerator<AgentEvent, unknown>) {
  const events: AgentEvent[] = [];
  let step = await iterator.next();
  while (!step.done) {
    events.push(step.value);
    step = await iterator.next();
  }
  return { events, result: step.value as RunResult };
}

const isSummarizerRequest = (messages: readonly Message[]) => messages[0]?.content.startsWith("You compress the earlier part");

describe("summary compaction", () => {
  it("retries only an explicit window rejection once without re-consuming steering", async () => {
    const error = new ModelHttpError(400, describeErrorBody(JSON.stringify({ error: { code: "context_length_exceeded", message: "too long" } })));
    for (const mode of ["retry", "twice", "denied", "other", "streamed"]) {
      let turns = 0;
      const trace: TraceRecord[] = [];
      const model = new ScriptedModel([mode === "other" ? new ModelHttpError(400, "invalid tools") : error, mode === "twice" ? error : answer("done")]);
      const { result } = await drive(runAgent({ agent: new TestAgent([]), tools: new ToolRegistry(), allowedTools: [], policy: allowAll, context: {},
        input: "current", history: [{ role: "user", content: "old".repeat(500) }], contextBudget: { maxChars: 5000 },
        model: { generate(request, signal, observer) { if (mode === "streamed") observer?.onTextDelta?.("partial"); return model.generate(request, signal); } },
        control: { beforeTurn() { turns++; return { userMessages: ["steer"] }; }, allowAuxiliaryCall: () => mode !== "denied" }, trace: record => trace.push(record) }));
      assert.equal(turns, 1);
      assert.equal(result.status, mode === "retry" ? "completed" : "model_error");
      assert.equal(model.requests.length, mode === "retry" || mode === "twice" ? 2 : 1);
      if (model.requests.length === 2) {
        assert.deepEqual(model.requests[1]!.messages.map(message => message.content), ["Test instructions.", "current", "steer"]);
        assert.ok(trace.some(record => record.type === "model_call" && record.contextRetry));
      }
    }
  });
  it("summarizes a compatible oversized checkpoint before falling back to text history", async () => {
    const checkpoints: import("../src/context/session.ts").SessionCheckpoint[] = [];
    const session = { scope: "resume-large", capture: (value: typeof checkpoints[number]) => checkpoints.push(value) };
    const options = { agent: new TestAgent([]), tools: new ToolRegistry(), allowedTools: [], policy: allowAll, context: {}, session };
    await drive(runAgent({ ...options, input: "earlier".repeat(500), model: new ScriptedModel([answer("evidence")]) }));
    for (const allowed of [true, false]) {
      const model = new ScriptedModel([answer("ok")]);
      const light = new ScriptedModel([answer("decisions".repeat(50))]);
      await drive(runAgent({ ...options, input: "next", model, lightModel: light, history: [{ role: "user", content: "fallback" }],
        control: { beforeTurn: () => ({}), allowAuxiliaryCall: async () => allowed },
        session: { ...session, previous: checkpoints[0]! }, contextBudget: { maxChars: 10000,
          tokens: { count: text => text.length, max: 2000, summarizeAt: 1500, keepRecent: 500, maxSummary: 100 } } }));
      assert.equal(light.requests.length, Number(allowed));
      assert.equal(model.requests[0]!.messages.at(-1)?.content, "next");
      assert.equal(model.requests[0]!.messages[1]?.content, allowed ? `${SUMMARY_PREFIX}\n${"decisions".repeat(50).slice(0, 100)}` : "fallback");
    }
  });
  it("calibrates token estimates and reports pinned excess separately from characters", () => {
    const tokens = { count: (text: string) => text.length, max: 200, summarizeAt: 150, keepRecent: 60, maxSummary: 30 };
    const task: Message = { role: "user", content: "a".repeat(100) };
    const meter = tokenMeter(tokens, []);
    meter.calibrate([task], 208);
    const result = compactMessages([task], { maxChars: 500, tokens }, task, meter);
    assert.equal(result.overBudgetTokens, 8);
    assert.equal(result.overBudgetChars, undefined);
    assert.throws(() => assertContextBudget({ maxChars: 500, tokens: { ...tokens, max: 100 } }));
  });
  it("keeps both ends of long tool results, including trailing errors", () => {
    const render = (content: string) => renderTranscript([{ role: "tool", toolCallId: "one", content }]);
    const head = "a".repeat(2000);
    const tail = "b".repeat(1995) + "error";
    assert.equal(render(head + tail), `RESULT id=one:\n${head}${tail}`);
    assert.equal(render(head + "middle" + tail), `RESULT id=one:\n${head}\n[6 characters omitted]\n${tail}`);
  });
  it("starts a new prefix with the full authoritative task after summarizing a resumed delta", async () => {
    const checkpoints: import("../src/context/session.ts").SessionCheckpoint[] = [];
    const session = { scope: "cycle", capture: (value: typeof checkpoints[number]) => checkpoints.push(value) };
    const options = { agent: new TestAgent(["big"]), tools: new ToolRegistry().register(bigTool("big", 3000)),
      allowedTools: ["big"], policy: allowAll, context: {}, runtimeStatus: true, input: "previous", session };
    await drive(runAgent({ ...options, model: new ScriptedModel([answer("previous result")]) }));
    const input = "Owner restrictions and complete current snapshot";
    const model = new ScriptedModel([callTools(call("1", "big")), callTools(call("2", "big")), answer("done")]);
    await drive(runAgent({ ...options, input, model, lightModel: new ScriptedModel([answer("condensed")]),
      contextBudget: { maxChars: 100000, summarizeAtChars: 5000, keepRecentChars: 2000 },
      session: { ...session, previous: checkpoints[0]!, resumedInput: "only changes" } }));
    assert.equal(model.requests[0]!.messages.at(-1)?.content, "only changes");
    assert.deepEqual(model.requests[1]!.messages.slice(0, model.requests[0]!.messages.length), model.requests[0]!.messages);
    assert.equal(model.requests[2]!.messages[1]?.content, input);
    assert.match(model.requests[2]!.messages[2]!.content, /condensed/);
    assert.equal(checkpoints[1]!.messages[0]?.content, input);
  });

  it("budgets only the appended tail and never edits cached tool results on omit", async () => {
    const tool = createWorkingContextTool();
    const checkpoints: import("../src/context/session.ts").SessionCheckpoint[] = [];
    const session = { scope: "append", capture: (value: typeof checkpoints[number]) => checkpoints.push(value) };
    const options = { agent: new TestAgent(["big", tool.name]), tools: new ToolRegistry().register(bigTool("big", 20)).register(tool),
      allowedTools: ["big", tool.name], policy: allowAll, context: {}, input: "first", session };
    const first = new ScriptedModel([callTools(call("1", "big", { n: 7 })), callTools(call("2", tool.name, { action: "omit", refs: [4] })), answer("done")]);
    await drive(runAgent({ ...options, model: first }));
    assert.deepEqual(first.requests[2]!.messages.slice(0, first.requests[1]!.messages.length), first.requests[1]!.messages);
    const model = new ScriptedModel([answer("ok")]);
    await drive(runAgent({ ...options, input: "full".repeat(1000), model, contextBudget: { maxChars: 3000, summarizeAtChars: 2000 },
      session: { ...session, previous: checkpoints[0]!, resumedInput: "delta" } }));
    assert.deepEqual(model.requests[0]!.messages.slice(0, -2), first.requests[2]!.messages);
    assert.equal(model.requests[0]!.messages.at(-1)?.content, "delta");
  });

  it("resumes a trusted working view across runs, not its budget or system authority", async () => {
    const checkpoints: import("../src/context/session.ts").SessionCheckpoint[] = [];
    const options = { agent: new TestAgent(["big"]), tools: new ToolRegistry().register(bigTool("big", 20)),
      allowedTools: ["big"], policy: allowAll, context: {}, runtimeStatus: true, input: "first" };
    const session = { scope: "owner", capture: (value: typeof checkpoints[number]) => checkpoints.push(value) };
    const first = new ScriptedModel([{ ...callTools(call("1", "big", { n: 7 })), providerItems: [{ type: "reasoning", id: "opaque" }] }, answer("done")]);
    await drive(runAgent({ ...options, session, model: first }));
    const previous = JSON.parse(JSON.stringify(checkpoints[0]));
    const second = new ScriptedModel([answer("ok")]);
    const { result } = await drive(runAgent({ ...options, model: second, input: "next", session: { ...session, previous } }));
    assert.deepEqual(second.requests[0]!.messages.slice(0, -2), first.requests[1]!.messages);
    assert.equal(second.requests[0]!.messages.at(-1)?.content, "next");
    assert.equal(result.turns, 1);
    assert.equal(result.toolCalls, 0);
    assert.ok(previous.statusPositions.length > 0);
    assert.ok(!result.messages.some(message => message.content.startsWith("[Runtime status;")));
    for (const invalid of [{ ...previous, signature: "other" }, { ...previous, messages: previous.messages.filter((item: Message) => item.role !== "tool") }, previous]) {
      const fresh = new ScriptedModel([answer("ok")]);
      await drive(runAgent({ ...options, model: fresh, input: "new", session: { ...session, previous: invalid },
        ...(invalid === previous ? { contextBudget: { maxChars: 40 } } : {}) }));
      assert.equal(fresh.requests[0]!.messages.length, 2);
    }
  });

  it("keeps list pages stable and reads summarized results only within their run", () => {
    const evidence = new WorkingEvidence();
    evidence.record(4, { role: "tool", toolCallId: "one", content: "original" }, "big");
    const first = evidence.execute({ action: "list", maxChars: 10 }, 4);
    const { nextOffset, revision } = JSON.parse(first.split("\n")[0]!);
    evidence.record(6, { role: "tool", toolCallId: "two", content: first }, "working_context");
    const next = evidence.execute({ action: "list", offset: nextOffset, expectedRevision: revision }, 4);
    assert.match(next, /"summarized":true/);
    assert.doesNotMatch(next, /working_context/);
    assert.equal(evidence.execute({ action: "read", refs: [4] }, 4), "original");
    assert.throws(() => new WorkingEvidence().execute({ action: "read", refs: [4] }, 0), /valid refs/);
  });

  it("archives selected tool bodies only, validates all refs and recalls without re-execution", async () => {
    const tool = createWorkingContextTool();
    const names = ["big", tool.name];
    const model = new ScriptedModel([
      callTools(call("one", "big", { n: 7 })), callTools(call("list", tool.name, { action: "list" })),
      callTools(call("bad", tool.name, { action: "omit", refs: [4, 2] })),
      callTools(call("hide", tool.name, { action: "omit", refs: [4] })),
      callTools(call("recover", tool.name, { action: "read", refs: [4] })), answer("ok"),
    ]);
    const { result } = await drive(runAgent({ agent: new TestAgent(names), model,
      tools: new ToolRegistry().register(bigTool("big", 300)).register(tool), allowedTools: names,
      policy: allowAll, context: {}, input: "task" }));
    assert.equal(result.status, "completed");
    assert.match(model.requests[2]!.messages.at(-1)!.content, /"ref":4,"name":"big"/);
    assert.match(model.requests[3]!.messages.at(-1)!.content, /valid refs/);
    assert.equal(model.requests[3]!.messages[3]!.content, `7:${"x".repeat(300)}`);
    assert.deepEqual(model.requests[4]!.messages.slice(0, -2), model.requests[3]!.messages);
    assert.match(model.requests[4]!.messages.at(-1)!.content, /excluded from future summaries/);
    assert.equal(model.requests[5]!.messages.at(-1)!.content, result.messages[3]!.content);
    assert.equal(result.messages[3]!.content, `7:${"x".repeat(300)}`);
  });

  it("reports only measured data at the request tail without changing history", async () => {
    const model = new ScriptedModel([
      { ...callTools(call("1", "big")), usage: { inputTokens: 20, outputTokens: 4, cachedInputTokens: 0, cost: 0.0123 } },
      callTools(call("2", "big")), answer("done"),
    ]);
    const { result } = await drive(runAgent({
      agent: new TestAgent(["big"]), model, runtimeStatus: true,
      tools: new ToolRegistry().register(bigTool("big", 10)), allowedTools: ["big"], policy: allowAll, context: {}, input: "task",
      limits: { maxTurns: 3, maxToolCalls: 5, maxTokens: 100 },
    }));
    assert.equal(model.requests[0]!.messages.at(-1)?.content, "task");
    const second = model.requests[1]!.messages.at(-1)!.content;
    assert.match(second, /Turn 2\/3.*4 tool calls left.*76 run tokens left.*input 20 tokens.*0 cached.*0.0123 \(1\/1/);
    const third = model.requests[2]!.messages.at(-1)!.content;
    assert.match(third, /0.0123 \(1\/2/);
    assert.doesNotMatch(third, /cached/);
    for (const [index, previous] of model.requests.slice(0, -1).entries()) {
      assert.deepEqual(model.requests[index + 1]!.messages.slice(0, previous.messages.length), previous.messages);
    }
    assert.doesNotMatch(JSON.stringify(result.messages), /Runtime status/);
  });

  it("protects the current task through summary, overflow and the limit answer", async () => {
    const input = "Original task and restrictions".repeat(20);
    const model = new ScriptedModel([callTools(call("1", "big")), callTools(call("2", "big")), callTools(call("3", "big")), answer("partial")]);
    const { events, result } = await drive(runAgent({
      agent: new TestAgent(["big"]), model, lightModel: new ScriptedModel([answer("Earlier work")]),
      history: [{ role: "user", content: "old".repeat(200) }, { role: "assistant", content: "prior", toolCalls: [] }],
      tools: new ToolRegistry().register(bigTool("big", 3_000)), allowedTools: ["big"], policy: allowAll, context: {}, input,
      contextBudget: { maxChars: 900, summarizeAtChars: 5_000, keepRecentChars: 2_000 },
      limits: { maxTurns: 3 }, answerOnLimit: true,
    }));
    assert.equal(result.status, "max_turns");
    assert.equal(model.requests.length, 4);
    assert.ok(events.some(event => event.type === "model_request" && event.compaction?.overBudgetChars));
    for (const request of model.requests) {
      assert.equal(request.messages[1]?.content, input);
    }
    for (const request of model.requests.slice(-2)) assert.match(request.messages[2]!.content, /Earlier work/);
    assert.match(model.requests.at(-1)!.messages.at(-1)!.content, /limit/);
  });

  it("writes summaries with the light model when the run has one", async () => {
    const trace: TraceRecord[] = [];
    const model = new ScriptedModel([callTools(call("1", "big", { n: 1 })), callTools(call("2", "big", { n: 2 })), answer("done")]);
    const light = new ScriptedModel([{ content: "Summary.", toolCalls: [], finishReason: "stop", model: "light-resolved", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, cacheReportedInputTokens: 1, cacheWriteInputTokens: 1, reasoningTokens: 1 } }]);
    const { result } = await drive(
      runAgent({
        agent: new TestAgent(["big"]),
        model,
        lightModel: light,
        runtimeStatus: true,
        tools: new ToolRegistry().register(bigTool("big", 3_000)),
        allowedTools: ["big"],
        policy: allowAll,
        context: {},
        input: "Collect both parts",
        contextBudget: { maxChars: 100_000, summarizeAtChars: 5_000, keepRecentChars: 2_000 },
        trace: (record) => trace.push(record),
      }),
    );
    assert.equal(result.status, "completed");
    assert.equal(light.requests.length, 1);
    assert.doesNotMatch(JSON.stringify(light.requests), /Runtime status/);
    assert.doesNotMatch(JSON.stringify(model.requests.at(-1)!.messages), /Runtime status; not a user request\] Turn 2\//);
    assert.doesNotMatch(model.requests.at(-1)!.messages.at(-1)!.content, /run tokens left|reported cost/);
    assert.ok(isSummarizerRequest(light.requests[0]!.messages));
    assert.ok(model.requests.every((request) => !isSummarizerRequest(request.messages)));
    assert.deepEqual(result.usage, { inputTokens: 28, outputTokens: 14, cachedInputTokens: 0, cacheReportedInputTokens: 1, cacheWriteInputTokens: 1, reasoningTokens: 1 });
    const summaryCall = trace.find((record) => record.type === "model_call" && record.purpose === "summary");
    assert.ok(summaryCall?.type === "model_call");
    assert.equal(summaryCall.model, "light-resolved");
    assert.deepEqual(trace.filter((record) => record.type === "model_call").map(({ purpose, summarizedMessages }) => [purpose, summarizedMessages]), [
      ["turn", undefined], ["turn", undefined], ["summary", undefined], ["turn", 3],
    ]);
    assert.equal(result.observations?.usage.total.calls, 4);
    assert.equal(result.observations?.usage.total.inputTokens, result.usage.inputTokens);
    assert.equal(result.observations?.usage.groups.find((group) => group.purpose === "summary")?.model, "light-resolved");
  });

  it("replaces earlier steps with a summary in model requests while keeping the task and the full transcript", async () => {
    const model = new ScriptedModel([
      callTools(call("1", "big", { n: 1 })),
      callTools(call("2", "big", { n: 2 })),
      { content: "Summary: read part 1 (value 1).", toolCalls: [], finishReason: "stop", usage: { inputTokens: 100, outputTokens: 20 } },
      answer("done"),
    ]);
    const { events, result } = await drive(
      runAgent({
        agent: new TestAgent(["big"]),
        model,
        tools: new ToolRegistry().register(bigTool("big", 3_000)),
        allowedTools: ["big"],
        policy: allowAll,
        context: {},
        input: "Collect both parts",
        contextBudget: { maxChars: 100_000, summarizeAtChars: 5_000, keepRecentChars: 2_000 },
      }),
    );
    assert.equal(result.status, "completed");
    assert.equal(result.turns, 3, "the summary call is not a turn");
    assert.deepEqual(result.usage, { inputTokens: 10 + 10 + 100 + 7, outputTokens: 5 + 5 + 20 + 3 }, "summary usage counts against the run");

    const summarizer = model.requests[2]!;
    assert.ok(isSummarizerRequest(summarizer.messages));
    assert.match(summarizer.messages[0]!.content, /earlier requirements, constraints, authorization limits/);
    assert.match(summarizer.messages[0]!.content, /approval is not execution/);
    assert.deepEqual(summarizer.tools, []);
    assert.match(summarizer.messages[1]!.content, /CALL big\(\{"n":1\}\)/);

    const final = model.requests[3]!.messages;
    assert.equal(final[0]!.role, "system");
    assert.deepEqual(final[1], { role: "user", content: "Collect both parts" }, "task stays verbatim");
    assert.equal(final[2]!.content, `${SUMMARY_PREFIX}\nSummary: read part 1 (value 1).`);
    assert.equal(final[3]!.role, "assistant", "kept tail starts with a call, not an orphaned result");
    assert.ok(!JSON.stringify(final).includes("1:xxx"), "summarized output is gone from the request");
    assert.ok(JSON.stringify(final).includes("2:xxx"), "recent output is kept");

    const summarized = events.find((event) => event.type === "context_summarized");
    assert.ok(summarized && summarized.type === "context_summarized" && summarized.summarizedMessages === 3 && !summarized.error);
    assert.equal(result.messages.filter((message) => message.role === "tool").length, 2, "returned transcript is complete");
  });

  it("keeps the system prefix across summarization and appends to the new view", async () => {
    const model = new ScriptedModel([
      callTools(call("1", "big", { n: 1 })), callTools(call("2", "big", { n: 2 })),
      answer("Summary of part one"), callTools(call("3", "small", { n: 3 })), answer("done"),
    ]);
    const { result } = await drive(runAgent({
      agent: new TestAgent(["big", "small"]), model, policy: allowAll, context: {}, input: "Collect parts",
      tools: new ToolRegistry().register(bigTool("big", 3000)).register(bigTool("small", 10)), allowedTools: ["big", "small"],
      contextBudget: { maxChars: 100_000, summarizeAtChars: 5_000, keepRecentChars: 2_000 },
    }));
    assert.equal(result.status, "completed");
    const compressed = model.requests[3]!.messages;
    assert.deepEqual(compressed.slice(0, 2), model.requests[1]!.messages.slice(0, 2));
    assert.ok(compressed[2]!.content.startsWith(SUMMARY_PREFIX));
    const next = model.requests[4]!.messages;
    assert.deepEqual(next.slice(0, compressed.length), compressed);
    assert.deepEqual(next.slice(compressed.length).map(message => message.role), ["assistant", "tool"]);
  });

  it("extends the previous summary instead of starting over", async () => {
    const model = new ScriptedModel([
      callTools(call("1", "big", { n: 1 })),
      callTools(call("2", "big", { n: 2 })),
      { content: "S1", toolCalls: [], finishReason: "stop" },
      callTools(call("3", "big", { n: 3 })),
      { content: "S2", toolCalls: [], finishReason: "stop" },
      answer("done"),
    ]);
    await drive(
      runAgent({
        agent: new TestAgent(["big"]),
        model,
        tools: new ToolRegistry().register(bigTool("big", 3_000)),
        allowedTools: ["big"],
        policy: allowAll,
        context: {},
        input: "go",
        contextBudget: { maxChars: 100_000, summarizeAtChars: 5_000, keepRecentChars: 2_000 },
      }),
    );
    const second = model.requests.filter((request) => isSummarizerRequest(request.messages))[1]!;
    assert.match(second.messages[1]!.content, /Existing summary of even earlier steps:\nS1/);
    assert.ok(!second.messages[1]!.content.includes("CALL big({\"n\":1})"), "already summarized steps are not sent again");
    assert.match(JSON.stringify(model.requests.at(-1)!.messages), /S2/);
  });

  it("falls back to character compaction when summarizing fails, without consuming turns", async () => {
    const model = new ScriptedModel([
      callTools(call("1", "big", { n: 1 })),
      callTools(call("2", "big", { n: 2 })),
      new Error("summarizer unavailable"),
      answer("done"),
    ]);
    const { events, result } = await drive(
      runAgent({
        agent: new TestAgent(["big"]),
        model,
        tools: new ToolRegistry().register(bigTool("big", 3_000)),
        allowedTools: ["big"],
        policy: allowAll,
        context: {},
        input: "go",
        contextBudget: { maxChars: 5_000, keepRecentToolResults: 1, summarizeAtChars: 5_000, keepRecentChars: 2_000 },
        limits: { maxTurns: 3 },
      }),
    );
    assert.equal(result.status, "completed");
    const failed = events.find((event) => event.type === "context_summarized");
    assert.ok(failed && failed.type === "context_summarized" && /summarizer unavailable/.test(failed.error ?? ""));
    const request = events.filter((event) => event.type === "model_request").at(-1);
    assert.ok(request && request.type === "model_request" && request.compaction, "character compaction still applies");
  });

  it("chooses a boundary that never separates a tool call from its result", () => {
    const messages: Message[] = [
      { role: "system", content: "s" },
      { role: "user", content: "u".repeat(10) },
      { role: "assistant", content: "", toolCalls: [{ id: "a", name: "t", arguments: "{}" }, { id: "b", name: "t", arguments: "{}" }] },
      { role: "tool", toolCallId: "a", content: "r".repeat(50) },
      { role: "tool", toolCallId: "b", content: "r".repeat(50) },
      { role: "assistant", content: "", toolCalls: [{ id: "c", name: "t", arguments: "{}" }] },
      { role: "tool", toolCallId: "c", content: "r".repeat(50) },
    ];
    for (let keep = 1; keep < 200; keep += 7) {
      const boundary = summaryBoundary(messages, 1, keep);
      assert.notEqual(messages[boundary]?.role, "tool", `keep=${keep}`);
    }
    assert.equal(summaryBoundary(messages, 1, 60), 2, "the second call alone is shorter than 60, so both calls are kept");
    assert.equal(summaryBoundary(messages, 1, 50), 5);
    assert.equal(summaryBoundary(messages, 1, 10_000), 1, "nothing to summarize when the tail cannot be kept");
  });

  it("validates summary settings", () => {
    assert.throws(() => assertContextBudget({ maxChars: 10, summarizeAtChars: 100, keepRecentChars: 100 }), /smaller than/);
    assert.throws(() => assertContextBudget({ maxChars: 10, summarizeAtChars: 0 }), /positive integer/);
  });
});

describe("sub-agent progress", () => {
  it("forwards the sub-agent's events through the parent's stream before the delegation finishes", async () => {
    class Reader extends TestAgent {
      protected override define() {
        return { ...super.define(), id: "reader", description: "reader agent" };
      }
    }
    const registry = new ToolRegistry().register(bigTool("big", 10)).register(createDelegateTool({ agents: [new Reader(["big"])] }));
    const model = new ScriptedModel([
      callTools(call("p1", DELEGATE_TOOL_NAME, { agent: "reader", task: "read" })),
      callTools(call("c1", "big", { n: 1 })),
      answer("child answer"),
      answer("parent answer"),
    ]);
    const { events } = await drive(
      runAgent({
        agent: new TestAgent(["big", DELEGATE_TOOL_NAME]),
        model,
        tools: registry,
        allowedTools: ["big", DELEGATE_TOOL_NAME],
        policy: allowAll,
        context: {},
        input: "go",
      }),
    );
    const forwarded = events.flatMap((event) => (event.type === "subagent_event" ? [event] : []));
    assert.ok(forwarded.every((event) => event.toolCallId === "p1"));
    assert.deepEqual(
      forwarded.map((event) => event.event.type).filter((type) => type.startsWith("tool_") || type.startsWith("run_")),
      ["run_started", "tool_started", "tool_finished", "run_finished"],
    );
    const lastForwarded = events.lastIndexOf(forwarded.at(-1)!);
    const delegateFinished = events.findIndex((event) => event.type === "tool_finished" && event.toolCallId === "p1");
    assert.ok(lastForwarded < delegateFinished);
  });
});
