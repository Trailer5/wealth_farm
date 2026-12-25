import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extendAgent } from "../src/agents/base-agent.ts";
import { runAgent, runToCompletion, type AgentEvent, type RunOptions, type TraceRecord } from "../src/core/loop.ts";
import type { Message } from "../src/core/types.ts";
import { allow, deny, type ToolPolicy } from "../src/policy/policy.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import type { ToolDefinition } from "../src/tools/tool.ts";
import { answer, call, callTools, ScriptedModel, TestAgent } from "./helpers.ts";

type Context = { readonly userHandle: string };

const allowAll: ToolPolicy<Context> = { name: "test-allow", decide: () => allow() };

function echoTool(overrides: Partial<ToolDefinition<Context>> = {}): ToolDefinition<Context> {
  return {
    name: "echo",
    description: "Echo text",
    effect: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["text"],
      properties: { text: { type: "string", maxLength: 100 } },
    },
    execute: (input) => ({ content: `echo:${input.text}` }),
    ...overrides,
  };
}

function options(
  model: ScriptedModel,
  tools: ToolDefinition<Context>[],
  overrides: Partial<RunOptions<Context>> = {},
): RunOptions<Context> {
  const registry = new ToolRegistry<Context>();
  for (const tool of tools) registry.register(tool);
  return {
    agent: new TestAgent(tools.map((tool) => tool.name)),
    model,
    tools: registry,
    allowedTools: tools.map((tool) => tool.name),
    policy: allowAll,
    context: { userHandle: "hidden-handle" },
    input: "do it",
    runId: "run-1",
    ...overrides,
  };
}

function toolMessages(messages: readonly Message[]) {
  return messages.filter((message) => message.role === "tool");
}

function assertEveryCallAnswered(messages: readonly Message[]) {
  const answered = new Set(toolMessages(messages).map((message) => message.toolCallId));
  for (const message of messages) {
    if (message.role === "assistant") for (const toolCall of message.toolCalls) assert.ok(answered.has(toolCall.id), toolCall.id);
  }
}

