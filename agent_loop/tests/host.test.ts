import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { describe, it, type TestContext } from "node:test";

import { createLocalAgentBackend, parseHostConfig } from "../node/backend.ts";
import { runAgent } from "../src/core/loop.ts";
import { createSQLiteConversationStore } from "../src/host/conversations/sqlite.ts";

import { STALE_CLAIM_MS } from "../src/host/conversations/store.ts";
import { executeHostedRun } from "../src/host/execute.ts";
import { RunRegistry, runStream, type HostedRun, type RunStreamLine } from "../src/host/runs.ts";
import { ndjsonResponse, readJsonRequest, RequestBodyError } from "../src/host/web.ts";
import { conversationMessages, createAgentBackend, createAgentHttpHandler, effectPolicy, ManagerStore, parseAgentRunBody, startWorkspaceWorker, WorkspaceAgent, WorkspaceManager, type ChatTurn } from "../src/index.ts";
import { allow } from "../src/policy/policy.ts";
import type { ModelAdapter, ModelResponse } from "../src/providers/model.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { answer, call, callTools, ScriptedModel, TestAgent } from "./helpers.ts";

it("worker checkpoints follow successful claims and never appear in conversation details", async context => {
  const root = await mkdtemp(join(tmpdir(), "worker-checkpoint-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "worker.sqlite");
  const store = createSQLiteConversationStore(file);
  const claim = { conversationId: "private", userId: "one", agent: "worker", runId: "first", now: new Date(), sessionScope: "group" };
  await store.claim(claim);
  const exchange = { ...claim, input: "input", answer: "ok", run: { runId: "first", status: "completed", startedAt: claim.now, finishedAt: claim.now, artifacts: [] } };
  const checkpoint = { runId: "first", signature: "scope", messages: [{ role: "user" as const, content: "private evidence" }] };
  await store.complete({ ...exchange, checkpoint });
  assert.doesNotMatch(JSON.stringify(await store.get("one", "private")), /private evidence/);
  const reopened = createSQLiteConversationStore(file);
  assert.equal(reopened.inspectSession("private", "one", "changed", "first").available, false);
  assert.match(reopened.inspectSession("private", "one", "group", "first").detail, /16 chars/);
  await assert.rejects(reopened.claim({ ...claim, userId: "other" }), /not found/);
  await assert.rejects(reopened.claim({ ...claim, sessionScope: "changed" }), /access changed/);
  await assert.rejects(reopened.claim({ ...claim, expectedRunId: "old" }), /unavailable/);
  assert.deepEqual((await reopened.claim({ ...claim, runId: "second", expectedRunId: "first" })).checkpoint, checkpoint);
  assert.equal(reopened.inspectSession("private", "one", "group", "first").available, false);
  await assert.rejects(store.claim({ ...claim, runId: "third" }), /another run/);
  await reopened.complete({ ...exchange, runId: "second", run: { ...exchange.run, runId: "second", status: "failed" } });
  assert.equal((await store.claim({ ...claim, runId: "third" })).checkpoint, undefined);
});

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

it("keeps child stdout on protocol and runs cleanup on SIGTERM", { timeout: 5000 }, async (test) => {
  const entry = import.meta.resolve("../src/index.ts");
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", `
    import { runProcessEntry } from ${JSON.stringify(entry)};
    process.exitCode = await runProcessEntry({ async *execute(request, signal) {
      if (request.input !== "test") throw new Error("bad request");
      console.log("diagnostic");
      const keepAlive = setInterval(() => {}, 1000);
      try {
        const cancelled = new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        yield { kind: "run", runId: "child" };
        await cancelled;
        yield { kind: "result", status: "cancelled", finalText: "" };
      } finally { clearInterval(keepAlive); console.info("cleanup"); }
    }});
  `]);
  test.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  const closed = once(child, "close");
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (text) => { stderr += text; });
  const output: unknown[] = [];
  child.stdin.end(JSON.stringify({ input: "test" }));
  for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
    output.push(JSON.parse(line));
    if (output.length === 1) child.kill("SIGTERM");
  }
  assert.deepEqual(await closed, [0, null]);
  assert.deepEqual(output, [{ kind: "run", runId: "child" }, { kind: "result", status: "cancelled", finalText: "" }]);
  assert.equal(stderr.trim(), "diagnostic\ncleanup");
});

async function preview(test: TestContext, ...args: string[]) {
  const child = spawn(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "onboarding/web/server.ts", "--port", "0", ...args], {
    cwd: new URL("../", import.meta.url), env: {}, stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "close");
  const output = createInterface({ input: child.stdout });
  test.after(async () => {
    output.close();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await exited;
  });
  const url = await Promise.race([
    once(output, "line").then(([line]) => `http://127.0.0.1:${new URL(line.slice(line.indexOf("http://"))).port}`),
    exited.then(([code]) => { throw new Error(`Web fixture stopped (${code})`); }),
  ]);
  return (path: string, init?: RequestInit) => fetch(url + path, init);
}

const post = (body: object) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

it("serves standalone Chat and Manager against the public backend without model credentials", { timeout: 10000 }, async (test) => {
  const request = await preview(test);
  for (const [path, title] of [["/chat.html", "Agent Chat"], ["/manager.html", "Manager"]]) {
    const response = await request(path);
    assert.equal(response.status, 200);
    assert.ok((await response.text()).includes(`<h1>${title}</h1>`));
  }
  assert.equal((await request("/server.ts")).status, 404);
  assert.equal((await request("/instructions.ts")).status, 404);
  assert.equal((await request("/node_modules/markdown-it/package.json")).status, 404);
  assert.equal((await request("/markdown-it.min.js")).status, 200);
  assert.equal((await request("/api/runs", { ...post({ input: "test" }), headers: { ...post({}).headers, origin: "https://example.test" } })).status, 403);
  const conversationId = randomUUID();
  const response = await request("/api/runs", post({ input: "test fixture", conversationId }));
  assert.equal(response.status, 200);
  const lines = (await response.text()).trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(lines.some((line) => line.event?.type === "model_delta"));
  assert.equal(lines.at(-1).status, "completed");
  const { conversation } = await (await request(`/api/conversations/${conversationId}`)).json() as { conversation: { messages: unknown[] } };
  assert.equal(conversation.messages.length, 2);
  const live = await request("/api/runs", post({ input: "cancel fixture", conversationId }));
  const reader = live.body!.getReader();
  const decoder = new TextDecoder();
  let wire = "";
  while (!wire.includes("\n")) {
    const chunk = await reader.read();
    assert.ok(!chunk.done, "stream has an initial run line");
    wire += decoder.decode(chunk.value, { stream: true });
  }
  const { runId } = JSON.parse(wire.split("\n")[0]);
  assert.equal((await request(`/api/runs/${runId}`, { method: "DELETE" })).status, 202);
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    wire += decoder.decode(chunk.value, { stream: true });
  }
  assert.equal(JSON.parse((wire + decoder.decode()).trim().split("\n").at(-1)!).status, "cancelled");
  const overview = await (await request("/api/manager")).json() as { reports: { attention: { id: string }[] } };
  const reportPath = `/api/manager/reports/${overview.reports.attention[0].id}`;
  const query = new URLSearchParams({ report: overview.reports.attention[0].id });
  const code = () => request(`/api/manager/code?${query}`);
  const { deliveries } = await (await code()).json() as { deliveries: { name: string }[] };
  query.set("branch", deliveries[0]!.name);
  query.set("file", "handoff.md");
  const { file } = await (await code()).json() as { file: { original: string; modified: string } };
  assert.notEqual(file.original, file.modified);
  query.set("file", "server.ts");
  assert.equal((await code()).status, 404);
  const report = await (await request(reportPath)).json() as { tag: string; body: string; meta: { tasks: string[] } };
  const detail = "\u6d4b".repeat(100_000);
  const approved = await request(reportPath, post({ tag: report.tag, body: `${report.body}\n\n${detail}\n`, decisions: { D1: { decision: "approve" } } }));
  assert.equal(approved.status, 200);
  const saved = await approved.json() as { body: string; decisions: { decision: string }[] };
  assert.equal(saved.decisions[0].decision, "approve");
  assert.ok(saved.body.includes(detail));
  assert.equal((await request(reportPath, post({ tag: report.tag }))).status, 409);
  assert.equal((await request(reportPath, post({ tag: report.tag, body: "\u6d4b".repeat(200_001) }))).status, 400);
  assert.equal((await request(`/api/manager/tasks/${report.meta.tasks[0]}`)).status, 200);
});

