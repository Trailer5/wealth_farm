import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ManagerStore, runStream, WORKER_ARTIFACT_DIRECTORY_ENV, type ManagerOps } from "../../../../agent_loop/src/index.ts";
import type { Task } from "../../../../agent_loop/src/manager/types.ts";
import { acknowledgeReview } from "../../../../agent_loop/src/manager/reports.ts";
import { parseReviewResponse } from "../../../ai_harness/manager/review_contract/protocol.ts";
import { openCalendarDatabase, WealthFarmManagerStore } from "../../../ai_harness/manager/runtime/calendar-store.ts";
import { withCalendarWork } from "../../../ai_harness/manager/runtime/calendar.ts";
import { initializeManagerBrief, inspectUpgradeLayout, parseHostConfig, readHostConfig } from "../../../ai_harness/manager/runtime/config.ts";
import { DeliveryStore, recordOwnerReview, reviewDelivery } from "../../../ai_harness/manager/runtime/delivery.ts";
import { localNotifier, readLocalNotices } from "../../../ai_harness/manager/runtime/local-notices.ts";
import { createFullManagerCycle, createReportOnlyCycle, createTrialWorkerCycle, fullManagerSettings, managerMain, managerSession, systemdUnit, trialWorkerSettings, wealthFarmEnvironment } from "../../../ai_harness/manager/runtime/manager.ts";
import { projectGatewayEnv } from "../../../ai_harness/manager/runtime/gateway.ts";
import { history } from "../../../ai_harness/manager/runtime/history.ts";
import { executeOwnerReview } from "../../../ai_harness/manager/runtime/owner-review.ts";
import { AuthenticatedGitHubEgress, publicGitHubTools, readPublicGitHubToken } from "../../../ai_harness/manager/runtime/public-github.ts";
import { hostReplayRegistry } from "../../../ai_harness/manager/runtime/replay.ts";
import { committedProjectRules, createLocalModel, createReporterModel, inspectWorkspaceSession, managerWorkerContext, parseRunRequest, startLocalRun } from "../../../ai_harness/manager/runtime/run.ts";
import { withWorkProgram } from "../../../ai_harness/manager/runtime/work-program.ts";

test("Linux Manager isolates project model settings and service state", async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "wf-linux-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, ".env"), "LLM_MODEL=base\nLLM_API=responses\n");
  await writeFile(path.join(root, ".env.local"), "LLM_MODEL=local\nOTHER_KEY=private\nNODE_OPTIONS=ignored\n");
  assert.deepEqual(await projectGatewayEnv(root), { WEALTH_FARM_MODEL_SOURCE: "gateway", LLM_MODEL: "local", LLM_API: "responses" });
  const unit = systemdUnit(path.join(root, "manager.json"), { node: process.execPath });
  assert.match(unit, /UMask=0066/);
  assert.doesNotMatch(unit, /EnvironmentFile|\.env|OTHER_KEY/);
});

test("Manager resumes only the expected cycle within its owner and model scope", async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "wf-cycle-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const ops = { agents: () => [{ name: "workspace", description: "Fixture worker" }],
    capabilities: () => ({ notifications: false, landing: false }) } as unknown as ManagerOps;
  async function run(cycleId: string, resumeCycleId: string, owner: string, key: string) {
    const config = parseHostConfig({ dataDir: root, model: { model: "fixture", baseUrl: "http://127.0.0.1:1/v1" }, manager: { owner } }, root);
    const env = { LLM_API_KEY: key };
    let prior: string[] = [];
    const cycle = createFullManagerCycle({ session: managerSession(root, config, env, () => {}), model: { async generate(request) {
      prior = request.messages.filter(message => message.role === "assistant").map(message => message.content);
      return { content: cycleId, finishReason: "stop", toolCalls: [] };
    } } }, config, env);
    const background = "goal\n\n";
    const sections = [`## Manager cycle ${cycleId}`];
    const result = await cycle({ cycleId, resumeCycleId, ops, background, sections, situation: background + sections[0], signal: context.signal });
    assert.equal(result.status, "completed", result.error);
    return prior;
  }
  assert.deepEqual(await run("first", "none", "owner", "fixture-key"), []);
  assert.deepEqual(await run("second", "first", "owner", "fixture-key"), ["first"]);
  assert.deepEqual(await run("third", "second", "other", "fixture-key"), []);
  assert.deepEqual(await run("fourth", "third", "other", "new-fixture-key"), []);
  assert.doesNotMatch(await readFile(path.join(root, "manager-session.json"), "utf8"), /fixture-key/);
});

