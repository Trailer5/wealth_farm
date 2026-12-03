import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { createDelegateTool, DELEGATE_TOOL_NAME } from "../src/builtin-tools/delegate.ts";
import { runAgent, runToCompletion, type AgentEvent, type TraceRecord } from "../src/core/loop.ts";
import { UsageObserver } from "../src/observability/usage.ts";
import { failedRunsSource, readUsageObservations } from "../src/observability/traces.ts";
import { allow, type ToolPolicy } from "../src/policy/policy.ts";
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
    execute: (input) => ({ content: `${name}:${JSON.stringify(input)}` }),
    ...overrides,
  };
}

class Reader extends TestAgent {
  protected override define() {
    return { ...super.define(), id: "reader", description: "reader agent" };
  }
}

describe("answer at a budget limit", () => {
  it("asks once more without tools and returns that answer with the limit status", async () => {
    const model = new ScriptedModel([callTools(call("1", "look", { n: 1 }), call("2", "look", { n: 2 })), answer("Found n=1; n=2 not checked.")]);
    const result = await runToCompletion({
      agent: new TestAgent(["look"]),
      model,
      tools: new ToolRegistry().register(tool("look")),
      allowedTools: ["look"],
      policy: allowAll,
      context: {},
      input: "look twice",
      limits: { maxToolCalls: 1 },
      answerOnLimit: true,
    });
    assert.equal(result.status, "max_tool_calls");
    assert.equal(result.finalText, "Found n=1; n=2 not checked.");
    const last = model.requests.at(-1)!;
    assert.deepEqual(last.tools, [], "the final request offers no tools");
    assert.match(last.messages.at(-1)!.content, /tool-call limit for this task has been reached/);
    assert.equal(result.usage.inputTokens, 10 + 7, "the extra call is counted");
    assert.equal(result.observations?.usage.total.calls, 2);
    assert.equal(result.observations?.usage.groups.find((group) => group.purpose === "final_answer")?.calls, 1);
  });

  it("keeps the old behaviour unless requested", async () => {
    const model = new ScriptedModel([callTools(call("1", "look"), call("2", "look"))]);
    const result = await runToCompletion({
      agent: new TestAgent(["look"]),
      model,
      tools: new ToolRegistry().register(tool("look")),
      allowedTools: ["look"],
      policy: allowAll,
      context: {},
      input: "x",
      limits: { maxToolCalls: 1 },
    });
    assert.equal(result.status, "max_tool_calls");
    assert.equal(model.requests.length, 1);
  });
});