it("uses configured Workspace workers without granting browser file or repository inputs", { timeout: 10000 }, async (test) => {
  const root = await mkdtemp(join(tmpdir(), "agent-loop-web-worker-"));
  const requests: { messages: { role: string; content: string }[]; tools: { function: { name: string } }[] }[] = [];
  const model = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body));
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "worker answer" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  test.after(async () => {
    model.closeAllConnections();
    await new Promise<void>((resolve) => model.close(() => resolve()));
    await rm(root, { force: true, recursive: true });
  });
  const address = model.address();
  assert.ok(address && typeof address === "object");
  const config = join(root, "host.json");
  await writeFile(config, JSON.stringify({ model: { api: "chat", baseUrl: `http://127.0.0.1:${address.port}/v1`, model: "worker-fixture" }, dataDir: "state", maxConversationMessages: 4 }));
  const request = await preview(test, "--config", config, "--worker", "workspace");
  assert.deepEqual((await (await request("/api/session")).json() as { agents: string[] }).agents, ["chat", "workspace"]);
  assert.equal((await request("/api/runs", post({ input: "not enabled", agent: "developer" }))).status, 400);
  const conversationId = randomUUID();
  for (const input of ["first browser turn", "second browser turn"]) {
    const started = await request("/api/runs", post({ agent: "workspace", conversationId, input, files: [{ source: "/not-an-authorized-file", target: "input" }], base: "agent/untrusted", sessionId: "untrusted" }));
    const text = await started.text();
    assert.equal(started.status, 200, text);
    assert.equal(JSON.parse(text.trim().split("\n").at(-1)!).finalText, "worker answer");
  }
  assert.equal(requests.length, 2);
  assert.ok(requests[0].tools.some((tool) => tool.function.name === "run_command"));
  assert.ok(!requests[0].messages.some(({ content }) => content.includes("This is text-only chat")));
  assert.ok(requests[1].messages.some((message) => message.role === "user" && message.content === "first browser turn"));
  const input = "Review the supplied revision notes.";
  const chat = await request("/api/runs", post({ agent: "chat", input, instructions: ["browser override"] }));
  assert.equal(JSON.parse((await chat.text()).trim().split("\n").at(-1)!).status, "completed");
  const sent = requests.at(-1)!;
  const system = sent.messages.filter(({ role }) => role === "system").map(({ content }) => content).join("\n");
  for (const heading of ["Role", "Scope", "Out of scope", "Method", "Output", "Boundaries", "Project context", "Evidence", "Reply"]) {
    assert.ok(system.includes(`## ${heading}\n`), heading);
  }
  assert.match(system, /This is text-only chat/);
  assert.doesNotMatch(system, /browser override/);
  assert.deepEqual(sent.messages.filter(({ role }) => role === "user").map(({ content }) => content), [input]);
  assert.equal(sent.tools?.length ?? 0, 0);
  const detail = await (await request(`/api/conversations/${conversationId}`)).json() as { conversation: { agent: string; messages: unknown[] } };
  assert.equal(detail.conversation.agent, "workspace");
  assert.equal(detail.conversation.messages.length, 4);
  assert.equal((await request("/api/runs", post({ agent: "workspace", conversationId, input: "over the configured limit" }))).status, 409);
  assert.equal((await stat(join(root, "state", "web-conversations.sqlite"))).mode & 0o777, 0o600);
  assert.equal((await request(`/api/conversations/${conversationId}`, { method: "DELETE" })).status, 200);
  assert.equal((await request(`/api/conversations/${conversationId}`)).status, 404);
});