test("Manager initialization seeds only missing research instructions and preserves owner edits", async (context) => {
  await mkdir(path.resolve("temp"), { recursive: true });
  const root = await mkdtemp(path.resolve("temp/manager-brief-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const config = parseHostConfig({ dataDir: "private", model: { model: "fixture", baseUrl: "http://127.0.0.1:1/v1" }, manager: {} }, root);
  const store = new ManagerStore(path.join(root, "private/manager"));
  assert.deepEqual(await initializeManagerBrief(config), [store.paths.objectives, store.paths.duties]);
  await store.init();
  assert.match(await store.readObjectives(), /投资决定/);
  assert.deepEqual((await store.readDuties()).map(duty => duty.id), ["owner-feedback", "thesis-review"]);
  await writeFile(store.paths.objectives, "Owner scope");
  await writeFile(store.paths.duties, "[]");
  assert.deepEqual(await initializeManagerBrief(config), []);
  assert.equal(await store.readObjectives(), "Owner scope");
  assert.deepEqual(await store.readDuties(), []);
  await writeFile(store.paths.duties, "{}");
  await assert.rejects(initializeManagerBrief(config), /duties.json/);
  await rm(store.paths.duties);
  await symlink(store.paths.objectives, store.paths.duties);
  await assert.rejects(initializeManagerBrief(config), /regular Manager file/);
});

test("formal work keeps private coverage separate and advances based on actual tasks", async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "wf-work-program-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const store = new DeliveryStore(root, undefined, true);
  await store.init();
  await store.writeText(store.paths.duties, JSON.stringify([{ id: "candidate-discovery", instructions: "Respect approved personal coverage." }]));
  const duties = await store.readDuties();
  assert.equal(duties.filter(({ id }) => id === "candidate-discovery").length, 1);
  assert.match(duties.find(({ id }) => id === "candidate-discovery")!.instructions, /Respect approved personal coverage[\s\S]*PUBLIC shortlist/);
  assert.ok(duties.some(({ id }) => id === "code-improvement") && duties.some(({ id }) => id === "recent-news"));
  assert.equal((await new DeliveryStore(root).readDuties()).length, 1);
  const timestamp = "2026-12-09T02:00:00.000Z";
  const task: Task = { id: "T-0001", title: "[WF-NEWS 2026-12-09] Fixture", instructions: "Review a dated public source.", agent: "developer",
    status: "finished", origin: { kind: "discovery" }, revision: 1, attempt: 1, createdAt: timestamp, updatedAt: timestamp, sessionId: "fixture", runs: [], notes: [] };
  await store.writeTask(task);
  const cycle = withWorkProgram(async ({ situation }) => ({ status: "completed", summary: situation }), store,
    { python: true, network: true }, () => Date.parse(timestamp));
  const result = await cycle({ cycleId: "C-fixture", situation: "Calendar projection blocked.", ops: {} as ManagerOps, signal: new AbortController().signal });
  assert.match(result.summary, /2026-12-07T02:00:00.000Z through 2026-12-09T02:00:00.000Z/);
  assert.match(result.summary, /Recent news: T-0001 \(finished\); handle this task before opening another/);
  assert.match(result.summary, /Calendar and private coverage approvals apply only to personal work/);
  assert.match(result.summary, /using a source-based comparison first if the discovery cache is cold/);
  assert.match(duties.find(({ id }) => id === "candidate-discovery")!.instructions, /a source-based comparison, not a screen pass/);

  const reviewed: Task = { ...task, id: "T-0002", title: "A verified change in the research priority", status: "accepted",
    review: { at: timestamp, verdict: "accept", note: "Original evidence contradicts the prior thesis." } };
  const alreadyReported: Task = { ...reviewed, id: "T-0003", title: "Already communicated" };
  const partial: Task = { ...reviewed, id: "T-0004", title: "Limited independent evidence", status: "partially-accepted",
    review: { at: timestamp, verdict: "accept_partial", note: "Only the source check is confirmed." } };
  for (const reviewedTask of [reviewed, alreadyReported, partial]) await store.writeTask(reviewedTask);
  await store.createReport({ now: new Date(timestamp), title: "Previous review",
    tasks: [alreadyReported.id], draft: { summary: "Already discussed with Owner.", decisions: [] } });
  for (let index = 0; index < 100; index++) {
    const id = `T-${1000 + index}`;
    await store.writeTask({ ...task, id, title: "Unrelated task" });
    await store.createReport({ now: new Date(timestamp), title: `Unrelated report ${index}`,
      tasks: [id], draft: { summary: "Unrelated result.", decisions: [] } });
  }
  const next = await cycle({ cycleId: "C-next", situation: "Review results.", ops: {} as ManagerOps, signal: new AbortController().signal });
  assert.match(next.summary, /T-0002 \(accepted\): A verified change in the research priority/);
  assert.match(next.summary, /T-0004 \(partially-accepted\): Limited independent evidence/);
  assert.doesNotMatch(next.summary, /T-000[13] \([\w-]+\):/);
  assert.ok(next.summary.indexOf("Owner report assessment") < next.summary.indexOf("advance one actionable lane"));
  assert.match(next.summary, /neither acceptance nor a source failure is itself a reason to report/);
});

test("history groups by creation, distinguishes retries and keeps private text out of the projection", async context => {
  const root = await mkdtemp(path.join(tmpdir(), "wf-history-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  assert.equal((await history(root)).gap, "history_missing");
  const store = new ManagerStore(path.join(root, "manager"));
  await store.init();
  await store.migrateToSQLite();
  const before = "2026-12-09T23:59:59Z";
  const after = "2026-12-10T00:00:00Z";
  const task: Task = { id: "T-0001", title: "private-text", instructions: "private-text", agent: "workspace", status: "accepted",
    revision: 2, attempt: 1, origin: { kind: "discovery" }, createdAt: before, updatedAt: after, sessionId: "private-text", notes: [],
    runs: [{ runId: "first", revision: 1, attempt: 1, startedAt: before, finishedAt: after, status: "model_error",
      error: "private-text stream ended without a final response", usage: { cost: 0, inputTokens: 1, outputTokens: 0 } },
    { runId: "again", revision: 1, attempt: 2, startedAt: after, status: "completed", answer: "private-text" },
    { runId: "changed", revision: 2, attempt: 1, startedAt: after, status: "completed", usage: { cost: 2, inputTokens: 1, outputTokens: 1 } }] };
  await store.writeTask(task);
  await store.writeTask({ ...task, id: "T-0002", revision: 1, createdAt: after, runs: [{ ...task.runs[0]!, runId: "missing", status: "completed" }] });
  await mkdir(path.join(root, "runs"));
  for (const { runId: managerRunId } of task.runs) {
    const runId = `worker-${managerRunId}`;
    const rows = [{ type: "request", runId, origin: "manager", managerTaskId: task.id, managerRunId },
      { type: "run_started", runId, executionProfile: "light", roleFingerprint: "role" },
      { type: "model_call", runId, purpose: "summary", model: "private-text" },
      { type: "model_call", runId, purpose: "turn", model: managerRunId === "changed" ? "second" : "first" }];
    await writeFile(path.join(root, "runs", `${runId}.jsonl`), rows.map(row => JSON.stringify(row)).join("\n"));
  }
  const report = await store.createReport({ now: new Date(before), title: "private-text", tasks: [task.id],
    draft: { summary: "private-text", decisions: [{ title: "private-text", detail: "private-text", proposal: "private-text" }] } });
  await store.appendEvent({ type: "report_reviewed", report: report.id, at: after, revision: 2, decisions: { D1: "revise" } });
  for (let index = 0; index < 1000; index++) await store.appendEvent({ type: "fixture", at: after });
  await store.appendEvent({ type: "report_reviewed", report: report.id, at: after, revision: 3, decisions: [{ id: "D1", decision: "approve" }] });
  await store.appendEvent({ type: "cycle_finished", at: after, usage: { cost: 3 } });
  await store.appendEvent({ type: "cycle_finished", at: after, skipped: true, usage: { cost: 8 } });
  const database = path.join(store.root, "manager.sqlite");
  const initial = await readFile(database);
  const result = await history(root, { split: "2026-12-10T08:00:00+08:00", models: true, details: true });
  assert.ok(!JSON.stringify(result).includes("private-text"));
  const [early, late] = result.windows;
  assert.ok(early && late);
  assert.deepEqual([early.tasks, early.retries, early.revised, early.missingFinal, early.durationSeconds.median], [1, 1, 1, 1, 1]);
  assert.deepEqual(early.workers, { cost: 2, reported: 2, total: 3 });
  assert.equal(early.meanAcceptedCost, null);
  assert.equal(early.first?.revise, 1);
  assert.equal(early.models?.mixed, 1);
  assert.equal(late.models?.unknown, 1);
  assert.equal(late.meanAcceptedCost, 0);
  assert.equal(late.manager?.cost, 3);
  const filtered = (await history(root, { model: "mixed" })).windows[0]!;
  assert.equal(filtered.tasks, 1);
  assert.ok(!("reports" in filtered || "manager" in filtered));
  assert.deepEqual(await readFile(database), initial);
  await store.appendEvent({ type: "report_reviewed", report: report.id, at: after });
  const legacy = (await history(root, { until: after })).windows[0]!;
  assert.equal(legacy.tasks, 1);
  assert.equal(legacy.legacy, 1);
  assert.equal(legacy.first?.revise, undefined);
});

test("Owner task review requires a related report and has no direct artifact endpoint", async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "wf-task-read-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const timestamp = "2026-12-09T02:00:00.000Z";
  const configFile = path.join(root, "manager.json");
  await writeFile(configFile, JSON.stringify({ dataDir: root, model: { model: "fixture", baseUrl: "http://127.0.0.1:1/v1" }, manager: { run: false } }));
  const store = new ManagerStore(path.join(root, "manager"));
  await store.init();
  const task = "T-0001";
  const run = "00000000-0000-0000-0000-000000000001";
  const file = path.join("tasks", task, run, `${run}-notes.txt`);
  await mkdir(path.dirname(path.join(store.root, file)), { recursive: true });
  await writeFile(path.join(store.root, file), "Unreported task evidence");
  await store.writeTask({ id: task, title: "[WF-NEWS 2026-12-09] Public review", instructions: "Fixture", agent: "developer", status: "accepted",
    revision: 1, attempt: 1, origin: { kind: "discovery" }, createdAt: timestamp, updatedAt: timestamp, sessionId: "fixture", notes: [],
    runs: [{ runId: run, revision: 1, attempt: 1, startedAt: timestamp, answer: "Dated result", outcome: "completed",
      artifacts: [{ name: "output/notes.txt", summary: "Saved public evidence", file, truncated: false }] }] });
  const overview = parseReviewResponse(await executeOwnerReview(configFile, { version: 1, op: "getOverview" }), "getOverview");
  assert.ok(overview.ok);
  assert.equal("recentTasks" in overview.data, false);
  assert.equal("duties" in overview.data, false);
  const request = { version: 1, op: "getTask", task, run };
  const artifact = { version: 1, op: "getTaskArtifact", task, run, name: "output/notes.txt" };
  for (const invalid of [request, artifact]) {
    const result = await executeOwnerReview(configFile, invalid);
    assert.ok(!result.ok && result.error.code === "invalid_request");
  }
  const reportInput = { now: new Date(timestamp), title: "Fixture report", draft: { summary: "Review evidence", decisions: [] } };
  const unrelated = await store.createReport({ ...reportInput, tasks: [] });
  const rejected = await executeOwnerReview(configFile, { version: 1, op: "getTask", id: unrelated.id, task });
  assert.ok(!rejected.ok && rejected.error.code === "not_found");
  const related = await store.createReport({ ...reportInput, tasks: [task] });
  const detail = parseReviewResponse(await executeOwnerReview(configFile, { version: 1, op: "getTask", id: related.id, task }), "getTask");
  assert.ok(detail.ok && detail.data.runs[0]?.answer === "Dated result");
  assert.equal(await readFile(path.join(store.root, file), "utf8"), "Unreported task evidence");
  assert.deepEqual(await store.recentEvents(30), []);
});

test("Wealth Farm gateway uses explicitly configured project credentials and address", async () => {
  const config = parseHostConfig({ dataDir: tmpdir(), model: { model: "fixture", baseUrl: "http://127.0.0.1:1/v1" } }, tmpdir());
  const env = { WEALTH_FARM_MODEL_SOURCE: "gateway", llm_gateway_api_key: "fixture-bearer" };
  await assert.rejects(createLocalModel(config, env), /requires llm_gateway_base_url/);
  const savedFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (input, init) => {
      assert.equal(String(input), "https://project-gateway.invalid/v1/responses");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), "Bearer fixture-bearer");
      assert.equal(headers.get("ocp-apim-subscription-key"), "fixture-bearer");
      return Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "fixture" }] }] });
    };
    const model = await createLocalModel(config, { ...env, llm_gateway_base_url: "https://project-gateway.invalid/v1", LLM_BASE_URL: "https://unused.invalid/v1" });
    assert.equal((await model.generate({ messages: [], tools: [] }, new AbortController().signal)).content, "fixture");
  } finally { globalThis.fetch = savedFetch; }
});