describe("diagnostics", () => {
  it("reports delivery terminal status and ignores Manager and evaluation traces", async (test) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agent-failed-runs-"));
    test.after(() => rm(root, { force: true, recursive: true }));
    const write = (id: string, records: unknown[]) => writeFile(path.join(root, `${id}.jsonl`), `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
    const failed = { type: "run_terminal", status: "failed" };
    await Promise.all([
      write("delivery", [{ type: "request", origin: "cli" }, { type: "run_finished", runId: "delivery", status: "completed" },
        { type: "output", line: { kind: "result", status: "cancelled", finalText: "x".repeat(40_000) } },
        { type: "run_terminal", status: "cancelled", error: "delivery interrupted" }]),
      write("own-task", [{ type: "request", origin: "manager", input: "x".repeat(5_000) }, failed]),
      write("legacy-task", [{ type: "request", input: "[Manager task T-0001] test" }, failed]),
      write("evaluation", [{ type: "request", origin: "evaluation" }, failed]),
      write("legacy", [{ type: "run_finished", runId: "legacy", status: "completed" }]),
    ]);
    const source = failedRunsSource({ directory: root });
    assert.equal(await source.collect(new AbortController().signal), "Runs by final status: cancelled 1, completed 1.\n- delivery.jsonl: cancelled (delivery interrupted)");
    await assert.rejects(source.collect(AbortSignal.abort(new Error("cancel discovery"))), /cancel discovery/);
  });

  it("reads portable traces with time filters and never counts run summaries twice", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agent-observations-"));
    try {
      const records = [
        { type: "run_started", runId: "r1", agentId: "worker" },
        { type: "model_call", runId: "r1", at: "2026-11-19T00:00:00Z", model: "main", purpose: "turn", usage: { inputTokens: 100, outputTokens: 10, cachedInputTokens: 90 } },
        { type: "run_finished", runId: "r1", usage: { inputTokens: 100 }, observations: { usage: { total: { calls: 1 } } } },
        { type: "model_call", runId: "r1", at: "2026-11-20T00:00:00Z", usage: { inputTokens: 900, outputTokens: 10 } },
      ];
      await writeFile(path.join(root, "run.jsonl"), records.map((record) => JSON.stringify(record)).join("\n") + "\n{partial");
      const observed = await readUsageObservations({ directories: [root, root], since: "2026-11-19", until: "2026-11-20" });
      assert.equal(observed.files, 1);
      assert.equal(observed.invalidLines, 1);
      assert.equal(observed.total.calls, 1);
      assert.equal(observed.total.overallCacheHitRate, 0.9);
      assert.equal(observed.groups[0]!.agent, "worker");
      await assert.rejects(readUsageObservations({ directories: [root], since: "invalid" }), /Invalid date/);
      await assert.rejects(readUsageObservations({ directories: [root], since: "2026-11-20", until: "2026-11-19" }), /earlier/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("automatically records observations without a trace sink and includes delegates once", async () => {
    const registry = new ToolRegistry().register(createDelegateTool({ agents: [new Reader([])] }));
    const model = new ScriptedModel([
      { ...callTools(call("d1", DELEGATE_TOOL_NAME, { agent: "reader", task: "read" })), model: "main", usage: { inputTokens: 100, outputTokens: 10, cachedInputTokens: 90 } },
      { ...answer("child"), model: "light", usage: { inputTokens: 200, outputTokens: 20, cachedInputTokens: 0 } },
      { ...answer("parent"), model: "main", usage: { inputTokens: 300, outputTokens: 30 } },
    ]);
    const result = await runToCompletion({ agent: new TestAgent([DELEGATE_TOOL_NAME]), model, tools: registry, allowedTools: [DELEGATE_TOOL_NAME], policy: allowAll, context: {}, input: "go" });
    const observed = result.observations!.usage;
    assert.equal(observed.total.calls, 3);
    assert.equal(observed.total.inputTokens, result.usage.inputTokens);
    assert.equal(observed.total.cachedInputTokens, result.usage.cachedInputTokens);
    assert.equal(observed.total.cacheReportedInputTokens, result.usage.cacheReportedInputTokens);
    assert.equal(observed.total.reportedCacheHitRate, 90 / 300);
    assert.equal(observed.total.overallCacheHitRate, null);
    assert.deepEqual(observed.groups.map((group) => [group.agent, group.model, group.calls]), [["test", "main", 2], ["reader", "light", 1]]);
    assert.ok(!JSON.stringify(observed).includes("read\""), "observation does not copy tool arguments");
  });

  it("observes cache usage independently of a host and ignores cumulative run records", () => {
    const observer = new UsageObserver();
    observer.observe({ type: "run_started", runId: "parent", agentId: "worker" });
    const record = { type: "model_call", runId: "parent", model: "main", purpose: "turn", at: "2026-11-19T00:00:00Z" };
    observer.observe({ ...record, usage: { inputTokens: 100, outputTokens: 10, cachedInputTokens: 90 } });
    observer.observe({ ...record, usage: { inputTokens: 200, outputTokens: 20 } });
    observer.observe({ ...record, usage: { inputTokens: 300, outputTokens: 30, cachedInputTokens: 0 } });
    observer.observe({ type: "run_finished", usage: { inputTokens: 600, outputTokens: 60, cachedInputTokens: 90 } });
    const observed = observer.snapshot();
    assert.equal(observed.total.calls, 3);
    assert.equal(observed.total.inputTokens, 600);
    assert.equal(observed.total.cachedInputTokens, 90);
    assert.equal(observed.total.reportedCacheHitRate, 90 / 400);
    assert.equal(observed.total.tokenCoverage, 400 / 600);
    assert.equal(observed.total.overallCacheHitRate, null);
    assert.equal(observed.groups[0]!.agent, "worker");
    observed.total.inputTokens = 0;
    assert.equal(observer.snapshot().total.inputTokens, 600, "snapshots do not mutate the observer");
  });

  it("records tool arguments, outputs and model replies, including those of sub-agents", async () => {
    const records: (TraceRecord & { at: string })[] = [];
    const events: AgentEvent[] = [];
    const registry = new ToolRegistry()
      .register(tool("look"))
      .register(tool("broken", { execute: () => ({ content: "Error: database offline", isError: true }) }))
      .register(createDelegateTool({ agents: [new Reader(["look"])] }));
    const model = new ScriptedModel([
      callTools(call("p1", "broken"), call("p2", DELEGATE_TOOL_NAME, { agent: "reader", task: "read it" })),
      callTools(call("c1", "look", { n: 7 })),
      answer("child says 7"),
      answer("parent done"),
    ]);
    const iterator = runAgent({
      agent: new TestAgent(["look", "broken", DELEGATE_TOOL_NAME]),
      model,
      tools: registry,
      allowedTools: ["look", "broken", DELEGATE_TOOL_NAME],
      policy: allowAll,
      context: {},
      input: "go",
      runId: "parent",
      trace: (record) => records.push(record),
    });
    for (let step = await iterator.next(); !step.done; step = await iterator.next()) events.push(step.value);

    const failed = events.find((event) => event.type === "tool_finished" && event.name === "broken");
    assert.ok(failed && failed.type === "tool_finished" && failed.error === "Error: database offline", "failure reason is visible in events");

    const runs = records.filter((record) => record.type === "run_started");
    assert.deepEqual(runs.map((record) => [record.runId, record.type === "run_started" && record.parentRunId]), [["parent", undefined], ["parent/p2", "parent"]]);
    const childTool = records.find((record) => record.type === "tool_call" && record.runId === "parent/p2");
    assert.ok(childTool && childTool.type === "tool_call" && childTool.arguments === '{"n":7}' && childTool.output === 'look:{"n":7}');
    const firstCall = records.find((record) => record.type === "model_call" && record.runId === "parent");
    assert.ok(firstCall && firstCall.type === "model_call" && firstCall.toolCalls?.length === 2 && firstCall.messagesSent === 2);
    assert.ok(records.every((record) => typeof record.at === "string"));
    assert.deepEqual(records.filter((record) => record.type === "run_finished").map((record) => record.runId), ["parent/p2", "parent"]);
    const final = [...records].reverse().find((record) => record.type === "run_finished");
    assert.ok(final?.type === "run_finished");
    assert.equal(final.observations?.usage.total.calls, 4);
    assert.equal(final.observations?.usage.total.inputTokens, final.usage.inputTokens);
  });

  it("never lets a failing trace sink break the run", async () => {
    const result = await runToCompletion({
      agent: new TestAgent([]),
      model: new ScriptedModel([answer("ok")]),
      tools: new ToolRegistry(),
      allowedTools: [],
      policy: allowAll,
      context: {},
      input: "x",
      trace: () => {
        throw new Error("disk full");
      },
    });
    assert.equal(result.status, "completed");
    assert.equal(result.observations?.usage.total.calls, 1);
  });
});

describe("delegation at the sub-agent budget", () => {
  it("returns the sub-agent's partial answer as a usable result and tells it its budget", async () => {
    const registry = new ToolRegistry().register(tool("look")).register(createDelegateTool({ agents: [new Reader(["look"])] }));
    const model = new ScriptedModel([
      callTools(call("p1", DELEGATE_TOOL_NAME, { agent: "reader", task: "read everything", maxToolCalls: 2 })),
      callTools(call("c1", "look", { n: 1 }), call("c2", "look", { n: 2 }), call("c3", "look", { n: 3 })),
      answer("Read 1 and 2; 3 unread."),
      answer("parent done"),
    ]);
    const result = await runToCompletion({
      agent: new TestAgent(["look", DELEGATE_TOOL_NAME]),
      model,
      tools: registry,
      allowedTools: ["look", DELEGATE_TOOL_NAME],
      policy: allowAll,
      context: {},
      input: "go",
    });
    assert.match(model.requests[1]!.messages.at(-1)!.content, /\[Budget for this task: at most 2 tool calls/);
    const delegated = result.messages.find((message) => message.role === "tool")!;
    const summary = JSON.parse(delegated.content);
    assert.equal(summary.status, "max_tool_calls");
    assert.equal(summary.answer, "Read 1 and 2; 3 unread.");
    assert.match(summary.note, /may be incomplete/);
    assert.equal(result.status, "completed");
  });

  it("lets the model request up to the configured default budget", () => {
    const schemaMax = (options: { defaultToolCalls?: number }) =>
      (createDelegateTool({ agents: [new Reader([])], ...options }).inputSchema.properties as Record<string, { maximum?: number }>).maxToolCalls!.maximum;
    assert.equal(schemaMax({}), 50);
    assert.equal(schemaMax({ defaultToolCalls: 100 }), 100);
  });
});