it("lets another authenticated host reuse Worker routing and workspace cleanup without the preview", async (test) => {
  const root = await mkdtemp(join(tmpdir(), "agent-loop-worker-mount-"));
  test.after(() => rm(root, { force: true, recursive: true }));
  const config = parseHostConfig({ model: { baseUrl: "https://example.test/v1", model: "fixture" } }, root);
  const model = new ScriptedModel([answer("worker answer")]);
  await assert.rejects(createLocalAgentBackend(config, { model, workers: ["developer"] }), /requires a repository/);
  const backend = await createLocalAgentBackend(config, {
    model, workers: ["workspace"], authorizeWorker: ({ userId, agent }) => userId === "alice" && agent === "workspace",
  });
  const mount = (target: typeof backend) => createAgentHttpHandler(target, { basePath: "/custom", authorize: (request) => request.headers.get("x-fixture-owner") });
  let handle = mount(backend);
  const request = (path: string, owner: string, init?: RequestInit) => handle(new Request(`http://localhost/custom${path}`, {
    ...init, headers: { ...init?.headers, "x-fixture-owner": owner },
  }));
  assert.deepEqual((await (await request("/session", "alice")).json() as { agents: string[] }).agents, ["chat", "workspace"]);
  const conversationId = randomUUID();
  const worker = { agent: "workspace", conversationId, input: "review this text" };
  assert.equal((await request("/runs", "bob", post({ ...worker, userId: "alice" }))).status, 403);
  assert.equal(model.requests.length, 0);
  const run = await request("/runs", "alice", post({ ...worker, userId: "bob" }));
  assert.equal(run.status, 200);
  assert.equal(JSON.parse((await run.text()).trim().split("\n").at(-1)!).finalText, "worker answer");
  const persistent = join(config.dataDir, "workspaces", "persistent");
  const workspaceId = WorkspaceManager.persistentId(`web:${JSON.stringify(["alice", conversationId, "workspace"])}`);
  assert.ok((await stat(join(persistent, workspaceId))).isDirectory());
  assert.equal((await request(`/conversations/${conversationId}`, "bob", { method: "DELETE" })).status, 404);
  handle = mount(await createLocalAgentBackend(config, { model }));
  assert.deepEqual((await (await request("/session", "alice")).json() as { agents: string[] }).agents, ["chat"]);
  assert.equal((await request(`/conversations/${conversationId}`, "alice", { method: "DELETE" })).status, 200);
  await assert.rejects(stat(join(persistent, workspaceId)), { code: "ENOENT" });
});

