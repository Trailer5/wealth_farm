import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { runAgent } from "../src/core/loop.ts";
import { RunRegistry, runStream, type HostedRun, type RunStreamLine } from "../src/host/runs.ts";
import { ndjsonResponse, readJsonRequest, RequestBodyError } from "../src/host/web.ts";
import { allow } from "../src/policy/policy.ts";
import type { ModelAdapter, ModelResponse } from "../src/providers/model.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { answer, call, callTools, ScriptedModel, TestAgent } from "./helpers.ts";

const echoTools = () =>
  new ToolRegistry().register({
    name: "echo",
    description: "echo",
    effect: "read",
    inputSchema: { type: "object", additionalProperties: true, properties: {} },
    execute: () => ({ content: "echoed" }),
  });

function slowModel(): ModelAdapter {
  return {
    generate: (_request, signal) =>
      new Promise<ModelResponse>((resolve, reject) => {
        const timer = setTimeout(() => resolve(answer("late")), 10_000);
        signal.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(signal.reason);
        });
      }),
  };
}

function hosted(model: ModelAdapter, signal: AbortSignal, runId: string, finished: string[]): HostedRun {
  return {
    events: runAgent({
      agent: new TestAgent(["echo"]),
      model,
      tools: echoTools(),
      allowedTools: ["echo"],
      policy: { name: "allow", decide: () => allow() },
      context: {},
      input: "go",
      runId,
      signal,
    }),
    async finish() {
      finished.push(runId);
      return [{ name: "out.txt", mediaType: "text/plain", summary: "", content: "artifact", truncated: false }];
    },
  };
}

async function collect(lines: AsyncGenerator<RunStreamLine>): Promise<RunStreamLine[]> {
  const output: RunStreamLine[] = [];
  for await (const line of lines) output.push(line);
  return output;
}

describe("run registry and stream", () => {
  it("lets owners list and cancel only their own runs", () => {
    const registry = new RunRegistry();
    const alice = registry.open("alice");
    registry.open("bob");
    assert.deepEqual(registry.list("alice").map((run) => run.runId), [alice.runId]);
    assert.equal(registry.cancel("bob", alice.runId), false);
    assert.equal(alice.signal.aborted, false);
    assert.equal(registry.cancel("alice", alice.runId), true);
    assert.equal(alice.signal.aborted, true);
    alice.close();
    assert.equal(registry.cancel("alice", alice.runId), false, "closed runs are gone");
    assert.equal(registry.size, 1);
  });

  it("streams id, events, artifacts and result, and finishes the run exactly once", async () => {
    const finished: string[] = [];
    const run = hosted(new ScriptedModel([callTools(call("1", "echo")), answer("hello")]), new AbortController().signal, "r1", finished);
    const lines = await collect(runStream(run, "r1"));
    assert.deepEqual(lines[0], { kind: "run", runId: "r1" });
    assert.ok(lines.some((line) => line.kind === "event" && line.event.type === "tool_finished"));
    const artifact = lines.find((line) => line.kind === "artifact");
    assert.equal(artifact?.kind === "artifact" && artifact.name, "out.txt");
    const result = lines.at(-1)!;
    assert.ok(result.kind === "result" && result.status === "completed" && result.finalText === "hello");
    assert.equal(result.observations?.usage.total.calls, 2);
    assert.equal(result.observations?.usage.total.inputTokens, result.usage?.inputTokens);
    assert.deepEqual(finished, ["r1"]);
  });

  it("releases the run when the consumer stops early and hides internal errors", async () => {
    const finished: string[] = [];
    const stream = runStream(hosted(slowModel(), AbortSignal.timeout(50), "r2", finished), "r2");
    await stream.next();
    await stream.return(undefined);
    assert.deepEqual(finished, ["r2"]);

    const broken: HostedRun = {
      events: (async function* () {
        throw new Error("secret internal detail");
      })(),
      finish: async () => [],
    };
    const errors: string[] = [];
    const lines = await collect(runStream(broken, "r3", { onError: (_error, context) => errors.push(context) }));
    assert.deepEqual(lines.at(-1), { kind: "result", status: "model_error", finalText: "", error: "run failed" });
    assert.ok(!JSON.stringify(lines).includes("secret internal detail"));
    assert.deepEqual(errors, ["run"]);
  });
});

describe("web adapter", () => {
  const request = (body: string, type = "application/json") => new Request("http://x/", { method: "POST", headers: { "Content-Type": type }, body });

  it("accepts bounded JSON bodies only", async () => {
    assert.deepEqual(await readJsonRequest(request('{"a":1}')), { a: 1 });
    await assert.rejects(readJsonRequest(request("a=1", "application/x-www-form-urlencoded")), (error: RequestBodyError) => error.status === 415);
    await assert.rejects(readJsonRequest(request("{oops")), (error: RequestBodyError) => error.status === 400);
    await assert.rejects(readJsonRequest(request(JSON.stringify({ a: "x".repeat(100) }), "application/json"), 50), (error: RequestBodyError) => error.status === 413);
  });

  it("streams NDJSON and cancels the run when the client goes away", async () => {
    const finished: string[] = [];
    const controller = new AbortController();
    let cancelled = false;
    const response = ndjsonResponse(runStream(hosted(slowModel(), controller.signal, "r4", finished), "r4"), () => {
      cancelled = true;
      controller.abort();
    });
    assert.match(response.headers.get("content-type") ?? "", /ndjson/);
    const reader = response.body!.getReader();
    const first = JSON.parse(new TextDecoder().decode((await reader.read()).value));
    assert.deepEqual(first, { kind: "run", runId: "r4" });
    await reader.cancel();
    for (let attempt = 0; attempt < 50 && finished.length === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(cancelled);
    assert.deepEqual(finished, ["r4"]);
  });
});

describe("token cap", () => {
  it("stops a run once provider-reported usage reaches the cap", async () => {
    const model = new ScriptedModel([callTools(call("1", "echo")), callTools(call("2", "echo")), answer("never")]);
    const iterator = runAgent({
      agent: new TestAgent(["echo"]),
      model,
      tools: echoTools(),
      allowedTools: ["echo"],
      policy: { name: "allow", decide: () => allow() },
      context: {},
      input: "go",
      limits: { maxTokens: 20 },
    });
    let step = await iterator.next();
    while (!step.done) step = await iterator.next();
    assert.equal(step.value.status, "max_tokens");
    assert.equal(model.requests.length, 2, "no model call after the cap is reached");
  });
});