test("full Manager uses a tool-free Reporter on the approved gateway and publishes only after review", async () => {
  const modelConfig = { model: "main-fixture", baseUrl: "http://127.0.0.1:1/v1" };
  const config = parseHostConfig({ dataDir: tmpdir(), model: modelConfig,
    reporterModel: { ...modelConfig, model: "json-fixture", reasoningEffort: "low" } }, tmpdir());
  const env = { WEALTH_FARM_MODEL_SOURCE: "gateway", llm_gateway_base_url: "https://project-gateway.invalid/v1",
    llm_gateway_api_key: "fixture-bearer", LLM_REPORTER_MODEL: "reporter-fixture", LLM_REPORTER_REASONING_EFFORT: "medium" };
  const candidate = { title: "Correct the deadline", summary: "Approve the corrected deadline.", decisions: [], findings: [] };
  const source = { title: "Deadline correction", summary: "The Owner must accept the correction." };
  const published: unknown[] = [];
  const timestamp = "2026-12-07T00:00:00Z";
  const ops: Pick<ManagerOps, "agents" | "capabilities" | "writeReport"> = {
    agents: () => [{ name: "workspace", description: "Fixture worker" }], capabilities: () => ({ notifications: false, landing: false }),
    writeReport: async (report) => {
      published.push(report);
      return { id: "R-20261207-001", title: report.title, status: "for-info", revision: 1, created: timestamp, updated: timestamp,
        tasks: [], replaced: [], keptOpen: [] };
    },
  };
  let turn = 0;
  let reporterCalls = 0;
  const savedFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (input, init) => {
      reporterCalls++;
      assert.equal(String(input), "https://project-gateway.invalid/v1/responses");
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture-bearer");
      const body = JSON.parse(String(init?.body));
      assert.equal(body.model, env.LLM_REPORTER_MODEL);
      assert.match(JSON.stringify(body), /Write the owner report in Chinese/);
      assert.equal(body.reasoning?.effort, env.LLM_REPORTER_REASONING_EFFORT);
      assert.deepEqual(body.tools ?? [], []);
      assert.deepEqual(published, []);
      return Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(candidate) }] }] });
    };
    const fallback = await createLocalModel(config, env, true);
    assert.equal(createReporterModel({ ...config, reporterModel: undefined }, { ...env, LLM_REPORTER_MODEL: undefined }, fallback), fallback);
    const cycle = createFullManagerCycle({ lightModel: fallback, model: { async generate(request) {
      const names = request.tools.map(({ name }) => name);
      assert.ok(names.includes("draft_report") && names.includes("revise_report") && names.includes("publish_report"));
      assert.ok(names.includes("working_context"));
      assert.ok(!names.includes("write_report"));
      if (++turn === 1) return { content: "", finishReason: "tool_calls", toolCalls: [
        { id: "draft", name: "draft_report", arguments: JSON.stringify(source) },
      ] };
      if (turn === 2) {
        assert.deepEqual(published, []);
        const draft = JSON.parse(request.messages.filter(({ role }) => role === "tool").at(-1)!.content);
        assert.match(JSON.stringify(draft), /Approve the corrected deadline/);
        return { content: "", finishReason: "tool_calls", toolCalls: [
          { id: "publish", name: "publish_report", arguments: JSON.stringify({ draft_id: draft.draft_id }) },
        ] };
      }
      return { content: "Reviewed and published.", finishReason: "stop", toolCalls: [] };
    } } }, config, env);
    const result = await cycle({ cycleId: "C-fixture", situation: "Review the corrected deadline.", ops: ops as ManagerOps,
      signal: AbortSignal.timeout(5_000) });
    assert.equal(result.status, "completed", result.error);
    assert.equal(reporterCalls, 1);
    assert.deepEqual(published, [{ title: candidate.title, draft: { summary: candidate.summary, decisions: [], findings: [] } }]);
  } finally { globalThis.fetch = savedFetch; }
});

test("only dispatched Workers retain full oversized evidence in the host artifact directory", async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "wealth-farm-artifact-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const config = parseHostConfig({ dataDir: "state", model: { model: "fixture", baseUrl: "http://127.0.0.1:1/v1" } }, root);
  const content = "checked output\n".repeat(25_000) + "last line\n";
  for (const dispatched of [true, false]) {
    const artifactDirectory = path.join(root, dispatched ? "dispatched" : "ungranted");
    const request = parseRunRequest({ input: "Write synthetic evidence.", ...(dispatched && {
      managerTaskId: "T-0001", managerRunId: "00000000-0000-0000-0000-000000000001",
    }) });
    let turn = 0;
    const run = await startLocalRun(config, request, {
      signal: AbortSignal.timeout(5_000), env: { [WORKER_ARTIFACT_DIRECTORY_ENV]: artifactDirectory },
      model: { async generate() {
        return ++turn === 1
          ? { content: "", toolCalls: [{ id: "write", name: "run_command", arguments: '{"command":"write fixture"}' }], finishReason: "tool_calls" }
          : { content: "Done.", toolCalls: [], finishReason: "stop" };
      } },
      executor: { name: "fixture", async run(workspace, command) {
        assert.equal(command.env, undefined);
        await workspace.writeText(await workspace.resolve("output/result.txt"), content);
        return { exitCode: 0, stdout: "written", stderr: "", durationMs: 1, timedOut: false, outputTruncated: false };
      } },
    });
    const lines = [];
    for await (const line of runStream(run, run.runId)) lines.push(line);
    assert.ok(lines.some((line) => line.kind === "result" && line.status === "completed"));
    const artifact = lines.find((line) => line.kind === "artifact");
    assert.ok(artifact?.truncated && artifact.content.length < content.length);
    if (dispatched) {
      assert.ok(artifact.storedFile && path.basename(artifact.storedFile) === artifact.storedFile);
      assert.equal(await readFile(path.join(artifactDirectory, artifact.storedFile), "utf8"), content);
    } else {
      assert.equal(artifact.storedFile, undefined);
      await assert.rejects(realpath(artifactDirectory), { code: "ENOENT" });
    }
    await assert.rejects(realpath(run.workspacePath), { code: "ENOENT" });
  }
});