it("rejects persistent conversation requests when stateless Chat has no store", async () => {
  const model = new ScriptedModel([answer("stateless answer")]);
  const backend = createAgentBackend({ runner: { model } });
  const start = (body: object) => backend.runs.create("alice", new Request("http://localhost/runs", post({ input: "next question", ...body })));
  const conversationId = randomUUID();
  const history = [{ role: "assistant", content: "previous answer" }];
  const missingStore = await start({ conversationId });
  assert.equal(missingStore.status, 400);
  assert.match((await missingStore.json() as { error: string }).error, /requires conversation storage/);
  const mixed = await start({ conversationId, history });
  assert.equal(mixed.status, 400);
  assert.match((await mixed.json() as { error: string }).error, /not both/);
  assert.equal(model.requests.length, 0);
  const stateless = await start({ history });
  assert.equal(stateless.status, 200);
  assert.equal(JSON.parse((await stateless.text()).trim().split("\n").at(-1)!).finalText, "stateless answer");
  assert.ok(model.requests[0]!.messages.some((message) => message.content === "previous answer"));
});

it("runs default text chat from a model without asking the project to assemble an agent or runner", async (test) => {
  const root = await mkdtemp(join(tmpdir(), "agent-loop-default-chat-"));
  test.after(() => rm(root, { force: true, recursive: true }));
  const model = Object.assign(new ScriptedModel([answer("first answer"), answer("second answer")]), { model: "fixture-chat" });
  const dataDir = join(root, "state");
  const backend = createAgentBackend({ runner: { model }, dataDir, manager: true, trace: true });
  const sessionRequest = new Request("http://localhost/api/session");
  const handle = createAgentHttpHandler(backend, { authorize: () => "alice" });
  assert.deepEqual(await (await handle(sessionRequest)).json(), { agent: "chat", agents: ["chat"], model: "fixture-chat", demo: false });
  assert.equal((await createAgentHttpHandler(backend, { authorize: () => null })(sessionRequest)).status, 401);
  const conversationId = randomUUID();
  const start = (input: string, agent?: string) => backend.runs.create("alice", new Request("http://localhost/runs", post({ input, conversationId, agent })));
  assert.equal((await start("not enabled", "workspace")).status, 400);
  for (const [input, finalText] of [["first question", "first answer"], ["second question", "second answer"]]) {
    const response = await start(input);
    assert.equal(response.status, 200);
    assert.equal(JSON.parse((await response.text()).trim().split("\n").at(-1)!).finalText, finalText);
  }
  assert.deepEqual(model.requests[1]!.tools, []);
  assert.deepEqual(model.requests[1]!.messages.filter((message) => message.role !== "system").map((message) => message.content), ["first question", "first answer", "second question"]);
  const dates = await readdir(join(dataDir, "runs"));
  const traces = (await Promise.all(dates.map(async (date) => (await readdir(join(dataDir, "runs", date))).map((file) => join(dataDir, "runs", date, file))))).flat();
  assert.equal(traces.length, 3);
  assert.ok((await Promise.all(traces.map((file) => readFile(file, "utf8")))).some((trace) => trace.includes('"type":"run_terminal"') && trace.includes('"status":"completed"')));
  assert.equal((await stat(traces[0]!)).mode & 0o777, 0o600);
  const manager = await backend.manager!.overview();
  assert.equal(manager.status, 200);
  assert.equal((await manager.json() as { dataDir: string }).dataDir, join(dataDir, "manager"));
  assert.equal(backend.manager?.code, undefined);
  assert.equal((await handle(new Request("http://localhost/api/manager/wake", { method: "POST" }))).status, 404);
});