describe("runAgent", () => {
  it("applies host updates after the tool batch without persisting temporary instructions", async () => {
    const model = new ScriptedModel([
      callTools(call("one", "echo", { text: "a" }), call("two", "echo", { text: "b" })),
      callTools(call("three", "echo", { text: "c" })), answer("done"),
    ]);
    let turn = 0;
    const result = await runToCompletion(options(model, [echoTool()], { control: {
      beforeTurn: () => ++turn === 2 ? { userMessages: ["first", "second"] } : turn === 3 ? { instruction: "finish now" } : {},
      allowAuxiliaryCall: () => true,
    } }));
    assert.deepEqual(model.requests[1].messages.slice(-4).map(message => message.role), ["tool", "tool", "user", "user"]);
    assert.deepEqual(model.requests[2].messages[0], { role: "system", content: "finish now" });
    assert.equal(model.requests[2].messages.filter(message => message.content === "first").length, 1);
    assert.equal(result.messages.some(message => message.content === "finish now"), false);
    assert.equal(result.messages.filter(message => message.content === "second").length, 1);
  });

  it("does not spend an extra answer call when the host blocks auxiliary calls", async () => {
    const model = new ScriptedModel([callTools(call("one", "echo", { text: "a" })), answer("extra")]);
    await runToCompletion(options(model, [echoTool()], { answerOnLimit: true, limits: { maxTurns: 1 },
      control: { beforeTurn: () => ({}), allowAuxiliaryCall: () => false } }));
    assert.equal(model.requests.length, 1);
  });

  it("tracks the base role separately from per-run material and exposed tools", async () => {
    const capture = async (input: string, allowedTools: string[]) => {
      const records: TraceRecord[] = [];
      const agent = extendAgent(new TestAgent(["echo"]), { instructions: ["Available skills"] });
      const model = new ScriptedModel([answer("ok")]);
      await runToCompletion(options(model, [echoTool()], {
        agent: extendAgent(agent, { instructions: [input] }), input, allowedTools, trace: record => records.push(record),
      }));
      const started = records.find(record => record.type === "run_started");
      assert.ok(started?.roleFingerprint && started.configFingerprint);
      assert.ok(!JSON.stringify(model.requests).includes(started.roleFingerprint));
      return started;
    };
    const first = await capture("one", ["echo"]);
    const second = await capture("two", ["echo"]);
    const restricted = await capture("one", []);
    assert.equal(first.roleFingerprint, second.roleFingerprint);
    assert.equal(first.configFingerprint, second.configFingerprint);
    assert.notEqual(first.configFingerprint, restricted.configFingerprint);
  });

  it("sums reported cache metrics without treating unreported input as cache misses", async () => {
    const trace: TraceRecord[] = [];
    const model = new ScriptedModel([
      { ...callTools(call("c1", "echo", { text: "a" })), model: "main-resolved", usage: { inputTokens: 100, outputTokens: 5, cachedInputTokens: 90, cacheReportedInputTokens: 100, cacheWriteInputTokens: 10, reasoningTokens: 3 } },
      { ...callTools(call("c2", "echo", { text: "b" })), usage: { inputTokens: 200, outputTokens: 5 } },
      { ...answer("done"), usage: { inputTokens: 300, outputTokens: 5, cachedInputTokens: 0, cacheReportedInputTokens: 300, cacheWriteInputTokens: 0, reasoningTokens: 0 } },
    ]);
    const result = await runToCompletion(options(model, [echoTool()], { trace: (record) => trace.push(record) }));
    assert.deepEqual(result.usage, { inputTokens: 600, outputTokens: 15, cachedInputTokens: 90, cacheReportedInputTokens: 400, cacheWriteInputTokens: 10, reasoningTokens: 3 });
    const calls = trace.filter((record) => record.type === "model_call");
    assert.equal(calls[0]?.model, "main-resolved");
    assert.equal(calls[0]?.usage?.cachedInputTokens, 90);
    assert.equal(calls[1]?.usage?.cachedInputTokens, undefined);
    assert.equal(calls[2]?.usage?.cachedInputTokens, 0);
    assert.deepEqual(trace.find((record) => record.type === "run_finished")?.usage, result.usage);
  });

  it("completes a tool round trip with trusted context hidden from the model", async () => {
    let seenContext: Context | undefined;
    const model = new ScriptedModel([callTools(call("c1", "echo", { text: "hi" })), answer("done")]);
    const events: AgentEvent[] = [];
    const result = await runToCompletion(
      options(model, [echoTool({ execute: (input, execution) => ((seenContext = execution.context), { content: `echo:${input.text}` }) })]),
      (event) => events.push(event),
    );

    assert.equal(result.status, "completed");
    assert.equal(result.finalText, "done");
    assert.deepEqual(seenContext, { userHandle: "hidden-handle" });
    assert.equal(result.turns, 2);
    assert.equal(result.toolCalls, 1);
    assert.deepEqual(result.usage, { inputTokens: 17, outputTokens: 8 });
    assert.deepEqual(toolMessages(result.messages), [{ role: "tool", toolCallId: "c1", content: "echo:hi" }]);
    assert.equal(result.messages[0]?.role, "system");
    assert.ok(!JSON.stringify(model.requests).includes("hidden-handle"));
    assert.deepEqual(
      events.map((event) => event.type),
      ["run_started", "model_request", "model_response", "tool_started", "tool_finished", "model_request", "model_response", "run_finished"],
    );
  });

  it("exposes only tools allowed by both the agent and the host", async () => {
    let executed = false;
    const secret = echoTool({ name: "secret", execute: () => ((executed = true), { content: "secret" }) });
    const model = new ScriptedModel([callTools(call("c1", "secret", { text: "x" })), answer("ok")]);
    const result = await runToCompletion(options(model, [echoTool(), secret], { allowedTools: ["echo"] }));

    assert.deepEqual(model.requests[0]?.tools.map((tool) => tool.name), ["echo"]);
    assert.equal(executed, false);
    assert.match(toolMessages(result.messages)[0]?.content ?? "", /not available/);
  });

  it("rejects invalid JSON and schema violations without executing", async () => {
    let executions = 0;
    const tool = echoTool({ execute: () => ((executions += 1), { content: "x" }) });
    const model = new ScriptedModel([
      callTools(call("c1", "echo", "{not json"), call("c2", "echo", { text: 5 }), call("c3", "echo", { text: "a", extra: true })),
      answer("ok"),
    ]);
    const result = await runToCompletion(options(model, [tool]));
    const contents = toolMessages(result.messages).map((message) => message.content);

    assert.equal(executions, 0);
    assert.match(contents[0] ?? "", /not valid JSON/);
    assert.match(contents[1] ?? "", /\$\.text: expected string/);
    assert.match(contents[2] ?? "", /\$\.extra: is not allowed/);
  });

  it("denies automatically through tool authorization and run policy, failing closed on errors", async () => {
    let executions = 0;
    const guarded = echoTool({
      authorize: (input) => (input.text === "blocked" ? deny("resource not permitted") : allow()),
      execute: () => ((executions += 1), { content: "ran" }),
    });
    const throwingPolicy: ToolPolicy<Context> = {
      name: "flaky",
      decide: ({ input }) => {
        if (input.text === "boom") throw new Error("classifier offline");
        return allow();
      },
    };
    const model = new ScriptedModel([
      callTools(call("c1", "echo", { text: "blocked" }), call("c2", "echo", { text: "boom" }), call("c3", "echo", { text: "fine" })),
      answer("ok"),
    ]);
    const events: AgentEvent[] = [];
    const result = await runToCompletion(options(model, [guarded], { policy: throwingPolicy }), (event) => events.push(event));
    const contents = toolMessages(result.messages).map((message) => message.content);

    assert.equal(executions, 1);
    assert.match(contents[0] ?? "", /permission denied: resource not permitted/);
    assert.match(contents[1] ?? "", /permission denied: policy flaky failed/);
    assert.equal(contents[2], "ran");
    assert.deepEqual(
      events.flatMap((event) => (event.type === "tool_finished" ? [event.status] : [])),
      ["denied", "denied", "succeeded"],
    );
  });

  it("times out slow tools, signals them, and warns about unknown side effects for writes", async () => {
    let aborted = false;
    const slow = echoTool({
      effect: "write",
      timeoutMs: 20,
      execute: (_input, execution) =>
        new Promise((resolve) => {
          execution.signal.addEventListener("abort", () => {
            aborted = true;
            resolve({ content: "late" });
          });
        }),
    });
    const model = new ScriptedModel([callTools(call("c1", "echo", { text: "x" })), answer("ok")]);
    const result = await runToCompletion(options(model, [slow]));

    assert.equal(result.status, "completed");
    assert.equal(aborted, true);
    assert.match(toolMessages(result.messages)[0]?.content ?? "", /timed out after 20ms.*side effects are unknown/);
  });

  it("reports thrown tool errors and truncates long output", async () => {
    const failing = echoTool({ name: "fail", execute: () => Promise.reject(new Error("disk full")) });
    const long = echoTool({ name: "long", maxResultChars: 10, execute: () => ({ content: "x".repeat(50) }) });
    const model = new ScriptedModel([callTools(call("c1", "fail", { text: "a" }), call("c2", "long", { text: "b" })), answer("ok")]);
    const result = await runToCompletion(options(model, [failing, long]));
    const contents = toolMessages(result.messages).map((message) => message.content);

    assert.equal(contents[0], "Error: disk full");
    assert.equal(contents[1], `${"x".repeat(10)}\n[output truncated: 10 of 50 characters shown]`);
  });

  it("stops at the turn limit", async () => {
    const model = new ScriptedModel([callTools(call("c1", "echo", { text: "a" })), callTools(call("c2", "echo", { text: "b" }))]);
    const result = await runToCompletion(options(model, [echoTool()], { limits: { maxTurns: 2 } }));

    assert.equal(result.status, "max_turns");
    assert.equal(model.requests.length, 2);
    assertEveryCallAnswered(result.messages);
  });

  it("stops at the tool call limit and answers every pending call", async () => {
    const model = new ScriptedModel([
      callTools(call("c1", "echo", { text: "a" }), call("c2", "echo", { text: "b" }), call("c3", "echo", { text: "c" })),
    ]);
    const result = await runToCompletion(options(model, [echoTool()], { limits: { maxToolCalls: 1 } }));

    assert.equal(result.status, "max_tool_calls");
    assert.equal(result.toolCalls, 1);
    assertEveryCallAnswered(result.messages);
  });

  it("stops when the same failing call repeats", async () => {
    const failing = echoTool({ execute: () => ({ content: "nope", isError: true }) });
    const repeat = () => callTools(call(crypto.randomUUID(), "echo", { text: "same" }));
    const model = new ScriptedModel([repeat(), repeat(), repeat(), answer("never")]);
    const result = await runToCompletion(options(model, [failing]));

    assert.equal(result.status, "no_progress");
    assert.equal(model.requests.length, 3);
  });

  it("cancels during a tool call and keeps the transcript consistent", async () => {
    const controller = new AbortController();
    const blocking = echoTool({
      execute: () => {
        controller.abort();
        return new Promise(() => undefined);
      },
    });
    const model = new ScriptedModel([callTools(call("c1", "echo", { text: "a" }), call("c2", "echo", { text: "b" }))]);
    const result = await runToCompletion(options(model, [blocking], { signal: controller.signal }));

    assert.equal(result.status, "cancelled");
    assertEveryCallAnswered(result.messages);
  });

  it("does not call the model when already cancelled", async () => {
    const model = new ScriptedModel([answer("never")]);
    const result = await runToCompletion(options(model, [echoTool()], { signal: AbortSignal.abort() }));

    assert.equal(result.status, "cancelled");
    assert.equal(model.requests.length, 0);
  });

  it("times out the whole run while waiting for the model", async () => {
    const model = new ScriptedModel([() => new Promise(() => undefined)]);
    const result = await runToCompletion(options(model, [echoTool()], { limits: { maxDurationMs: 20 } }));

    assert.equal(result.status, "timeout");
  });

  it("classifies model failures, protocol errors, and truncated answers", async () => {
    const failed = await runToCompletion(options(new ScriptedModel([new Error("HTTP 503")]), [echoTool()]));
    assert.equal(failed.status, "model_error");
    assert.equal(failed.error, "HTTP 503");

    const duplicate = await runToCompletion(
      options(new ScriptedModel([callTools(call("same", "echo", { text: "a" }), call("same", "echo", { text: "b" }))]), [echoTool()]),
    );
    assert.equal(duplicate.status, "protocol_error");
    assertEveryCallAnswered(duplicate.messages);

    const truncated = await runToCompletion(
      options(new ScriptedModel([{ content: "partial", toolCalls: [], finishReason: "length" }]), [echoTool()]),
    );
    assert.equal(truncated.status, "incomplete");
    assert.equal(truncated.finishReason, "length");
  });

  it("continues from prior history", async () => {
    const model = new ScriptedModel([answer("second")]);
    const history: Message[] = [
      { role: "user", content: "first" },
      { role: "assistant", content: "reply", toolCalls: [] },
    ];
    await runToCompletion(options(model, [echoTool()], { history, input: "again" }));

    assert.deepEqual(
      model.requests[0]?.messages.map((message) => message.role),
      ["system", "user", "assistant", "user"],
    );
  });

  it("rejects invalid configuration before calling the model", async () => {
    const model = new ScriptedModel([answer("never")]);
    const registry = new ToolRegistry<Context>();
    const base = options(model, []);

    await assert.rejects(runAgent({ ...base, agent: new TestAgent(["missing"]), tools: registry }).next(), /unregistered tool "missing"/);
    await assert.rejects(runAgent({ ...base, history: [{ role: "system", content: "override" }] }).next(), /system messages/);
    await assert.rejects(runAgent({ ...base, limits: { maxTurns: 0 } }).next(), /maxTurns/);
    assert.equal(model.requests.length, 0);
  });
});