test("a resumed Manager workspace checks the dispatch chain and keeps history without redelivering output", async (context) => {
  await mkdir(path.resolve("temp"), { recursive: true });
  const root = await mkdtemp(path.resolve("temp/worker-session-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const config = parseHostConfig({ dataDir: "state", model: { model: "fixture", baseUrl: "http://127.0.0.1:1/v1" } }, root);
  const completed: string[] = [];
  let previousTask: string | undefined;
  async function dispatch(managerRunId: string, write: boolean, continuedFromRunId?: string, managerTaskId = "T-0001") {
    const request = parseRunRequest({ input: "Check the evidence.", sessionId: "fixture-session", managerTaskId, managerRunId, continuedFromRunId });
    let instructions = "";
    const run = await startLocalRun(config, request, {
      signal: context.signal, env: {},
      model: { async generate(input) {
        instructions = JSON.stringify(input.messages.filter(message => message.role === "system"));
        assert.deepEqual(input.messages.filter(message => message.role === "assistant").map(message => message.content), completed);
        return { content: managerRunId, toolCalls: [], finishReason: "stop" };
      } },
      executor: { name: "fixture", async run() { throw new Error("Unexpected command"); } },
    });
    assert.match((await inspectWorkspaceSession(config, "fixture-session", managerTaskId, managerRunId)).detail, /busy/);
    if (!write) assert.equal(await readFile(path.join(run.workspacePath, `previous-output-${run.runId}`, "result.txt"), "utf8"), "First run");
    if (write) {
      await mkdir(path.join(run.workspacePath, "output"), { recursive: true });
      await writeFile(path.join(run.workspacePath, "output/result.txt"), "First run");
    }
    const lines = [];
    for await (const line of runStream(run, run.runId)) lines.push(line);
    assert.ok(lines.some(line => line.kind === "result" && line.status === "completed"));
    if (previousTask) {
      assert.ok(instructions.includes(`Resumed workspace for ${managerTaskId}.`));
      assert.ok(instructions.includes(`Previous task: ${previousTask}.`));
      if (write) assert.doesNotMatch(instructions, /previous-output-/);
      else assert.ok(instructions.includes(`/workspace/previous-output-${run.runId}`));
    } else {
      assert.doesNotMatch(instructions, /Resumed workspace|previous-output-/);
    }
    if (!write) await rm(path.join(run.workspacePath, "output"), { recursive: true, force: true });
    previousTask = managerTaskId;
    completed.push(managerRunId);
    return lines.filter(line => line.kind === "artifact").map(line => line.name);
  }
  const first = "00000000-0000-0000-0000-000000000001";
  const second = "00000000-0000-0000-0000-000000000002";
  const third = "00000000-0000-0000-0000-000000000003";
  const available = async (task: string, run: string) => (await inspectWorkspaceSession(config, "fixture-session", task, run)).available;
  assert.equal(await available("T-0001", first), false);
  assert.deepEqual(await dispatch(first, true), ["result.txt"]);
  assert.deepEqual(await dispatch(second, false), []);
  assert.equal(await available("T-0001", second), true);
  assert.equal(await available("T-0001", first), false);
  assert.equal(await available("T-0002", second), false);
  await assert.rejects(dispatch(third, false, first, "T-0002"), /prior dispatch/);
  await assert.rejects(dispatch(third, false, undefined, "T-0002"), /owns this workspace/);
  assert.deepEqual(await dispatch(third, true, second, "T-0002"), ["result.txt"]);
  const retry = "00000000-0000-0000-0000-000000000004";
  await assert.rejects(dispatch(retry, false, second, "T-0003"), /prior dispatch/);
  assert.deepEqual(await dispatch(retry, false, second, "T-0002"), []);
});

test("report-only cycle exposes and executes only write_report", async () => {
  const calls: string[] = [];
  const timestamp = "2026-12-03T00:00:00Z";
  const ops: Pick<ManagerOps, "agents" | "capabilities" | "readReport" | "writeReport"> = {
    agents: () => [{ name: "workspace", description: "Fixture worker" }],
    capabilities: () => ({ notifications: false, landing: false }),
    readReport: async () => { calls.push("read_report"); return "must not be read"; },
    writeReport: async ({ title }) => {
      calls.push("write_report");
      return { id: "R-20261203-001", title, status: "for-info", revision: 1, created: timestamp, updated: timestamp, tasks: [], replaced: [], keptOpen: [] };
    },
  };
  const exposed: string[][] = [];
  const cycle = createReportOnlyCycle({ environment: { name: "Fixture", sections: [], tools: publicGitHubTools(async () => {
    assert.fail("Report-only must never access GitHub");
  }) }, model: { async generate(request) {
    exposed.push(request.tools.map(({ name }) => name));
    if (exposed.length > 1) return { content: "Done", toolCalls: [], finishReason: "stop" };
    return { content: "", finishReason: "tool_calls", toolCalls: [
      { id: "read", name: "read_report", arguments: '{"id":"R-20261203-001"}' },
      { id: "write", name: "write_report", arguments: '{"title":"Fixture","summary":"Synthetic verification"}' },
    ] };
  } } });
  await cycle({ cycleId: "C-fixture", situation: "Use the report tool.", ops: ops as ManagerOps, signal: new AbortController().signal });
  assert.ok(exposed.length > 0);
  assert.ok(exposed.every((names) => names.length === 1 && names[0] === "write_report"));
  assert.deepEqual(calls, ["write_report"]);
});

test("trial Manager can inspect work, queue a task and retain lessons without changing its schedule", async () => {
  const calls: string[] = [];
  const ops = {
    agents: () => [{ name: "workspace", description: "Fixture worker" }],
    capabilities: () => ({ notifications: false, landing: false }),
    setSchedule: async () => { calls.push("set_schedule"); },
    listTasks: async () => { calls.push("list_tasks"); return []; },
    createTask: async () => { calls.push("create_task"); return { id: "T-0001" }; },
    updateLessons: async () => { calls.push("update_lessons"); },
  };
  let turn = 0;
  const cycle = createTrialWorkerCycle({ model: { async generate(request) {
    const names = request.tools.map(({ name }) => name);
    assert.ok(names.includes("create_task"));
    assert.ok(!names.includes("set_schedule"));
    turn++;
    if (turn === 1) return { content: "", finishReason: "tool_calls", toolCalls: [
      { id: "all", name: "list_tasks", arguments: "{}" },
      { id: "queued", name: "list_tasks", arguments: '{"status":"queued"}' },
      { id: "running", name: "list_tasks", arguments: '{"status":"running"}' },
    ] };
    if (turn > 2) return { content: "Done", toolCalls: [], finishReason: "stop" };
    return { content: "", finishReason: "tool_calls", toolCalls: [
      { id: "schedule", name: "set_schedule", arguments: '{"concurrency":10,"reason":"Fixture"}' },
      { id: "task", name: "create_task", arguments: '{"title":"Fixture","agent":"workspace","origin":"discovery","instructions":"Compare the synthetic inputs."}' },
      { id: "lesson", name: "update_lessons", arguments: '{"text":"Distinguish a candidate from a confirmed customer."}' },
    ] };
  } } });
  const result = await cycle({ cycleId: "C-fixture", situation: "Use the task tool.", ops: ops as unknown as ManagerOps, signal: new AbortController().signal });
  assert.equal(result.status, "completed");
  assert.deepEqual(calls, ["list_tasks", "list_tasks", "list_tasks", "create_task", "update_lessons"]);
});

test("the public GitHub adapter can search without sandbox networking or gateway credentials", async () => {
  const urls: URL[] = [];
  const entry = { full_name: "fixture/project", private: false, description: "Fixture", license: { spdx_id: "MIT" } };
  const tools = publicGitHubTools(async (input, init) => {
    assert.ok(input instanceof URL);
    urls.push(input);
    assert.equal(input.origin, "https://api.github.com");
    assert.equal(init?.method, "GET");
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture-token");
    if (input.pathname === "/search/repositories") return Response.json({ items: [entry] });
    if (input.pathname.endsWith("/readme")) return new Response("Public README");
    return Response.json(entry);
  }, { token: "fixture-token" });
  const ops = { agents: () => [{ name: "workspace", description: "Fixture worker" }],
    capabilities: () => ({ notifications: false, landing: false }) } as unknown as ManagerOps;
  let turn = 0;
  const cycle = createTrialWorkerCycle({ environment: { name: "Fixture", sections: [], tools }, model: { async generate(request) {
    assert.ok(!request.tools.some(({ name }) => name === "set_schedule" || name === "run_command"));
    if (++turn === 1) return { content: "", finishReason: "tool_calls", toolCalls: [
      { id: "search", name: "search_public_github", arguments: '{"query":"filing version comparison"}' },
    ] };
    if (turn === 2) return { content: "", finishReason: "tool_calls", toolCalls: [
      { id: "invalid", name: "inspect_public_github", arguments: '{"repository":"https://untrusted.invalid/repo"}' },
      { id: "inspect", name: "inspect_public_github", arguments: '{"repository":"fixture/project"}' },
    ] };
    return { content: "Done", toolCalls: [], finishReason: "stop" };
  } } });
  const result = await cycle({ cycleId: "C-fixture", situation: "Review public tools.", ops, signal: new AbortController().signal });
  assert.equal(result.status, "completed");
  assert.deepEqual(urls.map(({ pathname }) => pathname), ["/search/repositories", "/repos/fixture/project", "/repos/fixture/project/readme"]);
  assert.equal(urls[0]?.searchParams.get("q"), "filing version comparison is:public");
  const [limited] = publicGitHubTools(async () => new Response(null, {
    status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1796286366" },
  }), { token: "fixture-token" });
  await assert.rejects(async () => limited!.execute({ query: "filing version comparison" }, {
    runId: "fixture", toolCallId: "search", signal: new AbortController().signal, context: { ops },
  }), /Public GitHub rate limit.*reset.*do not retry/);
});

test("GitHub keeps separate quota state, reuses checked evidence and never redirects a credential", async () => {
  const start = Date.parse("2026-12-03T08:00:00Z");
  let time = start;
  let searchCalls = 0;
  let coreCalls = 0;
  const entry = { full_name: "fixture/project", private: false };
  const [search, inspect] = publicGitHubTools(async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://api.github.com");
    assert.equal(init?.redirect, "error");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), "Bearer fixture-token");
    if (url.pathname === "/search/repositories") {
      searchCalls++;
      if (searchCalls === 1) return Response.json({ items: [entry] }, { headers: { etag: '"fixture"' } });
      assert.equal(headers.get("if-none-match"), '"fixture"');
      return new Response(null, { status: 304 });
    }
    coreCalls++;
    if (coreCalls === 1) return new Response(null, { status: 403, headers: {
      "x-ratelimit-remaining": "0", "x-ratelimit-reset": `${(start + 90_000) / 1000}`,
    } });
    return url.pathname.endsWith("/readme") ? new Response("Fixture README") : Response.json(entry);
  }, { now: () => time, token: "fixture-token" });
  const execution = { runId: "fixture", toolCallId: "fixture", signal: new AbortController().signal,
    context: { ops: {} as ManagerOps } };
  const inspectProject = async () => inspect!.execute({ repository: "fixture/project" }, execution);
  const searchProjects = () => search!.execute({ query: "filing version comparison" }, execution);
  await assert.rejects(inspectProject, /rate limit/);
  await assert.rejects(inspectProject, /do not retry before reset/);
  assert.equal(coreCalls, 1);
  const first = await searchProjects();
  time += 91_000;
  assert.match((await inspectProject()).content, /Fixture README/);
  assert.deepEqual(await searchProjects(), first);
  assert.equal(searchCalls, 1);
  time = start + 601_000;
  const revalidated = JSON.parse((await searchProjects()).content);
  assert.equal(revalidated.inspectedAt, new Date(time).toISOString());
  assert.equal(revalidated.repositories[0].name, "fixture/project");
  assert.equal(searchCalls, 2);

  let secondaryCalls = 0;
  const [limitedSearch, limitedInspect] = publicGitHubTools(async () => {
    secondaryCalls++;
    return Response.json({ message: "You have exceeded a secondary rate limit" }, { status: 403 });
  }, { now: () => time, token: "fixture-token" });
  await assert.rejects(async () => limitedInspect!.execute({ repository: "fixture/project" }, execution), /rate limit/);
  await assert.rejects(async () => limitedSearch!.execute({ query: "filing version comparison" }, execution), /do not retry before reset/);
  assert.equal(secondaryCalls, 1);
});

