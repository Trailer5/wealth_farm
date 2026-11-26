import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { compactMessages, OMITTED_TOOL_OUTPUT } from "../src/context/compact.ts";
import { runToCompletion, type AgentEvent } from "../src/core/loop.ts";
import type { Message } from "../src/core/types.ts";
import { allow } from "../src/policy/policy.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { answer, call, callTools, ScriptedModel, TestAgent } from "./helpers.ts";

const big = (label: string) => `${label}:${"x".repeat(1000)}`;

function turn(index: number): Message[] {
  return [
    { role: "user", content: `question ${index}` },
    { role: "assistant", content: "", toolCalls: [{ id: `t${index}`, name: "read", arguments: "{}" }] },
    { role: "tool", toolCallId: `t${index}`, content: big(`out${index}`) },
    { role: "assistant", content: `answer ${index}`, toolCalls: [] },
  ];
}

function assertPaired(messages: readonly Message[]) {
  const results = new Set(messages.flatMap((message) => (message.role === "tool" ? [message.toolCallId] : [])));
  const calls = new Set(messages.flatMap((message) => (message.role === "assistant" ? message.toolCalls.map((c) => c.id) : [])));
  assert.deepEqual([...results].sort(), [...calls].sort());
}

describe("compactMessages", () => {
  const messages: Message[] = [{ role: "system", content: "sys" }, ...turn(1), ...turn(2), ...turn(3)];

  it("returns messages unchanged within budget", () => {
    const result = compactMessages(messages, { maxChars: 100_000 });
    assert.deepEqual(result.messages, messages);
    assert.equal(result.omittedToolOutputs, 0);
  });

  it("omits the oldest tool outputs first and keeps recent ones", () => {
    const result = compactMessages(messages, { maxChars: 1_300, keepRecentToolResults: 1 });
    const outputs = result.messages.flatMap((message) => (message.role === "tool" ? [message.content] : []));
    assert.deepEqual(outputs.slice(0, 2), [OMITTED_TOOL_OUTPUT, OMITTED_TOOL_OUTPUT]);
    assert.equal(outputs[2], big("out3"));
    assert.equal(result.droppedMessages, 0);
    assertPaired(result.messages);
  });

  it("drops whole early turns when omission is not enough, never the latest turn or system prompt", () => {
    const result = compactMessages(messages, { maxChars: 1_100, keepRecentToolResults: 1 });
    assert.equal(result.messages[0]?.role, "system");
    assert.equal(result.messages[1]?.role, "user");
    assert.equal(result.messages[1]?.content, "question 3");
    assert.equal(result.droppedMessages, 8);
    assertPaired(result.messages);
  });

  it("rejects invalid budgets", () => {
    assert.throws(() => compactMessages(messages, { maxChars: 0 }), /maxChars/);
  });
});

describe("runAgent context budget", () => {
  it("compacts what is sent to the model while keeping the full transcript", async () => {
    const registry = new ToolRegistry<undefined>().register({
      name: "read",
      description: "Read",
      effect: "read",
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
      execute: () => ({ content: big("fresh") }),
    });
    const model = new ScriptedModel([callTools(call("c1", "read")), callTools(call("c2", "read")), answer("done")]);
    const events: AgentEvent[] = [];
    const result = await runToCompletion(
      {
        agent: new TestAgent(["read"]),
        model,
        tools: registry,
        allowedTools: ["read"],
        policy: { name: "allow", decide: () => allow() },
        context: undefined,
        input: "go",
        contextBudget: { maxChars: 1_500, keepRecentToolResults: 1 },
      },
      (event) => events.push(event),
    );

    const sentOutputs = model.requests[2]?.messages.flatMap((message) => (message.role === "tool" ? [message.content] : []));
    assert.deepEqual(sentOutputs, [OMITTED_TOOL_OUTPUT, big("fresh")]);
    assert.ok(result.messages.filter((message) => message.role === "tool").every((message) => message.content === big("fresh")));
    assert.deepEqual(
      events.flatMap((event) => (event.type === "model_request" ? [event.compaction?.omittedToolOutputs ?? 0] : [])),
      [0, 0, 1],
    );
  });
});
