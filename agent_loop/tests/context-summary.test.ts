import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createDelegateTool, DELEGATE_TOOL_NAME } from "../src/builtin-tools/delegate.ts";
import { assertContextBudget } from "../src/context/compact.ts";
import { SUMMARY_PREFIX, summaryBoundary } from "../src/context/summarize.ts";
import { runAgent, type AgentEvent, type RunResult, type TraceRecord } from "../src/core/loop.ts";
import type { Message } from "../src/core/types.ts";
import { allow, type ToolPolicy } from "../src/policy/policy.ts";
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
  it("writes summaries with the light model when the run has one", async () => {
    const trace: TraceRecord[] = [];
    const model = new ScriptedModel([callTools(call("1", "big", { n: 1 })), callTools(call("2", "big", { n: 2 })), answer("done")]);
    const light = new ScriptedModel([{ content: "Summary.", toolCalls: [], finishReason: "stop", model: "light-resolved", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, cacheReportedInputTokens: 1, cacheWriteInputTokens: 1, reasoningTokens: 1 } }]);
    const { result } = await drive(
      runAgent({
        agent: new TestAgent(["big"]),
        model,
        lightModel: light,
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