it("applies the same opt-in budget to supplied and restored history independently of storage limits", async (test) => {
  const root = await mkdtemp(join(tmpdir(), "agent-loop-history-"));
  test.after(() => rm(root, { force: true, recursive: true }));
  const longAnswer = "\u6d4b".repeat(90_000);
  const model = new ScriptedModel([answer(longAnswer), answer("second"), answer("third")]);
  const backend = createAgentBackend({
    runner: { model, historyLimits: { maxChars: 100_000 }, maxStoredAnswerChars: 100_000 },
    conversations: { file: join(root, "conversations.sqlite"), maxMessages: 4 },
  });
  const conversationId = randomUUID();
  const start = (body: object) => backend.runs.create("alice", new Request("http://localhost/runs", post({ input: "question", ...body })));
  for (const body of [{ conversationId }, { conversationId }, { history: [{ role: "assistant", content: longAnswer }] }]) {
    const response = await start(body);
    const text = await response.text();
    assert.equal(response.status, 200);
    assert.equal(JSON.parse(text.trim().split("\n").at(-1)!).status, "completed");
  }
  for (const request of model.requests.slice(1)) assert.ok(request.messages.some((message) => message.content === longAnswer));
  assert.equal((await start({ history: [{ role: "assistant", content: "x".repeat(100_001) }] })).status, 400);
  assert.equal((await start({ conversationId })).status, 409);
});

it("keeps a long hosted run active and rejects completion after its lease is taken over", async (test) => {
  const root = await mkdtemp(join(tmpdir(), "agent-loop-lease-"));
  test.after(() => rm(root, { force: true, recursive: true }));
  const started = Date.now();
  test.mock.timers.enable({ apis: ["Date", "setInterval"], now: started });
  const store = createSQLiteConversationStore(join(root, "conversations.sqlite"));
  const conversationId = randomUUID();
  const owner = { conversationId, userId: "alice", agent: "fixture" };
  const stream = executeHostedRun({ runId: "first-run" }, {
    signal: new AbortController().signal,
    conversations: store,
    async prepare() {
      return {
        ...owner, input: "first question",
        async start({ signal, runId }) { return hosted(new ScriptedModel([answer("late answer")]), signal, runId, []); },
      };
    },
  });
  try {
    assert.equal((await stream.next()).value?.kind, "run");
    const contender = { ...owner, runId: "second-run" };
    test.mock.timers.tick(STALE_CLAIM_MS + 1);
    await assert.rejects(() => store.claim({ ...contender, now: new Date() }), { status: 409 });
    await assert.rejects(() => store.remove(owner.userId, conversationId, new Date()), { status: 409 });

    test.mock.timers.setTime(Date.now() + STALE_CLAIM_MS + 1);
    await store.claim({ ...contender, now: new Date() });
    for await (const line of stream) assert.notEqual(line.kind, "error");
    const current = await store.get(owner.userId, conversationId);
    assert.equal(current?.active, true);
    assert.deepEqual(current?.messages, []);
  } finally {
    await stream.return(undefined);
  }
});