test("public GitHub pins authenticated source and license reads to a single public revision", async () => {
  const commit = "1".repeat(40);
  const blob = "2".repeat(40);
  const license = "License text\n".repeat(400);
  const source = "def daily_index(): pass\n";
  const paths: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://api.github.com");
    assert.equal(init?.method, "GET");
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture-token");
    paths.push(url.pathname);
    if (url.pathname === "/repos/fixture/internal") return Response.json({ full_name: "fixture/internal", private: false, visibility: "internal" });
    if (url.pathname === "/repos/fixture/project") return Response.json({ full_name: "fixture/project", private: false });
    if (url.pathname.endsWith("/commits")) return Response.json([{ sha: commit }]);
    assert.equal(url.searchParams.get("ref"), commit);
    if (url.pathname.endsWith("/contents")) return Response.json([{ name: "LICENSE", type: "file" }, { name: "src", type: "dir" }]);
    const text = url.pathname.endsWith("/LICENSE") ? license : source;
    return Response.json({ type: "file", sha: blob, size: Buffer.byteLength(text), encoding: "base64", content: Buffer.from(text).toString("base64") });
  };
  const execution = { runId: "fixture", toolCallId: "read", signal: AbortSignal.timeout(10_000), context: { ops: {} as ManagerOps } };
  const tools = publicGitHubTools(fetcher, { token: "fixture-token" });
  const read = tools.find(({ name }) => name === "read_public_github")!;
  const root = JSON.parse((await read.execute({ repository: "fixture/project" }, execution)).content);
  assert.equal(root.commit, commit);
  assert.deepEqual(root.entries.map(({ name }: { name: string }) => name), ["LICENSE", "src"]);
  const implementation = JSON.parse((await read.execute({ repository: "fixture/project", commit, path: "src/daily index.py" }, execution)).content);
  assert.equal(implementation.excerpt, source);
  assert.equal(implementation.source, `https://github.com/fixture/project/blob/${commit}/src/daily%20index.py`);
  const first = JSON.parse((await read.execute({ repository: "fixture/project", commit, path: "LICENSE" }, execution)).content);
  const last = JSON.parse((await read.execute({ repository: "fixture/project", commit, path: "LICENSE", offset: first.nextOffset }, execution)).content);
  assert.equal(first.excerpt + last.excerpt, license);
  assert.equal(last.nextOffset, null);
  assert.equal(paths.filter((value) => value.endsWith("/commits")).length, 1);
  assert.equal((await read.execute({ repository: "fixture/project", commit, path: "../private" }, execution)).isError, true);
  await assert.rejects(async () => read.execute({ repository: "fixture/internal" }, execution), /not a verified public repository/);
  assert.equal(paths.at(-1), "/repos/fixture/internal");
  const prior = paths.length;
  for (const tool of publicGitHubTools(fetcher)) {
    await assert.rejects(async () => tool.execute({ repository: "fixture/project", query: "public project" }, execution), /credential is missing/);
  }
  assert.equal(paths.length, prior);
});

