import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { ManagerStore, type ManagerOps } from "../../../../agent_loop/src/index.ts";
import { openCalendarDatabase, WealthFarmManagerStore } from "../../../ai_harness/manager/runtime/calendar-store.ts";
import { inspectUpgradeLayout, parseHostConfig } from "../../../ai_harness/manager/runtime/config.ts";
import { DeliveryStore, recordOwnerReview, reviewDelivery } from "../../../ai_harness/manager/runtime/delivery.ts";
import { createReportOnlyCycle } from "../../../ai_harness/manager/runtime/manager.ts";
import { hostReplayRegistry } from "../../../ai_harness/manager/runtime/replay.ts";
import { createLocalModel } from "../../../ai_harness/manager/runtime/run.ts";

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
  const cycle = createReportOnlyCycle({ model: { async generate(request) {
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
      await recordOwnerReview(new ManagerStore(store.root), report.id, stored.tag, change, "owner", "vscode-owner-review");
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