it("integrates the default backend, run lifecycle, SQLite conversations and Manager without a project adapter", async (test) => {
  const root = await mkdtemp(join(tmpdir(), "agent-loop-backend-"));
  test.after(() => rm(root, { force: true, recursive: true }));
  const manager = new ManagerStore(join(root, "manager"));
  await manager.init();
  const seen: { userId: string; history: readonly ChatTurn[] }[] = [];
  const backend = createAgentBackend({
    conversations: { file: join(root, "conversations.sqlite") },
    manager: { store: manager },
    runner: {
      model: new ScriptedModel([]),
      async prepare(request) {
        const { kind, input, conversationId } = parseAgentRunBody(request, { agents: ["fixture"], defaultAgent: "fixture" });
        return {
          agent: kind, userId: String(request.userId), input, conversationId,
          async start({ runId, history, signal }) {
            seen.push({ userId: String(request.userId), history });
            return hosted(new ScriptedModel([answer("saved answer")]), signal, runId, []);
          },
        };
      },
    },
  });
  const id = "conversation-1";
  const post = (input: string) => new Request("http://localhost/runs", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ conversationId: id, input, userId: "untrusted" }),
  });
  assert.equal((await backend.runs.create("alice", post(" "))).status, 400);
  for (const input of ["first", "second"]) {
    const response = await backend.runs.create("alice", post(input));
    assert.equal(response.status, 200);
    assert.equal(JSON.parse((await response.text()).trim().split("\n").at(-1)!).finalText, "saved answer");
  }
  assert.deepEqual(seen, [
    { userId: "alice", history: [] },
    { userId: "alice", history: [{ role: "user", content: "first" }, { role: "assistant", content: "saved answer" }] },
  ]);
  assert.equal((await backend.runs.create("other", post("not mine"))).status, 404);
  assert.deepEqual(await backend.runs.list("alice").json(), { runs: [] });
  const conversations = backend.conversations!;
  const summaries = await (await conversations.list("alice")).json() as { conversations: { messageCount: number }[] };
  const detail = await (await conversations.get("alice", id)).json() as { conversation: { runs: unknown[] } };
  assert.equal(summaries.conversations[0].messageCount, 4);
  assert.equal(detail.conversation.runs.length, 2);
  assert.equal((await conversations.remove("other", id)).status, 404);
  assert.equal((await conversations.remove("alice", id)).status, 200);
  assert.equal((await conversations.get("alice", id)).status, 404);
  const overview = await (await backend.manager!.overview()).json() as { run: unknown };
  assert.equal(overview.run, null);
  assert.equal((await backend.manager!.control("alice", { action: "start" })).status, 501);

  const base = "/my-project/api/workers";
  const handle = createAgentHttpHandler(backend, {
    basePath: `${base}/`,
    authorize(request, access) {
      const owner = request.headers.get("x-fixture-owner");
      if (owner && access !== "agent" && (owner === "other" || (access !== "manager:read" && owner !== "operator"))) {
        return new Response(null, { status: 403 });
      }
      return owner;
    },
  });
  const request = (path: string, method = "GET", owner?: string, body?: string, type = "application/json") => handle(new Request(`http://localhost${path}`, {
    method, headers: { ...(owner ? { "x-fixture-owner": owner } : {}), ...(body === undefined ? {} : { "content-type": type }) }, body,
  }));
  assert.equal((await request("/api/runs")).status, 404);
  assert.equal((await request(`${base}-other/runs`)).status, 404);
  assert.equal((await request(`${base}/runs`, "PATCH")).status, 404);
  assert.equal((await request(`${base}/runs`)).status, 401);
  assert.equal((await request(`${base}/manager`, "GET", "other")).status, 403);
  assert.equal((await request(`${base}/manager`, "GET", "alice")).status, 200);
  assert.equal((await request(`${base}/manager/reports/R-0001`, "POST", "alice", "invalid")).status, 403);
  assert.equal((await request(`${base}/manager/reports/R-0001`, "POST", "operator", "invalid", "text/plain")).status, 415);
  assert.equal((await request(`${base}/manager/reports/R-0001`, "POST", "operator", "invalid")).status, 400);
  const oversized = new Request(`http://localhost${base}/manager/reports/R-0001`, {
    method: "POST", headers: { "x-fixture-owner": "operator", "content-type": "application/json", "content-length": String(16 * 1024 * 1024) }, body: "{}",
  });
  assert.equal((await handle(oversized)).status, 413);
  assert.equal((await request(`${base}/manager/wake`, "POST", "operator")).status, 404);
  const started = await request(`${base}/runs`, "POST", "alice", JSON.stringify({ conversationId: id, input: "from mount" }));
  assert.match(started.headers.get("content-type")!, /ndjson/);
  assert.equal(JSON.parse((await started.text()).trim().split("\n").at(-1)!).status, "completed");
  assert.equal((await request(`${base}/conversations/${id}`, "DELETE", "other")).status, 404);
  assert.equal((await request(`${base}/conversations/${id}`, "GET", "alice")).status, 200);
});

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

  it("keeps the answer but reports a failed artifact export without internal details", async () => {
    const run = hosted(new ScriptedModel([answer("applicable findings")]), new AbortController().signal, "export", []);
    const failures: string[] = [];
    const lines = await collect(runStream({
      ...run,
      async finish() { throw new Error("private path"); },
    }, "export", { onError: (_error, context) => failures.push(context) }));
    const result = lines.at(-1);
    assert.ok(result?.kind === "result");
    assert.equal(result.status, "artifact_error");
    assert.equal(result.finalText, "applicable findings");
    assert.equal(result.error, "artifact export failed");
    assert.ok(!JSON.stringify(lines).includes("private path"));
    assert.deepEqual(failures, ["export artifacts"]);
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

  it("releases both the conversation claim and persistent workspace after a Web disconnect", { timeout: 5000 }, async (test) => {
    const root = await mkdtemp(join(tmpdir(), "agent-loop-disconnect-"));
    test.after(() => rm(root, { force: true, recursive: true }));
    const workspaces = new WorkspaceManager({ root: join(root, "workspaces") });
    let disposed = 0;
    const backend = createAgentBackend({
      conversations: { file: join(root, "conversations.sqlite") },
      runner: {
        async prepare(body) {
          const parsed = parseAgentRunBody(body, { agents: ["workspace"], defaultAgent: "workspace" });
          return {
            ...parsed, agent: parsed.kind, userId: String(body.userId),
            async start({ runId, history, signal }) {
              const managed = await workspaces.openPersistent(`${body.userId}:${parsed.conversationId}`);
              return startWorkspaceWorker({
                managed: { ...managed, async dispose() { disposed += 1; await managed.dispose(); } },
                executor: { name: "offline", async run() { assert.fail("no shell commands expected"); } },
                context: { workspace: managed.workspace },
                run: {
                  runId, signal, input: parsed.input, history: conversationMessages(history), policy: effectPolicy([]),
                  model: parsed.input === "wait" ? slowModel() : new ScriptedModel([answer("resumed")]),
                },
                async readInputs() {
                  if (parsed.input === "wait") return { files: [{ target: "inputs/original.txt", text: "evidence" }] };
                  assert.equal(await readFile(await managed.workspace.resolve("inputs/original.txt"), "utf8"), "evidence");
                  return { files: [] };
                },
              });
            },
          };
        },
      },
    });
    const start = (input: string) => backend.runs.create("alice", request(JSON.stringify({ input, conversationId: "keep-workspace" })));
    const first = await start("wait");
    assert.equal(first.status, 200);
    const reader = first.body!.getReader();
    assert.equal(JSON.parse(new TextDecoder().decode((await reader.read()).value)).kind, "run");
    await reader.cancel();
    assert.equal(disposed, 1);
    assert.deepEqual(await backend.runs.list("alice").json(), { runs: [] });

    const next = await start("continue");
    assert.equal(next.status, 200);
    assert.equal(JSON.parse((await next.text()).trim().split("\n").at(-1)!).finalText, "resumed");
    assert.equal(disposed, 2);
  });
});