test("GitHub credential file is optional but rejects an exposed or linked token", { skip: process.platform !== "linux" }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "wf-github-credential-"));
  try {
    assert.equal(await readPublicGitHubToken(root), undefined);
    const token = "github_pat_fixture_fixture_fixture";
    const file = path.join(root, "github-public-token");
    await writeFile(file, token, { mode: 0o644 });
    await assert.rejects(readPublicGitHubToken(root), /protected Manager-only/);
    await rm(file);
    await writeFile(path.join(root, "outside"), token, { mode: 0o600 });
    await symlink(path.join(root, "outside"), file);
    await assert.rejects(readPublicGitHubToken(root), /protected Manager-only/);
    await rm(file);
    await writeFile(file, token, { mode: 0o600 });
    assert.equal(await readPublicGitHubToken(root), token);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("only opted-in full Manager and dispatched workspace Workers get public cache tools", async context => {
  await mkdir(path.resolve("temp"), { recursive: true });
  const root = await mkdtemp(path.resolve("temp/local-research-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const ops = { agents: () => [{ name: "workspace", description: "Fixture worker" }],
    capabilities: () => ({ notifications: false, landing: false }) } as unknown as ManagerOps;
  for (const localResearch of [false, true]) {
    const config = parseHostConfig({ dataDir: root, network: false, model: { model: "fixture", baseUrl: "http://127.0.0.1:1/v1" },
      manager: { localResearch } }, root);
    const cycle = createFullManagerCycle({ model: { async generate({ tools, messages }) {
      assert.equal(tools.some(tool => tool.name === "read_local_research"), localResearch);
      assert.equal(JSON.stringify(messages).includes("read_local_research"), localResearch);
      return { content: "Done", finishReason: "stop", toolCalls: [] };
    } } }, config, {});
    const result = await cycle({ cycleId: "fixture", ops, background: "", sections: [], situation: "Check tools", signal: context.signal });
    assert.equal(result.status, "completed", result.error);
    for (const mode of ["cli", "full", "trial", "report"]) {
      const request = parseRunRequest({ input: "Check tools", ...(mode !== "cli" && {
        managerTaskId: "T-0001", managerRunId: "00000000-0000-0000-0000-000000000001",
      }) });
      const run = await startLocalRun(config, request, { signal: context.signal,
        env: { WEALTH_FARM_TRIAL_WORKERS: mode === "trial" ? "1" : "0", WEALTH_FARM_REPORT_ONLY: mode === "report" ? "1" : "0" },
        model: { async generate({ tools, messages }) {
          assert.equal(tools.some(tool => tool.name === "read_local_research"), localResearch && mode === "full");
          assert.equal(JSON.stringify(messages).includes("read_local_research"), localResearch && mode === "full");
          assert.doesNotMatch(JSON.stringify(messages), /committed delivery snapshot/);
          return { content: "Done", finishReason: "stop", toolCalls: [] };
        } },
      });
      const lines = [];
      for await (const line of runStream(run, run.runId)) lines.push(line);
      assert.ok(lines.some(line => line.kind === "result" && line.status === "completed"));
    }
  }
});

test("Developer loads the pinned owner guide on demand even after HEAD changes", async context => {
  await mkdir(path.resolve("temp"), { recursive: true });
  const root = await mkdtemp(path.resolve("temp/owner-guide-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "commit.gpgsign=false",
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args]);
  git("init", "-q");
  const development = ".agent/docs/develop/development_rule.md";
  for (const [file, body] of Object.entries({ "src/ai_harness/manager/config.example.json": "{}",
    ".agent/AGENT_README.md": "owner memo", ".agent/docs/common/working_principles.md": "owner principles",
    [development]: "original development details" })) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), body);
  }
  git("add", ".");
  git("commit", "-qm", "Owner guidance");
  const pinned = await committedProjectRules(root);
  assert.ok(pinned);
  assert.match(pinned.rules, /owner memo[\s\S]*owner principles/);
  assert.ok(pinned.rules.includes(pinned.guide.name));
  assert.doesNotMatch(pinned.rules, /original development details/);
  git("rm", "-q", development);
  git("commit", "-qm", "Remove development guide");
  assert.match((await pinned.guide.execute()).content, /original development details/);
  await assert.rejects(committedProjectRules(root), /Missing or invalid committed/);
});

test("Manager describes local review and only advertises enabled test landing", () => {
  for (const workProgram of [false, true]) {
    const config = parseHostConfig({ dataDir: "state", model: { model: "fixture", baseUrl: "http://127.0.0.1:1/v1" },
      repository: { path: "repo" }, manager: { workProgram, environment: ["owner preference"], landTests: ["tests/"] } }, tmpdir());
    const environment = wealthFarmEnvironment(config, "fixture");
    const instructions = environment.sections.flatMap(section => section.lines).join("\n");
    assert.match(instructions, /owner-review/);
    assert.match(instructions, /owner preference/);
    assert.doesNotMatch(instructions, /manager review|by editing them/);
    assert.equal(instructions.includes("land_changes"), !workProgram);
    assert.ok(environment.tools?.length);
  }
});

test("formal inputs distinguish the live deployment from a Worker checkout", () => {
  const config = parseHostConfig({ dataDir: tmpdir(), model: { model: "fixture", baseUrl: "http://127.0.0.1:1/v1" },
    manager: { calendarWork: true, publicGitHub: true } }, tmpdir());
  assert.deepEqual(managerWorkerContext(config, { agent: "workspace" }), []);
  const instructions = managerWorkerContext(config, { agent: "developer", managerTaskId: "T-0001" }, true).join("\n");
  assert.match(instructions, /not the live Manager installation/);
  assert.match(instructions, /owner-approved requirements.*calendar-publish.*exact deadline.*validity expiry/);
  assert.doesNotMatch(instructions, /Windows owner|-CalendarBriefFile/);
  assert.match(instructions, /read_public_github for source and license text/);
  assert.match(instructions, /Direct GitHub commands are blocked/);
});

test("formal Worker egress refuses direct GitHub connections without relaxing existing denials", async () => {
  const proxy = new AuthenticatedGitHubEgress({ allow: ["api.github.com:443", "127.0.0.1:8080"] });
  for (const host of ["api.github.com", "GITHUB.COM.", "raw.githubusercontent.com", "codeload.github.com"]) {
    assert.match((await proxy.resolve(host, 443) as { reason: string }).reason, /authenticated public GitHub Worker tools/);
  }
  assert.deepEqual(await proxy.resolve("127.0.0.1", 8080), { address: "127.0.0.1" });
  assert.ok("reason" in await proxy.resolve("127.0.0.1", 443));
});