it("only exposes registered project tools the workspace agent declares and the host allows", async (test) => {
  const root = await mkdtemp(join(tmpdir(), "agent-loop-project-tools-"));
  test.after(() => rm(root, { force: true, recursive: true }));
  const workspaces = new WorkspaceManager({ root });
  for (const [declared, allowed] of [[false, true], [true, false], [true, true]]) {
    const managed = await workspaces.create("test");
    const model = new ScriptedModel([answer("done")]);
    const run = await startWorkspaceWorker({
      managed,
      executor: { name: "offline", async run() { assert.fail("no shell commands expected"); } },
      context: { workspace: managed.workspace },
      run: { input: "test", model, policy: effectPolicy(["read"]) },
      agent: new WorkspaceAgent({ toolNames: declared ? ["project_status"] : [] }),
      configureTools(tools) {
        tools.register({
          name: "project_status",
          description: "Read the project status.",
          effect: "read",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          execute: () => ({ content: "ready" }),
        });
        return tools.names().filter((name) => name !== "project_status" || allowed);
      },
    });
    const lines = await collect(runStream(run, "project-tools"));
    assert.ok(lines.some((line) => line.kind === "result" && line.status === "completed"));
    assert.equal(model.requests[0]?.tools.some((tool) => tool.name === "project_status"), declared && allowed);
  }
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