test("dispatched offline Worker controls authenticated public GitHub tools without exposing the token", { skip: process.platform !== "linux" }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "wf-worker-github-"));
  const token = "github_pat_fixture_fixture_fixture";
  const savedFetch = globalThis.fetch;
  const paths: string[] = [];
  const signal = AbortSignal.timeout(10_000);
  try {
    const config = parseHostConfig({ dataDir: root, network: false, model: { model: "fixture", baseUrl: "http://127.0.0.1:1/v1" },
      manager: { publicGitHub: true } }, root);
    await writeFile(path.join(root, "github-public-token"), token, { mode: 0o600 });
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.origin, "https://api.github.com");
      assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${token}`);
      paths.push(url.pathname);
      const item = { full_name: "fixture/project", private: false };
      if (url.pathname.endsWith("/contents/LICENSE")) {
        assert.equal(url.searchParams.get("ref"), "1".repeat(40));
        return Response.json({ type: "file", sha: "2".repeat(40), encoding: "base64", size: 12, content: Buffer.from("license text").toString("base64") });
      }
      return url.pathname === "/search/repositories" ? Response.json({ items: [item] }) :
        url.pathname.endsWith("/readme") ? new Response("public README evidence") : Response.json(item);
    };
    const calls = [
      { id: "search", name: "search_public_github", arguments: '{"query":"fixture project"}' },
      { id: "inspect", name: "inspect_public_github", arguments: '{"repository":"fixture/project"}' },
      { id: "read", name: "read_public_github", arguments: JSON.stringify({ repository: "fixture/project", commit: "1".repeat(40), path: "LICENSE" }) },
    ];
    for (const dispatched of [true, false]) {
      const request = parseRunRequest({ agent: "workspace", input: "Investigate a public repository.", ...(dispatched ? {
        managerTaskId: "T-0001", managerRunId: "00000000-0000-0000-0000-000000000001",
      } : {}) });
      let turns = 0;
      const run = await startLocalRun(config, request, { signal, env: { WEALTH_FARM_WORKER_GITHUB_CREDENTIALS: root }, model: {
        async generate({ tools, messages }) {
          assert.ok(!JSON.stringify(messages).includes(token));
          for (const call of calls) assert.equal(tools.some(({ name }) => name === call.name), dispatched);
          if (dispatched && turns++ === 0) return { content: "", finishReason: "tool_calls", toolCalls: calls };
          if (dispatched) {
            assert.match(JSON.stringify(messages), /public README evidence/);
            assert.match(JSON.stringify(messages), /license text/);
          }
          return { content: "Verified", finishReason: "stop", toolCalls: [] };
        },
      } });
      try {
        let next = await run.events.next();
        while (!next.done) next = await run.events.next();
        assert.equal(next.value.status, "completed");
      } finally { await run.finish(signal); }
    }
    assert.deepEqual([...new Set(paths)].sort(), ["/repos/fixture/project", "/repos/fixture/project/contents/LICENSE", "/repos/fixture/project/readme", "/search/repositories"]);
  } finally { globalThis.fetch = savedFetch; await rm(root, { recursive: true, force: true }); }
});

test("trial scheduling caps Worker concurrency and pauses when the config loses isolation", { skip: process.platform !== "linux" }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "wf-worker-trial-"));
  try {
    const file = path.join(root, "manager.json");
    const config = { dataDir: root, network: false, model: { model: "fixture", baseUrl: "http://127.0.0.1:1/v1" },
      manager: { concurrency: 10, discovery: false } };
    await writeFile(file, JSON.stringify(config));
    const settings = trialWorkerSettings(file);
    const active = await settings.read();
    assert.equal(active.concurrency, 5);
    assert.equal(active.run, true);
    await assert.rejects(settings.update({ concurrency: 10 }), /controlled by the owner/);
    await writeFile(file, JSON.stringify({ ...config, network: true }));
    assert.equal((await settings.read()).run, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("full Manager schedule reads and updates without losing Wealth Farm capability configuration", { skip: process.platform !== "linux" }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "wf-full-settings-"));
  try {
    const file = path.join(root, "manager.json");
    await writeFile(file, JSON.stringify({ dataDir: root, network: true,
      model: { model: "fixture", baseUrl: "http://127.0.0.1:1/v1" }, manager: {
        calendarWork: true, publicGitHub: true, discovery: true, minInfoReportGapMinutes: 60,
      } }));
    const settings = fullManagerSettings(file);
    assert.equal((await settings.read()).discovery, true);
    assert.equal((await settings.update({ wakeIntervalMin: 45 })).wakeIntervalMin, 45);
    const config = await readHostConfig(file);
    assert.equal(config.manager?.calendarWork, true);
    assert.equal(config.manager?.publicGitHub, true);
    assert.equal(config.manager?.minInfoReportGapMinutes, 60);
    assert.equal(config.network, true);
    const output: string[] = [];
    assert.equal(await managerMain(["status", "--config", file], { env: {}, log() {}, out: (text) => output.push(text) }), 0);
    assert.match(output.join(""), /host: not running/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("local owner notices survive readback and only the finished risk notice is withdrawn", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "wf-local-notices-"));
  try {
    const notifier = localNotifier(root);
    const notice = { id: "K-fixture", at: new Date().toISOString(), action: "Test", recovery: "Read status", hostPid: process.pid };
    await notifier.send({ reportId: "R-20261203-001", title: "Report", reason: "Requires review" });
    await notifier.post(notice, "Changes held");
    assert.match((await readLocalNotices(root)).at(-1)?.message ?? "", /Changes held/);
    await notifier.withdraw(notice.id);
    assert.deepEqual((await readLocalNotices(root)).map(({ id }) => id), ["R-20261203-001"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("project upgrade layout detects state through a link into the outer deployment", { skip: process.platform !== "linux" }, async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "wf-layout-")));
  try {
    const deployment = path.join(root, "deployment");
    const runtime = path.join(deployment, "agent_loop");
    const skills = path.join(runtime, "skills");
    const adapter = path.join(deployment, "src/ai_harness/manager/runtime");
    await mkdir(skills, { recursive: true });
    await mkdir(adapter, { recursive: true });
    const linked = path.join(root, "linked");
    await symlink(adapter, linked);
    const file = path.join(root, "calendar.json");
    const config = { dataDir: path.join(root, "state"), skills: [skills],
      model: { model: "fixture", baseUrl: "http://127.0.0.1:1/v1" }, manager: { run: false, discovery: false, calendarReports: true } };
    await writeFile(file, JSON.stringify(config));
    assert.equal((await inspectUpgradeLayout(file, runtime)).ok, true);
    const dataDir = path.join(linked, "future-state");
    await writeFile(file, JSON.stringify({ ...config, dataDir }));
    assert.deepEqual((await inspectUpgradeLayout(file, runtime)).issues, [{ field: "dataDir", location: dataDir }]);
    await writeFile(file, "fixture-invalid-json");
    await assert.rejects(inspectUpgradeLayout(file, runtime), { message: "config must contain valid JSON" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("calendar work publishes atomically and supplies actionable current inputs, not stale or partial rows", {
  skip: process.platform !== "linux" || process.getuid?.() !== 0,
}, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "wf-calendar-work-"));
  try {
    const configFile = path.join(root, "config.json");
    const state = path.join(root, "manager");
    await mkdir(state, { mode: 0o700 });
    await writeFile(configFile, JSON.stringify({ dataDir: root, network: false,
      model: { model: "fixture", baseUrl: "http://127.0.0.1:1/v1" }, manager: { run: false, calendarWork: true, discovery: false } }));
    const entry = fileURLToPath(new URL("../../../ai_harness/manager/runtime/main.ts", import.meta.url));
    const publish = (input: unknown, status: number, outcome: string) => {
      const processResult = spawnSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", entry,
        "manager", "calendar-publish", "--config", configFile], { input: JSON.stringify(input), encoding: "utf8", timeout: 10_000 });
      assert.equal(processResult.status, status, processResult.stdout + processResult.stderr);
      assert.equal(JSON.parse(processResult.stdout).status, outcome);
    };
    const now = Date.now();
    const stamp = (offset: number) => new Date(now + offset).toISOString();
    const ops = { agents: () => [{ name: "workspace", description: "Fixture" }],
      capabilities: () => ({ notifications: false, landing: false }) } as unknown as ManagerOps;
    const result = async (after = 0) => withCalendarWork(async ({ situation }) => ({ status: "completed", summary: situation }), state, () => now + after)(
      { cycleId: "C-fixture", situation: "Review owner work.", ops, signal: new AbortController().signal });
    assert.match((await result()).summary!, /missing_snapshot/);
    const review = { objective: "Compare the approved fixture inputs", acceptance: "Identify whether the dates agree", expiresAt: stamp(60_000) };
    const first = { createdAt: stamp(-3000), gapCount: 0, rows: [
      { node: "a".repeat(64), deadline: stamp(-6000), status: "due", review },
      { node: "b".repeat(64), deadline: stamp(-6000), status: "blocked", review },
      { node: "c".repeat(64), deadline: stamp(-6000), status: "delayed", review },
    ] };
    publish(first, 0, "published");
    const prompt = (await result()).summary!;
    assert.match(prompt, /CAL-aaaaaaaaaaaaaaaa/);
    assert.equal(prompt.match(/Compare the approved fixture inputs/g)?.length, 1);
    assert.doesNotMatch((await result(120_000)).summary!, /Compare the approved fixture inputs/);
    assert.match((await result(46 * 60_000)).summary!, /stale_snapshot/);
    publish({ ...first, createdAt: stamp(-4000), rows: [] }, 2, "older_snapshot");
    assert.match((await result()).summary!, /CAL-aaaaaaaaaaaaaaaa/);
    publish({ ...first, createdAt: stamp(-2000), gapCount: 1 }, 2, "partial_snapshot");
    assert.match((await result()).summary!, /partial_snapshot/);
    assert.doesNotMatch((await result()).summary!, /CAL-aaaaaaaaaaaaaaaa/);
    publish({ ...first, createdAt: stamp(-1000), rows: [] }, 0, "published");
    assert.match((await result()).summary!, /no_due_nodes/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("calendar report and receipt commit together and are readable by ManagerStore", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "wf-calendar-"));
  try {
    const store = new WealthFarmManagerStore(root);
    const clock = () => new Date("2026-12-02T10:00:00Z");
    const input = { key: `${"a".repeat(64)}:due`, title: "Calendar reminder", summary: "Anonymous calendar node", expiresAt: clock().getTime() + 60_000 };
    const previous = process.env.WEALTH_FARM_PREVIOUS_AGENT_LOOP;
    const initial = previous ? new (await import(pathToFileURL(path.join(previous, "src/index.ts")).href)).ManagerStore(root) as WealthFarmManagerStore : store;
    await initial.init();
    await initial.migrateToSQLite();
    const first = await initial.deliverCalendarReport(input, clock);
    assert.deepEqual(first, { status: "delivered", reportId: "R-20261202-001" });
    assert.equal((await store.readReport("R-20261202-001"))?.report.meta.status, "for-info");
    assert.deepEqual(await store.deliverCalendarReport(input, clock), { status: "already_delivered", reportId: "R-20261202-001" });
    const second = { ...input, key: `${"b".repeat(64)}:overdue`, expiresAt: input.expiresAt + 86_400_000 };
    assert.deepEqual(await store.deliverCalendarReport(second, clock), { status: "daily_limit" });
    const db = openCalendarDatabase(path.join(root, "manager.sqlite"));
    try {
      db.exec("CREATE TRIGGER reject_receipt BEFORE INSERT ON calendar_deliveries BEGIN SELECT RAISE(ABORT, 'fixture rejected receipt'); END;");
      await assert.rejects(store.deliverCalendarReport(second, () => new Date("2026-12-03T10:00:00Z")), /fixture rejected receipt/);
      assert.equal(await store.readReport("R-20261203-001"), undefined);
      assert.equal(db.prepare("SELECT count(*) AS total FROM calendar_deliveries").get()?.total, 1);
      db.exec("DROP TRIGGER reject_receipt");
      const tomorrow = () => new Date("2026-12-03T10:00:00Z");
      assert.deepEqual(await store.deliverCalendarReport(second, tomorrow), { status: "delivered", reportId: "R-20261203-001" });
      assert.deepEqual(await initial.deliverCalendarReport(second, tomorrow), { status: "already_delivered", reportId: "R-20261203-001" });
    } finally {
      db.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an empty owner review hands a pending report to Manager without reentering the inbox", { skip: process.platform !== "linux" }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "wf-owner-handoff-"));
  try {
    const configFile = path.join(root, "manager.json");
    await writeFile(configFile, JSON.stringify({ dataDir: root, network: false, model: { model: "fixture", baseUrl: "http://127.0.0.1:1/v1" },
      manager: { run: false, discovery: false } }));
    const store = new DeliveryStore(path.join(root, "manager"));
    await store.init();
    await store.migrateToSQLite();
    const output: string[] = [];
    const service = (action: string) => managerMain(["service", action, "--config", configFile],
      { env: {}, out: (text) => output.push(text), log: () => {} });
    assert.equal(await service("status"), 0);
    assert.equal(JSON.parse(output.pop()!).data.canStart, false);
    assert.equal(await service("start"), 2);
    assert.equal(JSON.parse(output.pop()!).error.code, "unavailable");
    const report = await store.createReport({ now: new Date(), title: "Pending fixture", tasks: [],
      draft: { summary: "Unchanged text", decisions: [{ title: "Leave pending", proposal: "Explicit approval required" }] } });
    const read = parseReviewResponse(await executeOwnerReview(configFile, { version: 1, op: "getReport", id: report.id }), "getReport");
    assert.ok(read.ok);
    assert.equal(read.data.status, "awaiting-review");
    const request = { version: 1, op: "saveReview", id: report.id, tag: read.data.tag, decisions: [], comment: "  " };
    const saved = parseReviewResponse(await executeOwnerReview(configFile, request), "saveReview");
    assert.ok(saved.ok);
    assert.equal(saved.data.report.status, "reviewed");
    assert.equal(saved.data.report.body, read.data.body);
    assert.deepEqual(saved.data.report.decisions, read.data.decisions);
    assert.equal(saved.data.report.pendingDecisions, 1);
    const replay = await executeOwnerReview(configFile, request);
    assert.ok(!replay.ok && replay.error.code === "conflict");
    const list = async (group: "active" | "completed") => {
      const list = parseReviewResponse(await executeOwnerReview(configFile, { version: 1, op: "listReports", group, limit: 10, offset: 0 }), "listReports");
      assert.ok(list.ok);
      return list.data.reports;
    };
    assert.deepEqual(await list("active"), []);
    assert.equal((await list("completed"))[0]?.status, "reviewed");
    assert.equal((await store.listReports(["reviewed"])).reports[0]?.id, report.id);
    const acknowledged = await store.updateReport(report.id, saved.data.report.tag,
      (source) => acknowledgeReview(source, "Pending approval is not authorization", new Date().toISOString()));
    assert.equal(acknowledged.report.meta.status, "acknowledged");
    assert.deepEqual(acknowledged.report.decisions, read.data.decisions);
    assert.deepEqual(await list("active"), []);
    assert.equal((await list("completed"))[0]?.status, "acknowledged");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("trusted replay gates report creation and merging the exact audited commit", { skip: process.platform !== "linux" }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "wf-delivery-"));
  try {
    const repository = path.join(root, "repo");
    const git = (...args: string[]) => execFileSync("git", ["-C", repository, "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
    execFileSync("git", ["init", "-qb", "main", repository]);
    git("config", "user.name", "Fixture Owner");
    git("config", "user.email", "fixture@invalid.example");
    git("commit", "-qm", "Base", "--allow-empty");
    const base = git("rev-parse", "HEAD");
    const name = "agent/replayed";
    git("switch", "-qc", name);
    await writeFile(path.join(repository, "fixture.txt"), "reviewed fixture\n");
    git("add", "fixture.txt");
    git("commit", "-qm", "Fixture change");
    const head = git("rev-parse", "HEAD");
    git("switch", "-q", "main");

    const store = new DeliveryStore(path.join(root, "state"), repository);
    await store.init();
    await store.migrateToSQLite();
    const now = new Date();
    const at = now.toISOString();
    const review = { taskId: "T-0001", runId: "00000000-0000-0000-0000-000000000001" };
    await store.writeTask({ id: review.taskId, status: "accepted", title: "Independent fixture review", instructions: "Review fixture", agent: "developer",
      origin: { kind: "discovery" }, base: name, revision: 1, attempt: 1, createdAt: at, updatedAt: at, sessionId: "review-fixture", notes: [],
      runs: [{ runId: review.runId, revision: 1, attempt: 1, startedAt: at, finishedAt: at, outcome: "completed", inputCommit: head }] });
    const input = { now, title: "Fixture delivery", tasks: [], draft: { summary: "Fixture", decisions: [{ title: "Land change", proposal: "Approve fixture",
      audit: { deliverables: [{ name, base, head, review, files: [{ path: "fixture.txt", added: 1, deleted: 0 }] }] } }] } };
    await assert.rejects(store.createReport(input), /requires trusted host replay/);
    const log = path.join(root, "replay.log");
    await writeFile(log, "Offline fixture check passed", { mode: 0o600 });
    const registry = hostReplayRegistry(store, repository);
    await assert.rejects(registry.record(name, base, "check fixture", log, "owner"), /no longer points/);
    const receipt = await registry.record(name, head, "check fixture", log, "owner");
    const report = await store.createReport(input);
    assert.deepEqual((await store.readAudit(report.id))?.items[0]?.deliverables?.[0], { ...input.draft.decisions[0]!.audit.deliverables[0], hostReplay: receipt });

    const change = { decisions: { D1: { decision: "approve" as const } } };
    const stored = (await store.readReport(report.id))!;
    let wakes = 0;
    const server = createServer((_request, reply) => { wakes++; reply.end(); });
    await new Promise<void>((ready, reject) => server.once("error", reject).listen(store.paths.socket, ready));
    try {
      await recordOwnerReview(new ManagerStore(store.root), report.id, stored.tag, change, "owner", "owner-review");
      assert.equal(wakes, 0);
      assert.equal(git("rev-parse", "HEAD"), base);
    } finally { await new Promise<void>((closed) => server.close(() => closed())); }
    await rm(path.join(store.root, "host-replay"), { recursive: true });
    assert.equal((await reviewDelivery(store, report.id, change, "owner", repository)).merges[0]?.ok, false);
    assert.equal(git("rev-parse", "HEAD"), base);
    await registry.record(name, head, "check fixture", log, "owner");
    assert.equal((await reviewDelivery(store, report.id, change, "owner", repository)).merges[0]?.ok, true);
    assert.equal(git("show", "HEAD:fixture.txt"), "reviewed fixture");
  } finally { await rm(root, { recursive: true, force: true }); }
});