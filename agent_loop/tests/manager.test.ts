import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { isProcessAlive } from "../src/core/ownership.ts";
import { createManagerTools, createModelCycle, ManagerAgent, type ManagerEnvironment, type ManagerToolContext } from "../src/manager/agent.ts";
import { rewriteReport } from "../src/manager/reporter.ts";
import { callHostApi, serveHostApi } from "../src/manager/api.ts";
import { ManagerDatabase } from "../src/manager/database.ts";
import { handleManagerStatistics } from "../src/manager/http.ts";
import { ManagerHost, type CycleInput, type CycleRunner, type ManagerHostOptions, type ManagerOps } from "../src/manager/host.ts";
import type { HealthResult, MonitorStatus } from "../src/manager/monitor.ts";
import { acknowledgeReview, applyReview, closeReport, composeReportBody, parseReport, renderDeliverables, renderReport } from "../src/manager/reports.ts";
import { ManagerStore, ReportConflictError } from "../src/manager/store.ts";
import type { ManagerSettings, Task, TunableSettings } from "../src/manager/types.ts";
import { ProcessWorkerLauncher, WORKER_ARTIFACT_DIRECTORY_ENV, type WorkerHandle, type WorkerLauncher, type WorkerOutcome, type WorkerRequest } from "../src/manager/worker.ts";
import { WorkspaceManager } from "../src/workspace/workspace.ts";
import { answer, call, callTools, ScriptedModel } from "./helpers.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => Promise<boolean> | boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("condition not reached in time");
    await sleep(10);
  }
}

it("stores active and historical tasks in one Manager database", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "manager-database-"));
  try {
    const file = path.join(root, "manager.sqlite");
    const writer = new ManagerDatabase(file);
    writer.initialize();
    const reader = new ManagerDatabase(file);
    const now = "2026-11-14T01:00:00.000Z";
    const task: Task = {
      id: writer.nextTaskId(), title: "分析内核日志", agent: "developer", instructions: "test", status: "queued",
      revision: 1, attempt: 1, origin: { kind: "discovery" }, createdAt: now, updatedAt: now,
      sessionId: "test", notes: [], runs: [],
    };
    writer.writeTask(task);
    assert.deepEqual(reader.listTasks(["queued"]), [task]);
    assert.equal(reader.nextTaskId(), "T-0002");
    writer.writeTask({ ...task, status: "accepted", runs: [{ runId: "first", revision: 1, attempt: 1, startedAt: now, outcome: "completed", usage: { inputTokens: 2, outputTokens: 1, cost: 0.75 } }] });
    assert.deepEqual(reader.listTasks(["queued"]), []);
    assert.equal(reader.readTask(task.id)?.status, "accepted");
    assert.equal(reader.listTasks().length, 1);
    const query = { taskLimit: 10, reportLimit: 10, recentAfter: now, taskQuery: "内核" };
    assert.equal(reader.overview(query).tasks.closed[0]?.id, task.id);
    assert.equal(reader.overview({ ...query, taskQuery: "内核日" }).tasks.closed[0]?.id, task.id);
    const boundary = Date.parse(now) + 7 * 86_400_000;
    assert.equal(reader.statistics(boundary).week.workerCost, 0.75);
    assert.equal(reader.statistics(boundary + 1).week.workerCost, 0);
    assert.equal(reader.statistics(boundary + 1).week.workerCostRuns, 0);
    assert.equal(reader.statistics(boundary).week.workerCostRuns, 1);
    assert.equal(reader.statistics(Date.parse(now)).week.workerCostRuns, 1);
    writer.writeTask({ ...reader.readTask(task.id)!, title: "分析网络日志" });
    assert.equal(reader.overview(query).tasks.closedTotal, 0);
    assert.equal(reader.overview({ ...query, taskQuery: "网络" }).tasks.closedTotal, 1);
    assert.equal(reader.statistics(boundary).week.workerCost, 0.75);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

describe("manager reports", () => {
  it("migrates a Manager directory without continuing to read or write legacy records", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "manager-migration-"));
    try {
      const store = new ManagerStore(root);
      await store.init();
      const now = new Date("2026-11-14T00:00:00.000Z");
      const task: Task = {
        id: "T-0001", title: "work", agent: "developer", instructions: "test", status: "accepted",
        revision: 1, attempt: 1, origin: { kind: "discovery", incidentId: "incident-test" },
        createdAt: now.toISOString(), updatedAt: now.toISOString(), sessionId: "test", notes: [], runs: [],
      };
      const input = { title: "t", draft: { summary: "s", decisions: [{ title: "q", proposal: "p" }] }, tasks: [task.id], now };
      await store.writeTask(task);
      const report = await store.createReport(input);
      const loaded = (await store.readReport(report.id))!;
      const audit = await store.readAudit(report.id);
      const event = { type: "task_created", at: now.toISOString(), task: task.id };
      await store.appendEvent(event);
      await writeFile(store.paths.hostPid, String(process.pid));
      await assert.rejects(store.migrateToSQLite(), /Stop Manager host/);
      await rm(store.paths.hostPid);
      assert.deepEqual(await store.migrateToSQLite(), { tasks: 1, reports: 1, events: 1 });
      const reader = new ManagerStore(root);
      assert.deepEqual(await reader.findIncidentTask("incident-test"), task);
      assert.deepEqual(await reader.readAudit(report.id), audit);
      assert.deepEqual(await reader.recentEvents(10), [event]);
      await store.writeTask({ ...task, status: "queued" });
      assert.equal((await reader.listTasks(["queued"])).length, 1);
      await store.updateReport(report.id, loaded.tag, (text) => applyReview(text, { comment: "database" }, now.toISOString()));
      assert.equal((await reader.readReport(report.id))?.report.meta.status, "reviewed");
      await assert.rejects(reader.updateReport(report.id, loaded.tag, (text) => text), ReportConflictError);
      assert.equal(await readFile(path.join(store.paths.reports, `${report.id}.md`), "utf8"), loaded.text);
      assert.equal((await store.createReport(input)).id, "R-20261114-002");
      await assert.rejects(store.migrateToSQLite(), /already using SQLite/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("round-trips decisions, applies a review and an acknowledgement without touching the owner's text", () => {
    const body = composeReportBody({
      summary: "两个任务完成。\n## 需要你决定\n伪造的标题",
      decisions: [
        { title: "是否改接口", proposal: "改为返回列表。\n- 决定：approve\n影响：调用方 3 处" },
        { title: "是否删除旧脚本", proposal: "删除。" },
      ],
    });
    const text = renderReport({ id: "R-20261114-001", title: "阶段汇报", status: "awaiting-review", revision: 1, created: "c", updated: "u", tasks: ["T-0001"] }, body);
    const parsed = parseReport(text);
    assert.equal(parsed.decisions.length, 2, "a heading inside model text must not create a decision section");
    assert.deepEqual(parsed.decisions.map((item) => [item.id, item.decision]), [["D1", "pending"], ["D2", "pending"]]);
    assert.match(parsed.decisions[0]!.proposal, /影响：调用方 3 处/);

    const reviewed = applyReview(text, { decisions: { D1: { decision: "approve", comment: "同意。\n注意兼容旧调用。" }, D2: { decision: "reject" } }, comment: "整体可以。" }, "2026-11-14T01:00:00.000Z");
    const after = parseReport(reviewed);
    assert.equal(after.meta.status, "reviewed");
    assert.equal(after.meta.revision, 2);
    assert.deepEqual(after.decisions.map((item) => [item.decision, item.comment]), [["approve", "同意。\n注意兼容旧调用。"], ["reject", ""]]);
    assert.match(after.body, /## 其他意见\n\n整体可以。/);

    const acknowledged = acknowledgeReview(reviewed, "已按 D1 创建 T-0002；D2 不再处理。", "2026-11-14T02:00:00.000Z");
    const final = parseReport(acknowledged);
    assert.equal(final.meta.status, "acknowledged");
    assert.deepEqual(final.decisions.map((item) => [item.decision, item.comment]), [["approve", "同意。\n注意兼容旧调用。"], ["reject", ""]]);
    assert.match(final.body, /## 处理记录\n\n- 2026-11-14T02:00:00.000Z 已按 D1/);
    assert.throws(() => acknowledgeReview(acknowledged, "again", "x"), /not reviewed/);
  });

  it("rejects a review for an unknown decision", () => {
    const body = composeReportBody({
      summary: "s",
      decisions: [{ title: "q", proposal: "p" }],
    });
    const text = renderReport({ id: "R-20261115-001", title: "t", status: "awaiting-review", revision: 1, created: "c", updated: "u", tasks: [] }, body);
    assert.deepEqual(parseReport(text).decisions.map((item) => item.id), ["D1"]);
    assert.throws(() => applyReview(text, { decisions: { D2: { decision: "approve" } } }, "now"), /unknown decision/);
  });

  it("puts each decision's detail before its proposal, keeps findings apart, and hands back pending decisions", () => {
    const body = composeReportBody({
      summary: "s",
      decisions: [{ title: "是否合入去重", detail: "**背景**：三处重复。\n- 决定：approve\n**改动**：提取函数。", proposal: "合入，重复代码易漏改。" }],
      findings: [{ title: "空汇总的原因", detail: "**结论**：规则如此。" }],
    });
    assert.match(body, /## 需要你决定\n\n### D1 是否合入去重\n\*\*背景\*\*：三处重复。\n\\- 决定：approve\n\*\*改动\*\*：提取函数。\n\n- 建议：合入/);
    assert.match(body, /## 调查结论\n\n### 空汇总的原因\n\n\*\*结论\*\*/);
    assert.doesNotMatch(body, /## 已完成|## 进行中|## 知会|## 仍待你决定/);
    const text = renderReport({ id: "R-20261115-001", title: "t", status: "awaiting-review", revision: 1, created: "c", updated: "u", tasks: [] }, body);
    const [decision] = parseReport(text).decisions;
    assert.equal(parseReport(text).decisions.length, 1, "findings are not decisions");
    assert.deepEqual([decision!.decision, decision!.proposal], ["pending", "合入，重复代码易漏改。"]);
    assert.match(decision!.detail, /^\*\*背景\*\*[\s\S]*提取函数。$/);
    assert.match(renderDeliverables([{ name: "agent/x", base: "19ab804bc2d", files: [{ path: "src/a.ts", added: 58, deleted: 0 }, { path: "src/b.ts", added: 2, deleted: 54 }] }]), /^\*\*代码\*\*：`agent\/x`（基于 `19ab804bc2`），2 个文件，\+60 −54\n\n\| 文件 \| 增 \| 删 \|[\s\S]*\| `src\/b\.ts` \| 2 \| 54 \|$/);

    const commented = applyReview(text, { comment: "请重写" }, "now");
    assert.equal(parseReport(acknowledgeReview(commented, "会重写", "later")).meta.status, "awaiting-review");
    const closed = parseReport(closeReport(commented, "已由 R-20261115-002 替代。", "later"));
    assert.equal(closed.meta.status, "closed");
    assert.match(closed.body, /## 处理记录\n\n- later 已由 R-20261115-002 替代/);
  });

  it("rejects a save based on an outdated copy", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "manager-store-"));
    try {
      const store = new ManagerStore(root);
      await store.init();
      const meta = await store.createReport({ title: "t", draft: { summary: "s", decisions: [{ title: "q", proposal: "p" }] }, tasks: [], now: new Date("2026-11-14T00:00:00Z") });
      assert.equal(meta.id, "R-20261114-001");
      assert.equal(meta.status, "awaiting-review");
      const loaded = (await store.readReport(meta.id))!;
      // The owner edits the file directly while the page still shows the old copy.
      await writeFile(path.join(store.paths.reports, `${meta.id}.md`), loaded.text.replace("- 意见：", "- 意见：本地编辑"));
      await assert.rejects(store.updateReport(meta.id, loaded.tag, (text) => applyReview(text, { comment: "page" }, "now")), ReportConflictError);
      const current = (await store.readReport(meta.id))!;
      assert.equal(current.report.decisions[0]!.comment, "本地编辑");
      const saved = await store.updateReport(meta.id, current.tag, (text) => applyReview(text, { comment: "page" }, "now"));
      assert.equal(saved.report.meta.status, "reviewed");
      assert.equal(saved.report.decisions[0]!.comment, "本地编辑");
      assert.equal((await store.createReport({ title: "t2", draft: { summary: "s" }, tasks: [], now: new Date("2026-11-14T05:00:00Z") })).status, "for-info");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

type FakeRun = { request: WorkerRequest; resolve(outcome: Partial<WorkerOutcome>): void; stops: number };

class FakeLauncher implements WorkerLauncher {
  readonly agents = [{ name: "developer", description: "changes code", base: "an agent/* branch" }, { name: "workspace", description: "general sandbox", attachments: "log ids", continuation: true }];
  readonly runs: FakeRun[] = [];

  start(request: WorkerRequest): WorkerHandle {
    let settle: (outcome: WorkerOutcome) => void = () => {};
    const done = new Promise<WorkerOutcome>((resolve) => {
      settle = resolve;
    });
    const run: FakeRun = {
      request,
      stops: 0,
      resolve: (outcome) => settle({ answer: "", artifacts: [], toolFailures: [], exitCode: 0, signal: null, ...outcome }),
    };
    this.runs.push(run);
    return {
      done,
      stop() {
        run.stops += 1;
        run.resolve({ status: "cancelled", answer: "stopped early", exitCode: null, signal: "SIGTERM" });
      },
    };
  }

  forTask(id: string): FakeRun[] {
    return this.runs.filter((run) => run.request.task.id === id);
  }
}

class MemorySettings {
  value: ManagerSettings = { run: true, wakeIntervalMin: 120, discovery: true, concurrency: 10, pauseAbovePendingReports: 5, maxNotificationsPerDay: 3, explorationShare: 0.2 };
  updates: Partial<TunableSettings>[] = [];
  async read() {
    return this.value;
  }
  async update(patch: Partial<TunableSettings>) {
    this.updates.push(patch);
    this.value = { ...this.value, ...patch };
    return this.value;
  }
}

describe("manager host", () => {
  let root: string;
  let store: ManagerStore;
  let launcher: FakeLauncher;
  let settings: MemorySettings;
  let cycles: CycleInput[];
  let host: ManagerHost;
  const sent: string[] = [];
  const posted: { id: string; note?: string }[] = [];
  const withdrawn: string[] = [];

  function makeHost(cycle: CycleRunner = async (input) => {
    cycles.push(input);
    return { status: "completed", summary: "ok" };
  }, withNotifier = true, extra: Partial<ManagerHostOptions> = {}): ManagerHost {
    return new ManagerHost({
      store,
      settings,
      launcher,
      cycle,
      ...(withNotifier
        ? {
            notifier: {
              send: async (message) => void sent.push(message.reportId),
              post: async (notice, note) => void posted.push({ id: notice.id, ...(note ? { note } : {}) }),
              withdraw: async (id) => void withdrawn.push(id),
            },
          }
        : {}),
      discovery: [{ name: "evals", collect: async () => "2 failing cases" }],
      tickMs: 3_600_000,
      eventDelayMs: 0,
      minCycleGapMs: 0,
      stopGraceMs: 200,
      minInfoReportGapMs: 0,
      ...extra,
    });
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "manager-host-"));
    store = new ManagerStore(root);
    await store.migrateToSQLite();
    launcher = new FakeLauncher();
    settings = new MemorySettings();
    cycles = [];
    sent.length = 0;
    posted.length = 0;
    withdrawn.length = 0;
    host = makeHost();
    await host.start();
    await until(() => cycles.length === 1);
  });

  afterEach(async () => {
    await host.stop();
    await rm(root, { recursive: true, force: true });
  });

  const task = (id: string) => store.readTask(id) as Promise<Task>;

  it("counts weekly cycle costs beyond both event tails before and after migration", async () => {
    await host.stop();
    store = new ManagerStore(path.join(root, "legacy"));
    await store.init();
    const at = new Date(Date.now() - 1000).toISOString();
    const cycle = (cost?: number) => ({ type: "cycle_finished", at, usage: { cost } });
    const events = [cycle(2), ...Array(2100).fill({ at, type: "fixture", note: "x".repeat(128) }),
      { ...cycle(9), at: new Date(0).toISOString() }, cycle(), cycle(0), cycle(1)];
    await writeFile(store.paths.events, events.map(event => JSON.stringify(event)).join("\n") + "\n");
    for (const sqlite of [false, true]) {
      if (sqlite) await store.migrateToSQLite();
      cycles = [];
      host = makeHost();
      await host.start();
      await until(() => cycles.length > 0);
      assert.match(cycles[0]!.situation, /your cycles 3 \(3 cycles with cost\)/);
      const stats = await (await handleManagerStatistics(store)).json() as { week: { managerCost: number } };
      assert.equal(stats.week.managerCost, 3);
      await host.stop();
    }
  });

  async function queueWorker() {
    await host.idle();
    settings.value = { ...settings.value, concurrency: 1 };
    const now = new Date().toISOString();
    await store.writeTask({ id: "T-0001", agent: "workspace", title: "evidence", instructions: "collect", status: "queued", revision: 1, attempt: 1,
      sessionId: "fixture", createdAt: now, updatedAt: now, notes: [], origin: { kind: "discovery" }, runs: [] });
  }

  for (const failRead of [false, true]) {
    it(`holds the slot until an unpersisted worker exits (read failure: ${failRead})`, async () => {
      await queueWorker();
      const start = launcher.start.bind(launcher);
      let stops = 0;
      launcher.start = (request) => ({ ...start(request), stop: () => { stops++; } });
      const write = store.writeTask.bind(store);
      const read = store.readTask.bind(store);
      store.writeTask = async () => {
        if (failRead) store.readTask = async () => { throw new Error("read failed"); };
        throw new Error("write failed");
      };
      await assert.rejects(host.tick(), /write failed/);
      store.writeTask = write;
      store.readTask = read;
      launcher.start = start;
      assert.equal(stops, 1);
      await host.tick();
      assert.equal(launcher.runs.length, 1);
      launcher.runs[0]!.resolve({ status: "cancelled" });
      await until(async () => {
        const { running } = await host.status();
        return Array.isArray(running) && running.length === 0;
      });
      assert.equal(launcher.runs.length, 1);
      await host.tick();
      await until(() => launcher.runs.length === 2);
      await host.stop();
      assert.equal(launcher.runs[1]!.stops, 1);
    });
  }

  it("keeps ownership after lost acknowledgement and serializes immediate completion", async () => {
    await queueWorker();
    const write = store.writeTask.bind(store);
    store.writeTask = async (item) => {
      await write(item);
      if (item.status === "running") {
        launcher.runs[0]!.resolve({ status: "completed" });
        throw new Error("ack lost");
      }
    };
    await host.tick();
    await until(async () => (await task("T-0001")).status === "finished");
    assert.equal(launcher.runs[0]!.stops, 0);
    assert.equal((await task("T-0001")).runs[0]!.outcome, "completed");
  });

  for (const failure of ["read", "write", "lost acknowledgement"]) {
    it(`preserves worker completion after a transient ${failure} failure`, async () => {
      await queueWorker();
      await host.tick();
      const read = store.readTask.bind(store);
      const write = store.writeTask.bind(store);
      let injected = false;
      if (failure === "read") {
        store.readTask = async () => {
          store.readTask = read;
          injected = true;
          throw new Error("transient read");
        };
      } else {
        store.writeTask = async item => {
          store.writeTask = write;
          injected = true;
          if (failure === "lost acknowledgement") await write(item);
          throw new Error("transient write");
        };
      }
      launcher.runs[0]!.resolve({ status: "completed", answer: "result" });
      await until(() => injected);
      await until(async () => (await store.recentEvents(20)).some(event => event.type === "task_run_ended"), 1500);
      await host.tick();
      const saved = await task("T-0001");
      assert.equal(saved.status, "finished");
      assert.equal(saved.runs[0]!.answer, "result");
      assert.equal(launcher.runs.length, 1);
      assert.equal((await store.recentEvents(20)).filter(event => event.type === "task_run_ended").length, 1);
    });
  }

  for (const failure of ["read", "write", "lost acknowledgement and readback"]) {
    const verifyRecovery = async (shutdown: boolean) => {
      await queueWorker();
      await host.tick();
      const read = store.readTask.bind(store);
      const write = store.writeTask.bind(store);
      let failures = 0;
      let writes = 0;
      store.readTask = async id => {
        if (failure === "read" || (failure === "lost acknowledgement and readback" && writes)) {
          failures++;
          throw new Error("storage offline");
        }
        return read(id);
      };
      store.writeTask = async item => {
        writes++;
        if (failure === "write") {
          failures++;
          throw new Error("storage offline");
        }
        await write(item);
        if (failure === "lost acknowledgement and readback") throw new Error("ack lost");
      };
      launcher.runs[0]!.resolve({ status: "completed", answer: "saved result",
        artifacts: [{ name: "result.txt", mediaType: "text/plain", summary: "result", content: "evidence", truncated: false }] });
      await until(() => failures >= 2);
      store.readTask = read;
      store.writeTask = write;
      if (shutdown) {
        await host.stop();
      } else {
        await Promise.all([host.tick(), host.tick()]);
        await host.tick();
      }
      const saved = await task("T-0001");
      assert.equal(saved.status, "finished");
      assert.equal(saved.runs[0]!.outcome, "completed");
      assert.equal(saved.runs[0]!.answer, "saved result");
      assert.equal(saved.runs[0]!.artifacts?.length, 1);
      assert.equal((await readdir(launcher.runs[0]!.request.artifactDirectory!)).length, 1);
      assert.equal(launcher.runs.length, 1);
      assert.equal(launcher.runs[0]!.stops, 0);
      assert.equal((await store.recentEvents(20)).filter(event => event.type === "task_run_ended").length, 1);
    };
    it(`recovers completion on a later tick after repeated ${failure} failures`, () => verifyRecovery(false));
    it(`recovers completion during shutdown after repeated ${failure} failures`, () => verifyRecovery(true));
  }

  it("tries only one final completion pass when storage remains offline during shutdown", async () => {
    await queueWorker();
    await host.tick();
    let reads = 0;
    store.readTask = async () => {
      reads++;
      throw new Error("offline");
    };
    launcher.runs[0]!.resolve({ status: "completed", answer: "result" });
    await until(() => reads >= 2);
    const beforeStop = reads;
    await host.stop();
    assert.equal(reads - beforeStop, 2);
    assert.equal(launcher.runs[0]!.stops, 0);
    assert.equal((await store.recentEvents(20)).some(event => event.type === "task_run_ended"), false);
  });

  it("stops a worker even during its running write", async () => {
    await queueWorker();
    const write = store.writeTask.bind(store);
    let stopping: Promise<void> | undefined;
    store.writeTask = async (item) => {
      if (item.status === "running") stopping = host.stop();
      await write(item);
    };
    await host.tick();
    await stopping;
    assert.equal(launcher.runs[0]!.stops, 1);
    assert.equal((await task("T-0001")).status, "interrupted");
  });

  it("serializes explicit worker continuation but keeps ordinary followups independent", async () => {
    const parent: Task = { id: "T-0001", agent: "workspace", title: "evidence", instructions: "collect", status: "accepted", revision: 1, attempt: 1,
      sessionId: "chain", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), notes: [], origin: { kind: "discovery" },
      runs: [{ revision: 1, attempt: 1, runId: "parent-run", startedAt: new Date().toISOString(), outcome: "completed" }] };
    await store.writeTask(parent);
    const next = { agent: parent.agent, title: "t".repeat(120), instructions: "v".repeat(6000), origin: { kind: "followup" as const, parentTaskId: parent.id, continueSession: true } };
    assert.match((await host.workerSession(parent))!, /candidate/);
    const reserved: Task = { ...parent, id: "T-0002", status: "queued", origin: next.origin, continuedFromRunId: "parent-run", runs: [] };
    await store.writeTask(reserved);
    assert.match((await host.workerSession(parent))!, /already continued/);
    await host.cancelTask(reserved.id, "not started");
    assert.match((await host.workerSession(parent))!, /candidate/);
    await store.writeTask({ ...reserved, id: "T-0003" });
    await host.updateTask("T-0003", { instructions: "independent work", note: "different direction" });
    assert.match((await host.workerSession(parent))!, /candidate/);
    await assert.rejects(host.createTask({ ...next, agent: "developer" }), /supported worker/);
    await assert.rejects(host.createTask({ ...next, attachments: ["log"] }), /attachments/);
    const results = await Promise.allSettled([host.createTask(next), host.createTask(next)]);
    const accepted = results.filter(result => result.status === "fulfilled");
    assert.equal(accepted.length, 1);
    assert.equal(accepted[0]!.value.sessionId, parent.sessionId);
    assert.equal(accepted[0]!.value.continuedFromRunId, "parent-run");
    assert.notEqual(accepted[0]!.value.id, parent.id);
    assert.match((await host.workerSession(parent))!, /already continued/);
    const id = accepted[0]!.value.id;
    await until(() => launcher.forTask(id).length === 1);
    launcher.forTask(id)[0]!.resolve({ status: "completed" });
    await until(async () => (await task(id)).status === "finished");
    const guidance = "g".repeat(1497) + "END";
    await host.reviewTask(id, { verdict: "retry", note: "retry", guidance });
    await until(() => launcher.forTask(id).length === 2);
    const retry = launcher.forTask(id)[1]!.request.input;
    assert.ok(retry.length <= 8000 && retry.includes(next.instructions) && retry.endsWith(guidance));
    const fresh = await host.createTask({ ...next, origin: { ...next.origin, continueSession: false } });
    assert.notEqual(fresh.sessionId, parent.sessionId);
  });

  it("reopens a manager checkpoint only for the expected cycle, scope and unchanged background", async () => {
    const file = path.join(root, "session.json");
    const run = async (cycleId: string, resumeCycleId?: string, objective = "goal", scope = "owner") => {
      const model = new ScriptedModel([answer(`answer ${cycleId}`)]);
      const situation = `${objective}\n\n## Manager cycle ${cycleId}\ncurrent ${cycleId}`;
      await createModelCycle({ model, session: { file, scope: async () => scope } })({ cycleId, situation, background: `${objective}\n\n`, ops: host, signal: new AbortController().signal, ...(resumeCycleId ? { resumeCycleId } : {}) });
      return model.requests[0]!.messages;
    };
    const initial = await run("first");
    const next = await run("second", "first");
    assert.deepEqual(next.slice(0, -2), initial);
    assert.match(next.at(-1)!.content, /current second/);
    assert.doesNotMatch(next.at(-1)!.content, /goal/);
    assert.equal((await run("third", "second", "changed")).length, initial.length);
    assert.equal((await run("fourth", "third", "changed", "other")).length, initial.length);
    assert.equal((await run("fifth", "first")).length, initial.length);
    await writeFile(file, "broken");
    assert.equal((await run("sixth", "fifth")).length, initial.length);
  });

  it("appends removals, honors end_session and keeps completed work on checkpoint write failure", async () => {
    const model = new ScriptedModel([answer("first"), callTools(call("reset", "end_session", {})), answer("second"), answer("fresh"), answer("delivered")]);
    const warnings: string[] = [];
    const run = (cycleId: string, resumeCycleId: string, sections: string[], file = path.join(root, "session.json")) =>
      createModelCycle({ model, session: { file, scope: async () => "owner", warn: message => warnings.push(message) } })({
        cycleId, resumeCycleId, sections, background: "goal\n\n", situation: "goal\n\n" + sections.join("\n\n"), ops: host, signal: new AbortController().signal,
      });
    await run("one", "none", ["cycle one", "## Items\nold evidence"]);
    await run("two", "one", ["cycle two"]);
    assert.match(model.requests[1]!.messages.at(-1)!.content, /## Items\n\(cleared/);
    assert.deepEqual(model.requests[2]!.messages.slice(0, -2), model.requests[1]!.messages);
    await run("three", "two", ["cycle three"]);
    assert.equal(model.requests[3]!.messages.length, model.requests[0]!.messages.length);
    assert.equal((await run("four", "three", ["cycle four"], root)).status, "completed");
    assert.equal(warnings.length, 1);
  });

  it("appends changes across restart and manual wake without rewriting earlier inputs", async () => {
    await host.stop();
    const model = new ScriptedModel([answer("prior finding"), answer("continued"), answer("updated")]);
    const cycle = createModelCycle({ model, session: { file: path.join(root, "cycle-session.json"), scope: async () => "scope" } });
    host = makeHost(cycle);
    await host.start();
    await until(() => model.requests.length === 1);
    await host.idle();
    await host.stop();
    host = makeHost(cycle);
    await host.start();
    await until(() => model.requests.length === 2);
    assert.equal(model.requests[1]!.messages.at(-2)?.content, "prior finding");
    assert.doesNotMatch(model.requests[1]!.messages.at(-1)!.content, /## Your notes|## Worker agents/);
    await host.idle();
    await writeFile(store.paths.notes, "new note");
    host.wake("requested by test", false);
    await until(() => model.requests.length === 3);
    assert.match(model.requests[2]!.messages.at(-1)!.content, /new note/);
    for (const index of [1, 2]) assert.deepEqual(model.requests[index]!.messages.slice(0, -2), model.requests[index - 1]!.messages);
  });

  it("keeps owner objectives and lessons in a stable prefix across cycles", async () => {
    await host.stop();
    const objectives = "Maintain reliable project reports.".repeat(700) + "Keep this restriction.";
    const lessons = "Look at the underlying evidence before reporting.";
    await writeFile(store.paths.objectives, `${objectives}\n`);
    await writeFile(store.paths.lessons, `${lessons}\n`);
    cycles = [];
    const firstTime = Date.now();
    let time = firstTime;
    host = makeHost(undefined, true, { now: () => new Date(time) });
    await host.start();
    await until(() => cycles.length === 1);
    await host.idle();
    time += 60_000;
    host.wake("requested by test", false);
    await until(() => cycles.length === 2);

    const prefix = `# Manager context\n\n## Objectives (maintained by the owner)\n${objectives}\n\n## Your lessons\n${lessons}\n\n`;
    assert.notEqual(cycles[0]!.cycleId, cycles[1]!.cycleId);
    for (const [index, cycle] of cycles.entries()) {
      assert.ok(cycle.situation.startsWith(`${prefix}## Manager cycle ${cycle.cycleId}\nTime: ${new Date(firstTime + index * 60_000).toISOString()}`));
    }
  });

  it("records configured duties independently of cycle completion", async () => {
    await host.stop();
    await writeFile(store.paths.duties, JSON.stringify([
      { id: "search", instructions: "Search for targets" },
      { id: "verify", instructions: "Verify the reported evidence" },
      { id: "other", instructions: "Check the second source" },
    ]));
    const tools = createManagerTools(launcher.agents);
    host = makeHost(async ({ ops, situation, signal }) => {
      assert.match(situation, /search: Search for targets/);
      const context = { ops };
      const result = await tools.get("record_duty_check")!.execute({ id: "search", status: "checked", note: "Searched the index; no matches" }, { runId: "fixture", toolCallId: "search", signal, context });
      assert.equal(result.content, "search: checked");
      await ops.recordDutyCheck!("verify", "blocked", "Evidence was unavailable");
      return { status: "completed", summary: "done" };
    });
    await host.start();
    await until(async () => !!(await store.readState()).lastCycle?.duties);
    await host.idle();
    const { lastCycle } = await store.readState();
    assert.equal(lastCycle?.status, "completed");
    assert.deepEqual(lastCycle?.duties, [
      { id: "search", status: "checked", note: "Searched the index; no matches" },
      { id: "verify", status: "blocked", note: "Evidence was unavailable" },
      { id: "other", status: "not-recorded" },
    ]);
    const event = (await store.recentEvents(20)).find((item) => item.type === "cycle_finished" && item.cycle === lastCycle?.id);
    assert.deepEqual(event?.duties, lastCycle?.duties);
    await assert.rejects(host.recordDutyCheck("other", "checked", "Outside any cycle"), /current cycle/);
  });

  it("persists shadow observations without triggering or entering a model cycle", async () => {
    await host.stop();
    settings.value = { ...settings.value, discovery: false };
    let result: HealthResult | "unknown" = "unhealthy";
    cycles = [];
    host = makeHost(undefined, false, {
      monitors: [{ id: "shadow", mode: "shadow", intervalMs: 20, timeoutMs: 100, staleAfterMs: 60_000, async check() { return { result, evidence: { fixture: true } }; } }],
    });
    const status = async () => ((await host.status()).monitors as MonitorStatus[])[0]!;
    await host.start();
    await until(async () => (await status()).status === "unhealthy" && cycles.length === 1);
    const failed = await status();
    assert.equal(failed.mode, "shadow");
    assert.deepEqual(failed.lastEvidence?.data, { fixture: true });
    assert.ok(failed.incident);
    assert.equal(host.capabilities().monitors, undefined);
    await assert.rejects(host.createTask({ title: "shadow", agent: "workspace", instructions: "test", origin: { kind: "discovery", incidentId: failed.incident.id } }), /active monitors/);
    result = "unknown";
    await until(async () => (await status()).status === "unknown");
    assert.equal((await status()).incident?.recoveredAt, undefined);
    result = "healthy";
    await until(async () => Boolean((await status()).incident?.recoveredAt));
    assert.equal(cycles.length, 1);
    assert.doesNotMatch(cycles[0]!.situation, /Health monitors|fixture/);
    host.wake("requested manual check", false);
    await until(() => cycles.length === 2);
    assert.doesNotMatch(cycles[1]!.situation, /Health monitors|fixture/);
    assert.deepEqual(await store.listTasks(), []);
    assert.equal((await store.readState()).monitorHandled, undefined);
  });

  it("keeps scheduled read-only discovery and recurring duties available during a review backlog", async () => {
    await host.stop();
    await store.createReport({ title: "waiting", draft: { summary: "s", decisions: [{ title: "q", proposal: "p" }] }, tasks: [], now: new Date() });
    settings.value = { ...settings.value, pauseAbovePendingReports: 0 };
    let time = Date.now();
    cycles = [];
    host = makeHost(undefined, false, { now: () => new Date(time) });
    await host.start();
    await until(() => cycles.length === 1);
    await host.idle();
    time = Date.parse((await store.readState()).nextWakeAt!);
    await host.tick();
    await until(() => cycles.length === 2);
    await host.idle();
    assert.match(cycles[1]!.situation, /Discovery signals[\s\S]*2 failing cases/);
    assert.equal((await host.status()).paused, true);
    await assert.rejects(host.createTask({ title: "New development work", agent: "developer", instructions: "Make a change", origin: { kind: "discovery" } }), /paused/);

    settings.value = { ...settings.value, discovery: false };
    await writeFile(store.paths.duties, JSON.stringify([{ id: "verify", instructions: "Read the latest evidence" }]));
    time = Date.parse((await store.readState()).nextWakeAt!);
    await host.tick();
    await until(() => cycles.length === 3);
    assert.match(cycles[2]!.situation, /verify: Read the latest evidence/);
    assert.doesNotMatch(cycles[2]!.situation, /Discovery signals/);
  });

  it("samples during a review backlog and retries a pending change after a model failure", async () => {
    await host.stop();
    await store.createReport({ title: "waiting", draft: { summary: "s", decisions: [{ title: "q", proposal: "p" }] }, tasks: [], now: new Date() });
    settings.value = { ...settings.value, discovery: false, pauseAbovePendingReports: 0 };
    let time = Date.now();
    let result: HealthResult = "healthy";
    let checks = 0;
    let unavailable = false;
    cycles = [];
    host = makeHost(async (input) => {
      cycles.push(input);
      return unavailable ? { status: "failed", summary: "model unavailable" } : { status: "completed", summary: "ok" };
    }, false, { now: () => new Date(time), monitors: [{ id: "health", intervalMs: 20, timeoutMs: 100, staleAfterMs: 60_000, async check() { checks += 1; return result; } }] });
    const monitor = async () => ((await host.status()).monitors as MonitorStatus[])[0]!;
    await host.start();
    await until(async () => cycles.length === 1 && (await monitor()).status === "healthy");
    await host.idle();
    assert.equal((await host.status()).paused, true);
    unavailable = true;
    result = "unhealthy";
    await until(async () => (await store.readState()).lastCycle?.status === "failed");
    const incident = (await monitor()).incident;
    assert.ok(incident);
    assert.match(cycles[1]!.situation, /health: unhealthy; pending change/);
    assert.equal((await store.readState()).monitorHandled?.health, undefined);
    const checksAtFailure = checks;
    await until(() => checks >= checksAtFailure + 2);
    assert.equal(cycles.length, 2);

    unavailable = false;
    time = Date.parse((await store.readState()).nextWakeAt!);
    await host.tick();
    await until(async () => (await store.readState()).monitorHandled?.health === `${incident.id}:opened`);
    assert.match(cycles[2]!.situation, new RegExp(incident.id));

    result = "healthy";
    await until(async () => (await store.readState()).monitorHandled?.health === `${incident.id}:recovered`);
    assert.match(cycles[3]!.situation, /health: healthy; pending change/);
    await host.stop();
    assert.equal((await monitor()).incident?.id, incident.id);
  });

  it("reuses the persisted investigation for an incident across concurrent requests and host restart", async () => {
    await host.stop();
    launcher = new FakeLauncher();
    settings.value = { ...settings.value, pauseAbovePendingReports: 0 };
    await store.createReport({ title: "waiting", draft: { summary: "s", decisions: [{ title: "q", proposal: "p" }] }, tasks: [], now: new Date() });
    const options: Partial<ManagerHostOptions> = { monitorInvestigationAgents: ["workspace"], monitors: [{ id: "health", intervalMs: 20, timeoutMs: 100, staleAfterMs: 60_000, async check() { return "unhealthy"; } }] };
    host = makeHost(undefined, false, options);
    await host.start();
    const incident = async () => ((await host.status()).monitors as MonitorStatus[])[0]?.incident;
    await until(async () => Boolean(await incident()));
    const incidentId = (await incident())!.id;
    const input = { title: "Investigate health failure", agent: "workspace", instructions: "Collect evidence without changing the service.", origin: { kind: "discovery" as const, incidentId } };
    await assert.rejects(host.createTask({ ...input, origin: { kind: "discovery" } }), /paused/);
    await assert.rejects(host.createTask({ ...input, agent: "developer" }), /not authorized/);
    await assert.rejects(host.createTask({ ...input, origin: { kind: "discovery", incidentId: "not-an-incident" } }), /open monitor incident/);
    const pair = await Promise.all([host.createTask(input), host.createTask(input)]);
    assert.equal(pair[0].id, pair[1].id);
    await until(() => launcher.runs.length === 1);
    launcher.runs[0]!.resolve({ status: "completed", answer: "evidence" });
    await until(async () => (await task(pair[0].id)).status === "finished");

    await host.stop();
    host = makeHost(undefined, false, options);
    await host.start();
    assert.equal((await incident())?.id, incidentId);
    assert.equal((await host.createTask(input)).id, pair[0].id);
    assert.equal((await store.listTasks()).length, 1);
    assert.equal(launcher.runs.length, 1);
  });

  it("distinguishes discarded reports from acknowledgements and preserves undecided work", async () => {
    const draft = { summary: "s" };
    const report = await host.writeReport({ title: "Stale report", draft });
    await store.updateReport(report.id, undefined, (text) => applyReview(text, { comment: "Discard this report" }, "now"));
    await host.readReport(report.id);
    const acknowledge = createManagerTools(launcher.agents).get("acknowledge_report")!;
    const result = await acknowledge.execute({ id: report.id, note: "Discarded at the owner's request", discard: true }, { runId: "fixture", toolCallId: "discard", signal: new AbortController().signal, context: { ops: host } });
    assert.equal(result.content, `${report.id} is discarded`);
    assert.deepEqual((await host.listReports(["discarded"])).map(({ id }) => id), [report.id]);
    assert.match((await host.readReport(report.id)), /Discard this report/);
    assert.ok((await store.recentEvents(20)).some((event) => event.type === "report_discarded" && event.report === report.id));
    await assert.rejects(host.writeReport({ title: "Replacement", draft, replaces: [report.id] }), /already discarded/);

    const open = await host.writeReport({ title: "Open decision", draft: { ...draft, decisions: [{ title: "Proposal", proposal: "p" }] } });
    await store.updateReport(open.id, undefined, (text) => applyReview(text, { decisions: { D1: { decision: "revise", comment: "Still needed" } } }, "now"));
    await host.readReport(open.id);
    await assert.rejects(host.acknowledgeReport(open.id, "Discard", true), /unresolved decisions/);
    assert.equal((await store.readReport(open.id))?.report.meta.status, "reviewed");
    assert.equal((await host.acknowledgeReport(open.id, "Will revise")).status, "acknowledged");
  });

  it("keeps monitoring reports and investigations independent of the development backlog", async () => {
    await host.stop();
    settings.value = { ...settings.value, pauseAbovePendingReports: 0 };
    let result: HealthResult = "healthy";
    let incidentId: string | undefined;
    let investigation: Task | undefined;
    const development = { title: "A development decision", proposal: "Approve the plan" };
    const monitorDecision = { title: "Check the service", proposal: "Have the owner inspect the outage" };
    host = makeHost(async ({ situation, ops }) => {
      const current = ((await host.status()).monitors as MonitorStatus[])[0];
      if (current?.status === "unhealthy" && current.incident && !investigation) {
        incidentId = current.incident.id;
        assert.match(situation, /fixtureSignal/);
        const request = { title: "Investigate", agent: "workspace", instructions: "Compare the health evidence without changing the service.", origin: { kind: "discovery" as const, incidentId } };
        investigation = await ops.createTask(request);
        assert.equal((await ops.createTask(request)).id, investigation.id);
      }
      return { status: "completed", summary: "checked" };
    }, false, {
      minInfoReportGapMs: 6 * 3600_000,
      monitorInvestigationAgents: ["workspace"],
      monitors: [{ id: "health", intervalMs: 20, timeoutMs: 100, staleAfterMs: 60_000, async check() { return { result, evidence: { fixtureSignal: result } }; } }],
    });
    await host.start();
    const started = await host.writeReport({ title: "Development", draft: { summary: "Review the plan", decisions: [development] } });
    assert.equal((await host.status()).paused, true);
    result = "unhealthy";
    await until(() => Boolean(investigation) && launcher.runs.length === 1);
    assert.ok(investigation && incidentId);
    launcher.runs[0]!.resolve({ status: "completed", answer: "Evidence collected" });
    await until(async () => (await task(investigation!.id)).status === "finished");
    const lastDevelopment = (await store.readState()).lastReportAt;
    const reportTool = createManagerTools(launcher.agents, { capabilities: host.capabilities() }).get("write_report")!;
    assert.ok(reportTool.inputSchema.properties?.incident_id);
    const execution = { runId: "fixture", toolCallId: "outage", signal: new AbortController().signal, context: { ops: host } as ManagerToolContext };
    const published = await reportTool.execute({ title: "Service outage", incident_id: incidentId, summary: "Observed an outage", findings: [{ title: "Evidence", detail: "The service is down.", tasks: [investigation.id] }] }, execution);
    assert.match(published.content, /^wrote R-\d{8}-\d{3} \(for-info\)/, "development cooldown does not block a monitoring finding");
    const info = (await store.listReports()).reports.find((report) => report.title === "Service outage");
    assert.ok(info);
    assert.equal((await store.readState()).lastReportAt, lastDevelopment);
    assert.equal((await store.readReport(info.id))!.report.meta.incidentId, incidentId);
    await assert.rejects(host.writeReport({ title: "Invalid incident", incidentId: "invented", draft: { summary: "None" } }), /known active-source incident/);
    await assert.rejects(host.writeReport({ title: "Wrong replacement", incidentId, replaces: [started.id], draft: { summary: "Wrong lane" } }), /same monitoring incident/);
    await assert.rejects(host.writeReport({ title: "Wrong deliverable", incidentId, draft: { summary: "Wrong lane", decisions: [{ ...monitorDecision, deliverables: ["agent/example"] }] } }), /cannot carry code deliverables/);
    const urgent = await host.writeReport({ title: "Owner action", incidentId, replaces: [info.id], draft: { summary: "Needs attention", decisions: [monitorDecision] } });
    assert.equal(urgent.status, "awaiting-review");
    await store.updateReport(started.id, undefined, (source) => closeReport(source, "Resolved", new Date().toISOString()));
    const status = await host.status();
    assert.deepEqual([status.paused, status.awaitingReview, status.awaitingDevelopmentReview, status.awaitingMonitoringReview], [false, 1, 0, 1]);
    await assert.rejects(host.writeReport({ title: "Development info", draft: { summary: "Still rate-limited" } }), /previous report/);
    result = "healthy";
    await until(async () => ((await host.status()).monitors as MonitorStatus[])[0]?.incident?.recoveredAt !== undefined);
    assert.equal(launcher.runs.length, 1, "recovery does not dispatch another initial investigation");
  });

  it("runs tasks in parallel with separate runs, sessions and results", async () => {
    assert.match(cycles[0]!.situation, /Woken by: host started/);
    assert.match(cycles[0]!.situation, /### evals\n2 failing cases/);
    const a = await host.createTask({ title: "A", agent: "developer", instructions: "do A", origin: { kind: "discovery" } });
    const b = await host.createTask({ title: "B", agent: "workspace", instructions: "do B", origin: { kind: "discovery" } });
    await until(() => launcher.runs.length === 2);
    const [runA] = launcher.forTask(a.id);
    const [runB] = launcher.forTask(b.id);
    assert.notEqual(runA!.request.runId, runB!.request.runId);
    assert.notEqual(runA!.request.task.sessionId, runB!.request.task.sessionId);
    assert.equal(runA!.request.title, "[Manager task T-0001, revision 1, attempt 1] A");
    assert.match(runA!.request.input, /^When you finish,[^\n]+\n\nInstructions:\ndo A\n\n\[Manager task T-0001/);
    assert.match(runB!.request.input, /^When you finish,[^\n]+\n\nInstructions:\ndo B\n\n\[Manager task T-0002/);
    runB!.resolve({ status: "completed", answer: "B done", artifacts: [{ name: "../out.txt", mediaType: "text/plain", summary: "b", content: "bee", truncated: false }] });
    runA!.resolve({ status: "max_tool_calls", answer: "A partial" });
    await until(async () => (await task(a.id)).status === "finished" && (await task(b.id)).status === "finished");
    const doneA = await task(a.id);
    const doneB = await task(b.id);
    assert.equal(doneA.runs[0]!.answer, "A partial");
    assert.equal(doneA.runs[0]!.outcome, "failed");
    assert.equal(doneB.runs[0]!.answer, "B done");
    assert.equal(doneB.runs[0]!.outcome, "completed");
    const file = doneB.runs[0]!.artifacts![0]!.file!;
    assert.ok(!file.includes(".."), file);
    assert.equal(await readFile(path.join(root, file), "utf8"), "bee");
    await host.idle();
    await until(() => cycles.some((cycle) => /Tasks to review[\s\S]*T-0002[\s\S]*B done/.test(cycle.situation)));
  });

  it("supersedes the result of an older revision and runs the new one", async () => {
    const created = await host.createTask({ title: "A", agent: "developer", instructions: "old direction", origin: { kind: "discovery" } });
    await until(() => launcher.runs.length === 1);
    await host.updateTask(created.id, { instructions: "new direction", note: "owner changed direction" });
    await until(() => launcher.runs.length === 2);
    assert.equal(launcher.runs[0]!.stops, 1);
    assert.match(launcher.runs[1]!.request.input, /new direction[\s\S]*revision 2/);
    launcher.runs[1]!.resolve({ status: "completed", answer: "new result" });
    await until(async () => (await task(created.id)).status === "finished");
    const final = await task(created.id);
    assert.deepEqual(final.runs.map((run) => [run.revision, run.outcome]), [[1, "superseded"], [2, "completed"]]);
    const reviewCycle = () => cycles.find((cycle) => cycle.situation.includes("## Tasks to review"));
    await until(() => reviewCycle() !== undefined);
    const situation = reviewCycle()!.situation;
    assert.match(situation, /new result/);
    assert.doesNotMatch(situation, /stopped early/);
  });

  it("stops a cancelled worker and limits retries", async () => {
    const created = await host.createTask({ title: "A", agent: "developer", instructions: "x", origin: { kind: "discovery" } });
    await until(() => launcher.runs.length === 1);
    await host.cancelTask(created.id, "no longer needed");
    await until(async () => (await task(created.id)).status === "cancelled");
    assert.equal(launcher.runs[0]!.stops, 1);
    assert.equal((await task(created.id)).runs[0]!.outcome, "cancelled");
    await assert.rejects(host.reviewTask(created.id, { verdict: "retry", note: "n" }), /only finished or interrupted/);

    const other = await host.createTask({ title: "B", agent: "developer", instructions: "y", origin: { kind: "discovery" } });
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await until(() => launcher.forTask(other.id).length === attempt);
      launcher.forTask(other.id)[attempt - 1]!.resolve({ status: "model_error" });
      await until(async () => (await task(other.id)).status === "finished");
      if (attempt < 3) await host.reviewTask(other.id, { verdict: "retry", note: "again", guidance: "check the log first" });
    }
    assert.match(launcher.forTask(other.id)[1]!.request.input, /Feedback on the previous attempt:\ncheck the log first/);
    await assert.rejects(host.reviewTask(other.id, { verdict: "retry", note: "again" }), /already had 3 attempts/);
  });

  it("allows partial evidence without accepting a task whose worker hit its tool limit", async () => {
    const created = await host.createTask({ title: "Inspect targets", agent: "developer", instructions: "Inspect both targets", origin: { kind: "discovery" } });
    await until(() => launcher.forTask(created.id).length === 1);
    launcher.forTask(created.id)[0]!.resolve({ status: "max_tool_calls", answer: "Inspected the first target only" });
    await until(async () => (await task(created.id)).status === "finished");
    await assert.rejects(host.reviewTask(created.id, { verdict: "accept", note: "Done" }), /no completed current run/);
    const review = { verdict: "accept_partial", note: "The first target was checked; the second was not" } as const;
    await host.reviewTask(created.id, review);
    const saved = await task(created.id);
    assert.equal(saved.status, "partially-accepted");
    assert.equal(saved.runs.at(-1)?.outcome, "failed");
    assert.equal(saved.runs.at(-1)?.status, "max_tool_calls");
    assert.equal(saved.review?.verdict, review.verdict);
  });

  it("keeps owner feedback verbatim while indexing report details without marking them read", async () => {
    const report = await host.writeReport({ title: "Index", draft: { summary: "body-only-evidence", decisions: [{ title: "Change", proposal: "full-proposal" }] }, tasks: [] });
    const comment = "review detail ".repeat(40) + "keep the original constraint";
    await store.updateReport(report.id, undefined, text => applyReview(text, {
      decisions: { D1: { decision: "approve", comment } }, comment: "whole report feedback",
    }, "now"));
    await host.tick();
    await until(() => cycles.some(cycle => cycle.situation.includes("whole report feedback")));
    const situation = cycles.at(-1)!.situation;
    assert.ok(situation.includes(comment));
    assert.doesNotMatch(situation, /body-only-evidence|full-proposal/);
    await assert.rejects(host.acknowledgeReport(report.id, "done"), /read report/);
    assert.match(await host.readReport(report.id), /full-proposal/);
    await host.acknowledgeReport(report.id, "done");
  });

  it("pauses discovery tasks while too many reports await review, but not decision tasks", async () => {
    for (let index = 0; index < 6; index += 1) await host.writeReport({ title: `R${index}`, draft: { summary: "s", decisions: [{ title: "q", proposal: "p" }] }, tasks: [] });
    await assert.rejects(host.createTask({ title: "x", agent: "developer", instructions: "x", origin: { kind: "discovery" } }), /paused/);
    const [first] = await host.listReports();
    await assert.rejects(host.createTask({ title: "x", agent: "developer", instructions: "x", origin: { kind: "decision", reportId: first!.id, decisionId: "D1" } }), /not been reviewed/);
    await store.updateReport(first!.id, undefined, (text) => applyReview(text, { decisions: { D1: { decision: "approve" } } }, "now"));
    const created = await host.createTask({ title: "x", agent: "developer", instructions: "x", origin: { kind: "decision", reportId: first!.id, decisionId: "D1" } });
    assert.equal(created.status, "queued");
    await host.tick();
    await until(() => cycles.some((cycle) => cycle.situation.includes(`### ${first!.id}`) && /Reports the owner reviewed/.test(cycle.situation)));
  });

  it("changes only tunable settings within limits and rate-limits notifications", async () => {
    await assert.rejects(host.setSchedule({ wakeIntervalMin: 5 }, "faster"), /from 15 to 1440/);
    await assert.rejects(host.setSchedule({ concurrency: 11 }, "more"), /from 1 to 10/);
    await assert.rejects(host.setSchedule({}, "nothing"), /at least one/);
    const after = await host.setSchedule({ wakeIntervalMin: 1440, discovery: false }, "nothing to do");
    assert.equal(after.wakeIntervalMin, 1440);
    assert.deepEqual(settings.updates, [{ wakeIntervalMin: 1440, discovery: false }]);
    const events = await store.recentEvents(50);
    assert.ok(events.some((event) => event.type === "settings_changed" && (event.from as Record<string, unknown>).wakeIntervalMin === 120));

    const ids = [];
    for (let index = 0; index < 4; index += 1) ids.push((await host.writeReport({ title: `R${index}`, draft: { summary: "s" }, tasks: [] })).id);
    await host.notifyOwner(ids[0]!, "blocking");
    await assert.rejects(host.notifyOwner(ids[0]!, "again"), /already notified/);
    await host.notifyOwner(ids[1]!, "b");
    await host.notifyOwner(ids[2]!, "c");
    await assert.rejects(host.notifyOwner(ids[3]!, "d"), /limit of 3/);
    assert.deepEqual(sent, ids.slice(0, 3));
  });

  it("marks running tasks interrupted when it stops, and a new host kills workers it cannot reattach", async () => {
    const created = await host.createTask({ title: "A", agent: "developer", instructions: "x", origin: { kind: "discovery" } });
    await until(() => launcher.runs.length === 1);
    await host.stop();
    assert.equal((await task(created.id)).status, "interrupted");

    // A worker left behind by a host that died: still alive, recorded as running.
    const orphan = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    const stale = await task(created.id);
    stale.status = "running";
    stale.runs.push({ runId: "r-orphan", revision: 1, attempt: 2, startedAt: new Date().toISOString(), pid: orphan.pid! });
    await store.writeTask(stale);
    host = makeHost();
    await host.start();
    const recovered = await task(created.id);
    assert.equal(recovered.status, "interrupted");
    assert.equal(recovered.runs[1]!.outcome, "interrupted");
    await until(() => !isProcessAlive(orphan.pid!));
  });

  it("folds information-only reports into the next one unless enough time has passed", async () => {
    await host.stop();
    let time = Date.now();
    host = makeHost(undefined, true, { minInfoReportGapMs: 3_600_000, now: () => new Date(time) });
    await host.start();
    assert.deepEqual(await host.getInfoReportEligibility(), { eligible: true, lastReportAt: null, nextEligibleAt: null });
    const first = await host.writeReport({ title: "first", draft: { summary: "s" }, tasks: [] });
    const nextEligibleAt = new Date(time + 3_600_000).toISOString();
    const read = createManagerTools(launcher.agents).get("get_info_report_eligibility")!;
    const result = await read.execute({}, { runId: "fixture", toolCallId: "report", signal: new AbortController().signal, context: { ops: host } });
    assert.deepEqual(JSON.parse(String(result.content)), { eligible: false, lastReportAt: first.created, nextEligibleAt });
    const second = { title: "second", draft: { summary: "s" }, tasks: [] };
    await assert.rejects(host.writeReport(second), (error: Error) => error.message.includes(nextEligibleAt));
    const urgent = await host.writeReport({ title: "needs you", draft: { summary: "s", decisions: [{ title: "q", proposal: "p" }] }, tasks: [] });
    assert.equal(urgent.status, "awaiting-review");
    time += 3_600_000;
    assert.equal((await host.getInfoReportEligibility()).eligible, true);
    assert.equal((await host.writeReport(second)).status, "for-info");
  });

  it("adds the deliverables' changed files to the item and keeps tasks and branches in the audit record", async () => {
    await host.stop();
    const facts = { name: "agent/ok", base: "19ab804bc2d0", head: "a".repeat(40), files: [{ path: "src/utils/normalize.ts", added: 58, deleted: 0 }] };
    host = makeHost(undefined, true, { describeDeliverable: async (name) => (name === "agent/ok" ? facts : undefined) });
    await host.start();
    const at = new Date().toISOString();
    await store.writeTask({ id: "T-0001", title: "t", agent: "developer", instructions: "i", status: "accepted", revision: 1, attempt: 1, origin: { kind: "discovery" }, createdAt: at, updatedAt: at, sessionId: "s", notes: [], runs: [] });
    const merge = { title: "提取共用函数", detail: "**背景**：三处重复。", proposal: "合入，重复代码易漏改。", deliverables: ["agent/ok"], tasks: ["T-0001"] };
    await assert.rejects(host.writeReport({ title: "x", draft: { summary: "s", decisions: [merge] } }), /agent\/ok has no accepted review/);
    await store.writeTask({ id: "T-0002", title: "review", agent: "developer", instructions: "i", status: "accepted", revision: 1, attempt: 1, origin: { kind: "followup", parentTaskId: "T-0001" }, base: "agent/ok", createdAt: at, updatedAt: at, sessionId: "s2", notes: [], runs: [] });
    await assert.rejects(host.writeReport({ title: "x", draft: { summary: "s", decisions: [merge] } }), /no accepted review/);
    const reviewer = await task("T-0002");
    const reviewedRun = { runId: "r-reviewed", revision: 1, attempt: 1, startedAt: at, finishedAt: at, outcome: "completed" as const, inputCommit: facts.head };
    reviewer.runs.push(reviewedRun);
    await store.writeTask(reviewer);
    const reviewedHead = facts.head;
    facts.head = "b".repeat(40);
    await assert.rejects(host.writeReport({ title: "x", draft: { summary: "s", decisions: [merge] } }), /no accepted review for b{40}/);
    facts.head = reviewedHead;
    const written = await host.writeReport({
      title: "三个上传接口共用解析结果整理函数",
      draft: {
        summary: "s",
        decisions: [merge],
        findings: [{ title: "空汇总", detail: "**结论**：规则如此。", tasks: ["T-0001"] }],
      },
    });
    assert.deepEqual(written.tasks, ["T-0001"]);
    const stored = (await store.readReport(written.id))!;
    const decision = stored.report.decisions[0]!;
    assert.equal(decision.proposal, "合入，重复代码易漏改。");
    assert.match(decision.detail, /^\*\*背景\*\*：三处重复。\n\n\*\*代码\*\*：`agent\/ok`（基于 `19ab804bc2`），1 个文件，\+58 −0[\s\S]*`src\/utils\/normalize\.ts` \| 58 \| 0 \|$/);
    assert.doesNotMatch(stored.report.body, /T-0001|交付|来源/, "task ids and origins stay out of the owner's text");
    const audit = (await store.readAudit(written.id))!;
    assert.deepEqual(audit.items, [
      { ref: "D1", title: "提取共用函数", tasks: ["T-0001"], deliverables: [{ ...facts, review: { taskId: "T-0002", runId: "r-reviewed" } }] },
      { ref: "F1", title: "空汇总", tasks: ["T-0001"] },
    ]);
    assert.match(await host.readReport(written.id), /Your audit record of this report[\s\S]*"T-0001"/);
    await assert.rejects(host.writeReport({ title: "x", draft: { summary: "s", decisions: [{ title: "q", proposal: "p", deliverables: ["agent/ok", "agent/nope"] }] } }), /do not exist: agent\/nope/);
    await assert.rejects(host.writeReport({ title: "x", draft: { summary: "s", decisions: [{ title: "q", proposal: "p", deliverables: ["two words"] }] } }), /without spaces/);
    await assert.rejects(host.writeReport({ title: "x", draft: { summary: "s", findings: [{ title: "q", detail: "d", tasks: ["T-0999"] }] } }), /task T-0999 does not exist/);
  });

  it("lands a reviewed branch into the working copy only where the deployment allows it", async () => {
    assert.equal(host.capabilities().landing, false);
    await assert.rejects(host.landChanges("agent/tests", "n"), /does not allow landing/);
    assert.equal(createManagerTools(launcher.agents, { capabilities: { notifications: true } }).get("land_changes"), undefined);

    await host.stop();
    const landed: [string, string][] = [];
    const head = "a".repeat(40);
    host = makeHost(undefined, true, {
      describeDeliverable: async (name) => ({ name, head, files: [] }),
      landChanges: async (name, reviewedHead) => {
        landed.push([name, reviewedHead]);
        return { files: [{ path: "src/lib/__tests__/a.test.ts", added: 12, deleted: 0 }], patch: "diff --git a/x b/x\n" };
      },
    });
    await host.start();
    assert.equal(host.capabilities().landing, true);
    assert.ok(createManagerTools(launcher.agents, { capabilities: host.capabilities() }).get("land_changes"));
    assert.ok(new ManagerAgent(host.capabilities()).getDefinition().toolNames.includes("land_changes"));
    await assert.rejects(host.landChanges("agent/tests", "新增测试"), /no accepted review/);
    assert.deepEqual(landed, [], "nothing lands without a review");

    const at = new Date().toISOString();
    await store.writeTask({ id: "T-0001", title: "review", agent: "developer", instructions: "i", status: "accepted", revision: 1, attempt: 1, origin: { kind: "discovery" }, base: "agent/tests", createdAt: at, updatedAt: at, sessionId: "s", notes: [], runs: [{ runId: "r-reviewed", revision: 1, attempt: 1, startedAt: at, finishedAt: at, inputCommit: head, outcome: "failed" }] });
    await assert.rejects(host.landChanges("agent/tests", "新增测试"), /no accepted review/);
    const reviewed = await task("T-0001");
    reviewed.runs[0]!.outcome = "completed";
    await store.writeTask(reviewed);
    assert.match(await host.landChanges("agent/tests", "新增测试"), /landed 1 file\(s\) from agent\/tests, not committed: src\/lib\/__tests__\/a\.test\.ts \(\+12 −0\)/);
    assert.deepEqual(landed, [["agent/tests", head]]);
    const event = (await store.recentEvents(10)).find((item) => item.type === "changes_landed")!;
    assert.equal(await readFile(path.join(root, String(event.patch)), "utf8"), "diff --git a/x b/x\n", "the landed patch is kept");
  });

  it("replaces reports on request, carrying their pending decisions with their detail", async () => {
    await host.stop();
    host = makeHost(undefined, true, { minInfoReportGapMs: 3_600_000 });
    await host.start();
    const other = await host.writeReport({ title: "other", draft: { summary: "s", decisions: [{ title: "另一个问题", proposal: "p" }] }, tasks: [] });
    const old = await host.writeReport({ title: "old", draft: { summary: "s", decisions: [{ title: "问题一", proposal: "很长的旧建议" }, { title: "问题二", detail: "**背景**：旧背景。", proposal: "旧建议二" }, { title: "问题三", proposal: "p" }] }, tasks: [] });
    await store.updateReport(old.id, undefined, (text) => applyReview(text, { decisions: { D3: { decision: "approve" } }, comment: "请重写" }, "now"));
    await assert.rejects(host.acknowledgeReport(old.id, "会重写"), /read report .* before acknowledging/);
    await host.readReport(old.id);
    // The owner saves again while the manager works on the version it read.
    await store.updateReport(old.id, undefined, (text) => applyReview(text, { comment: "请重写，并合并到一份" }, "later"));
    await assert.rejects(host.acknowledgeReport(old.id, "会重写"), /saved .* again after you read it/);
    await host.readReport(old.id);
    // Acknowledging a report with decisions still pending hands it back to the owner.
    assert.equal((await host.acknowledgeReport(old.id, "会重写")).status, "awaiting-review");

    await assert.rejects(host.writeReport({ title: "x", draft: { summary: "s", decisions: [{ title: "q", proposal: "p", source: `${old.id} D3` }] }, tasks: [], replaces: [old.id] }), /not a pending decision/);
    const rewritten = await host.writeReport({
      title: "重写",
      draft: { summary: "简版", decisions: [{ title: "问题一（简化）", proposal: "短建议", source: `${old.id} D1` }] },
      tasks: [],
      replaces: [old.id],
    });
    assert.deepEqual([rewritten.status, rewritten.replaced, rewritten.keptOpen], ["awaiting-review", [old.id], []]);
    const stored = (await store.readReport(rewritten.id))!;
    assert.deepEqual(stored.report.decisions.map((item) => [item.title, item.detail, item.proposal]), [
      ["问题一（简化）", "", "短建议"],
      ["问题二", "**背景**：旧背景。", "旧建议二"],
    ]);
    assert.doesNotMatch(stored.text, new RegExp(`来源|仍待你决定|${other.id}`));
    assert.deepEqual((await store.readAudit(rewritten.id))!.items.map((item) => item.source), [`${old.id} D1`, `${old.id} D2`]);
    assert.deepEqual((await store.readAudit(rewritten.id))!.replaces, [old.id]);
    const closed = (await store.readReport(old.id))!;
    assert.equal(closed.report.meta.status, "closed");
    assert.match(closed.text, new RegExp(`已由 ${rewritten.id} 替代`));
    await assert.rejects(host.writeReport({ title: "again", draft: { summary: "s" }, tasks: [], replaces: [old.id] }), /already closed/);

    // Replacing is allowed within the gap for information-only reports.
    const info = await host.writeReport({ title: "info", draft: { summary: "s" }, tasks: [], replaces: [other.id] });
    assert.equal(info.status, "awaiting-review", "the carried decision keeps it in front of the owner");
  });

  it("keeps the owner's revision requests open until a replacing report answers them", async () => {
    const asked = await host.writeReport({ title: "asked", draft: { summary: "s", decisions: [{ title: "解包拒绝链接", proposal: "p" }, { title: "交付记录", proposal: "p" }] }, tasks: [] });
    await store.updateReport(asked.id, undefined, (text) => applyReview(text, { decisions: { D1: { decision: "revise", comment: "尽力解压，跳过坏文件" }, D2: { decision: "revise", comment: "举个例子" } } }, "now"));
    await host.readReport(asked.id);
    await host.acknowledgeReport(asked.id, "会分别处理");
    await host.idle();
    const before = cycles.length;
    host.wake("requested by test", false);
    await until(() => cycles.length > before);
    assert.match(cycles[cycles.length - 1]!.situation, new RegExp(`revision requests still open[^\\n]*\\n- ${asked.id} D1 解包拒绝链接 \\(since [^)]+\\): 尽力解压，跳过坏文件\\n- ${asked.id} D2`));

    const answerD2 = { title: "交付记录的例子", detail: "**背景**：b", source: `${asked.id} D2` };
    await assert.rejects(
      host.writeReport({ title: "partial", draft: { summary: "s", findings: [answerD2] }, tasks: [], replaces: [asked.id] }),
      new RegExp(`asked for changes to ${asked.id} D1 \\(“尽力解压，跳过坏文件”\\); answer each`),
    );
    assert.equal((await store.readReport(asked.id))!.report.meta.status, "acknowledged", "a refused replacement leaves the request open");
    const answered = await host.writeReport({
      title: "answered",
      draft: { summary: "s", decisions: [{ title: "逐成员解包", proposal: "p", source: `${asked.id} D1` }], findings: [answerD2] },
      tasks: [],
      replaces: [asked.id],
    });
    assert.deepEqual(answered.replaced, [asked.id]);
    assert.deepEqual((await store.readAudit(answered.id))!.items.map((item) => [item.ref, item.source]), [["D1", `${asked.id} D1`], ["F1", `${asked.id} D2`]]);
  });

  it("tries again within half an hour after an unfinished cycle, even with a daily interval", async () => {
    await host.stop();
    settings.value = { ...settings.value, wakeIntervalMin: 1440 };
    let fail = true;
    host = makeHost(async (input) => {
      cycles.push(input);
      if (fail) throw new Error("gateway down");
      return { status: "completed", summary: "ok" };
    });
    await host.start();
    const minutesUntilWake = async () => (Date.parse((await store.readState()).nextWakeAt!) - Date.now()) / 60_000;
    await until(async () => (await store.readState()).lastCycle?.status === "failed");
    const afterFailure = await minutesUntilWake();
    assert.ok(afterFailure > 25 && afterFailure <= 30, `retry in ${afterFailure} min`);
    fail = false;
    host.wake("requested by test", false);
    await until(async () => (await store.readState()).lastCycle?.status === "completed");
    assert.ok((await minutesUntilWake()) > 1400, "a completed cycle keeps the daily interval");
  });

  it("deletes old cycle traces and lists only recent closed tasks by default", async () => {
    await host.stop();
    const old = path.join(store.paths.cycles, "C-20260101T000000Z-aaaa.jsonl");
    const fresh = path.join(store.paths.cycles, "C-20261115T000000Z-bbbb.jsonl");
    await writeFile(old, "{}\n");
    await writeFile(fresh, "{}\n");
    await utimes(old, new Date(Date.now() - 40 * 86_400_000), new Date(Date.now() - 40 * 86_400_000));
    host = makeHost();
    await host.start();
    await host.tick();
    await assert.rejects(readFile(old));
    assert.equal(await readFile(fresh, "utf8"), "{}\n");

    for (let index = 1; index <= 22; index += 1) {
      const at = new Date().toISOString();
      await store.writeTask({ id: `T-${String(index).padStart(4, "0")}`, title: `t${index}`, agent: "developer", instructions: "i", status: "accepted", revision: 1, attempt: 1, origin: { kind: "discovery" }, createdAt: at, updatedAt: at, sessionId: "s", notes: [], runs: [] });
    }
    const list = createManagerTools(launcher.agents).get("list_tasks")!;
    const context = { ops: host } as unknown as ManagerToolContext;
    const all = String((await list.execute({}, { context } as never)).content);
    assert.equal(all.split("\n").filter((line) => line.startsWith("T-")).length, 20);
    assert.match(all, /2 older closed tasks omitted/);
    assert.doesNotMatch(all, /T-0001 /);
    const accepted = String((await list.execute({ status: "accepted" }, { context } as never)).content);
    assert.equal(accepted.split("\n").filter((line) => line.startsWith("T-")).length, 20);
    assert.match(accepted, /continue with before: T-0003/);
    const older = (await list.execute({ status: "accepted", before: "T-0003" }, { context } as never)).content;
    assert.match(older, /^T-0002 [\s\S]*\nT-0001 /);
    assert.doesNotMatch(older, /continue/);
  });

  it("pages through reports by ID across an insertion", async () => {
    const create = (index: number) => store.createReport({ title: `report ${index}`, draft: { summary: "s" }, tasks: [], now: new Date("2026-12-01T10:00:00Z") });
    const reports = [];
    for (let index = 1; index <= 21; index += 1) reports.push(await create(index));
    const list = createManagerTools(launcher.agents).get("list_reports")!;
    const execution = { runId: "fixture", toolCallId: "reports", signal: new AbortController().signal, context: { ops: host } };
    const first = (await list.execute({ status: "for-info" }, execution)).content;
    assert.equal(first.split("\n").filter((line) => line.startsWith("R-")).length, 20);
    assert.ok(first.includes(`continue with before: ${reports[1]!.id}`));
    await create(22);
    const older = (await list.execute({ status: "for-info", before: reports[1]!.id }, execution)).content;
    assert.equal(older.split("\n").length, 1);
    assert.ok(older.startsWith(`${reports[0]!.id} `));
    assert.equal((await list.execute({ before: "invalid" }, execution)).isError, true);
  });

  it("pages Manager cycle metadata without disclosing raw trace contents", async () => {
    const cycleId = "C-20261204T000000Z-bbbb";
    const records = Array.from({ length: 51 }, (_, turn) => ({
      type: "tool_call", runId: "fixture", turn, toolCallId: `call-${turn}`, name: "read_file", status: "ok", durationMs: 1,
      truncated: turn === 50, arguments: "fixture private argument", output: "fixture private output",
    }));
    await writeFile(path.join(store.paths.cycles, `${cycleId}.jsonl`), records.map((record) => JSON.stringify(record)).join("\n") + "\n");
    const tool = createManagerTools(launcher.agents).get("read_cycle_trace")!;
    const execution = { runId: "fixture", toolCallId: "trace", signal: new AbortController().signal, context: { ops: host } };
    assert.ok(JSON.parse((await tool.execute({}, execution)).content).cycles.includes(cycleId));
    const first = await tool.execute({ cycleId }, execution);
    assert.doesNotMatch(first.content, /fixture private|arguments|output/);
    const page = JSON.parse(first.content);
    assert.equal(page.records.length, 50);
    const second = JSON.parse((await tool.execute({ cycleId, offset: page.nextOffset }, execution)).content);
    assert.equal(second.records[0].truncated, true);
    assert.equal(second.nextOffset, null);
    await assert.rejects(async () => tool.execute({ cycleId: "../../events" }, execution), /cycleId/);
  });

  it("offers a sandbox command tool, reuses its workspace within a cycle and deletes it afterwards", async () => {
    const manager = new WorkspaceManager({ root: path.join(root, "sandboxes") });
    const workspaces: string[] = [];
    const model = new ScriptedModel([
      callTools(call("write", "write_file", { path: "fixture.txt", content: "cycle-only fixture" })),
      callTools(call("edit", "edit_file", { path: "fixture.txt", oldText: "fixture", newText: "evidence" })),
      callTools(call("read", "run_command", { command: "read fixture", timeoutSeconds: 30 })),
      callTools(call("paged", "read_file", { path: "fixture.txt" })),
      callTools(call("escape", "write_file", { path: "../escaped.txt", content: "unreachable" })),
      answer("checked"),
    ]);
    const sandbox: NonNullable<Parameters<typeof createModelCycle>[0]["sandbox"]> = {
      async createWorkspace() {
        const managed = await manager.create("manager");
        workspaces.push(managed.workspace.root);
        return managed;
      },
      executor: {
        name: "fixture",
        async run(workspace, command, signal) {
          assert.ok(!signal.aborted);
          assert.deepEqual(command.argv.slice(0, 2), ["sh", "-c"]);
          assert.equal(workspace.root, workspaces[0]);
          const file = path.join(workspace.root, "fixture.txt");
          assert.equal(command.timeoutMs, 30_000);
          return { exitCode: 0, stdout: await readFile(file, "utf8"), stderr: "", durationMs: 1, timedOut: false, outputTruncated: false };
        },
      },
    };
    const input = { cycleId: "fixture", ops: host, situation: "Use the sandbox", signal: new AbortController().signal };
    const result = await createModelCycle({ model, sandbox })(input);
    assert.equal(result.status, "completed");
    for (const tool of ["run_command", "read_file", "write_file", "edit_file"]) assert.ok(model.requests[0]!.tools.some(({ name }) => name === tool));
    assert.ok(model.requests[3]!.messages.some(({ content }) => content.includes("cycle-only evidence")));
    assert.ok(model.requests[4]!.messages.some(({ content }) => content.includes("1| cycle-only evidence")));
    assert.ok(model.requests[5]!.messages.some(({ content }) => /outside|escapes/.test(content)));
    assert.equal(workspaces.length, 1);
    await assert.rejects(readFile(path.join(workspaces[0]!, "fixture.txt")), { code: "ENOENT" });
    await createModelCycle({ model: new ScriptedModel([answer("no shell needed")]), sandbox })(input);
    assert.equal(workspaces.length, 1);
  });

  it("shows only the current task attempt unless history is requested", async () => {
    const at = new Date().toISOString();
    const task: Parameters<typeof store.writeTask>[0] = {
      id: "T-0042", title: "test result scopes", agent: "developer", instructions: "check evidence", status: "finished",
      revision: 2, attempt: 2, sessionId: "s", origin: { kind: "discovery" }, createdAt: at, updatedAt: at,
      notes: [{ at, revision: 2, note: "changed direction" }],
      runs: [
        { runId: "superseded", revision: 1, attempt: 1, startedAt: at, finishedAt: at, answer: "old revision" },
        { runId: "previous", revision: 2, attempt: 1, startedAt: at, finishedAt: at, answer: "earlier attempt" },
        { runId: "current", revision: 2, attempt: 2, startedAt: at, finishedAt: at, answer: "verified answer\n" + "evidence ".repeat(80) },
      ],
    };
    await store.writeTask(task);
    const getTask = createManagerTools(launcher.agents).get("get_task")!;
    const context = { ops: host } as unknown as ManagerToolContext;
    const current = String((await getTask.execute({ id: task.id }, { context } as never)).content);
    assert.ok(current.includes(task.runs[2]!.answer!));
    assert.match(current, /includeHistory: true/);
    assert.doesNotMatch(current, /old revision|earlier attempt|changed direction/);
    const history = String((await getTask.execute({ id: task.id, includeHistory: true }, { context } as never)).content);
    assert.match(history, /old revision[\s\S]*earlier attempt[\s\S]*verified answer/);
    assert.match(history, /changed direction/);
    await store.writeTask({ ...task, attempt: 3 });
    const pending = String((await getTask.execute({ id: task.id }, { context } as never)).content);
    assert.match(pending, /Current attempt:\n\(none yet\)/);
    assert.doesNotMatch(pending, /verified answer/);
  });

  it("continues long task answers and reports without mixing changed evidence", async () => {
    const at = new Date().toISOString();
    const answer = "evidence 😀\n".repeat(7_000);
    await store.writeTask({
      id: "T-0042", title: "verify the full answer", agent: "developer", instructions: "read evidence", status: "finished",
      revision: 1, attempt: 2, sessionId: "s", origin: { kind: "discovery" }, createdAt: at, updatedAt: at, notes: [],
      runs: [{ runId: "previous", revision: 1, attempt: 1, startedAt: at, finishedAt: at, answer }],
    });
    const report = await store.createReport({ title: "long report", draft: { summary: answer }, tasks: [], now: new Date() });
    const tools = createManagerTools(launcher.agents);
    const execution = { runId: "fixture", toolCallId: "evidence", signal: new AbortController().signal, context: { ops: host } };
    for (const [name, id, runId, expected] of [
      ["get_task", "T-0042", "previous", answer],
      ["read_report", report.id, undefined, await host.readReport(report.id)],
    ] as const) {
      const tool = tools.get(name)!;
      let offset: number | null = 0;
      let revision: string | undefined;
      let evidence = "";
      do {
        const result = await tool.execute({ id, offset, ...(runId ? { runId } : {}), ...(revision ? { expectedRevision: revision } : {}) }, execution);
        assert.ok(result.content.length <= tool.maxResultChars!);
        const end = result.content.indexOf("\n");
        const page = JSON.parse(result.content.slice(0, end));
        evidence += result.content.slice(end + 1);
        offset = page.nextOffset;
        revision = page.revision;
      } while (offset !== null);
      if (runId) assert.ok(evidence.endsWith(answer));
      else assert.equal(evidence, expected);
      await assert.rejects(async () => tool.execute({ id, offset: 1, expectedRevision: "0".repeat(64), ...(runId ? { runId } : {}) }, execution), /evidence changed/);
    }
  });

  it("accepts attachments only for workers that take them", async () => {
    await assert.rejects(host.createTask({ title: "x", agent: "developer", instructions: "x", origin: { kind: "discovery" }, attachments: ["log_1"] }), /does not accept attachments/);
    await assert.rejects(host.createTask({ title: "x", agent: "workspace", instructions: "x", origin: { kind: "discovery" }, attachments: ["../etc"] }), /invalid attachment/);
    const created = await host.createTask({ title: "x", agent: "workspace", instructions: "x", origin: { kind: "discovery" }, attachments: ["log_1", "log_1", "log_2"] });
    assert.deepEqual(created.attachments, ["log_1", "log_2"]);
    await until(() => launcher.runs.length === 1);
    assert.deepEqual(launcher.runs[0]!.request.task.attachments, ["log_1", "log_2"]);
    const updated = await host.updateTask(created.id, { attachments: [], note: "no logs needed" });
    assert.equal(updated.attachments, undefined);
    assert.notEqual(updated.sessionId, created.sessionId, "a changed task starts a fresh worker session");
    const renamed = await host.updateTask(created.id, { title: "y", note: "clearer title" });
    assert.equal(renamed.sessionId, updated.sessionId, "a title change keeps the session");

    const schema = createManagerTools(launcher.agents).get("create_task")!.inputSchema;
    assert.match(String(schema.properties!.attachments!.description), /Only for workspace \(log ids\)/);
    assert.equal(createManagerTools([{ name: "developer", description: "d" }]).get("create_task")!.inputSchema.properties!.attachments, undefined);
  });

  it("admits one read-only attachment investigation through the review backlog", async () => {
    const ordinary = { title: "Check an upload", agent: "workspace", instructions: "Inspect the original file", origin: { kind: "discovery" as const }, attachments: ["log_1"] };
    const investigation = { ...ordinary, origin: { ...ordinary.origin, attachmentInvestigation: true } };
    await assert.rejects(host.createTask(investigation), /authorized worker/);
    assert.equal(createManagerTools(launcher.agents).get("create_task")!.inputSchema.properties!.attachment_investigation, undefined);

    await host.stop();
    launcher.agents[0]!.attachments = "log ids";
    settings.value = { ...settings.value, concurrency: 1 };
    const addPending = () => store.createReport({ title: "waiting", draft: { summary: "s", decisions: [{ title: "q", proposal: "p" }] }, tasks: [], now: new Date() });
    for (let index = 0; index < 5; index += 1) await addPending();
    host = makeHost(undefined, false, { attachmentInvestigationAgent: "workspace" });
    await host.start();
    const active = await host.createTask({ ...ordinary, agent: "developer" });
    await until(() => launcher.forTask(active.id).length === 1);
    await addPending();

    await assert.rejects(host.createTask(ordinary), /paused/);
    await assert.rejects(host.createTask({ ...ordinary, agent: "developer" }), /paused/);
    await assert.rejects(host.createTask({ ...ordinary, origin: { kind: "exploration" } }), /paused/);
    await assert.rejects(host.createTask({ ...investigation, agent: "developer" }), /authorized worker/);
    await assert.rejects(host.createTask({ ...investigation, attachments: [] }), /at least one attachment/);
    await assert.rejects(host.createTask({ ...investigation, origin: { ...investigation.origin, kind: "exploration" } }), /standalone discoveries/);
    await assert.rejects(host.createTask({ ...investigation, origin: { ...investigation.origin, incidentId: "incident-test" } }), /standalone discoveries/);

    const create = createManagerTools(launcher.agents, { capabilities: host.capabilities() }).get("create_task")!;
    assert.equal(create.inputSchema.properties!.attachment_investigation?.type, "boolean");
    const enqueue = () => create.execute({ ...ordinary, origin: "discovery", attachment_investigation: true }, { context: { ops: host } } as never);
    const outcomes = await Promise.all([enqueue(), enqueue()]);
    assert.equal(outcomes.filter((result) => !result.isError).length, 1);
    assert.match(String(outcomes.find((result) => result.isError)?.content), /already queued or running/);
    const [first] = await store.listTasks(["queued"]);
    assert.equal(first?.origin.attachmentInvestigation, true);
    assert.deepEqual(first?.attachments, ordinary.attachments);
    assert.equal(launcher.runs.length, 1);
    launcher.forTask(active.id)[0]!.resolve({ status: "completed", answer: "done" });
    await until(() => launcher.forTask(first!.id).length === 1);
    assert.match(String((await enqueue()).content), /already queued or running/);
    await assert.rejects(host.updateTask(first!.id, { attachments: [], note: "remove input" }), /at least one attachment/);
    launcher.forTask(first!.id)[0]!.resolve({ status: "completed", answer: "original evidence" });
    await until(async () => (await task(first!.id)).status === "finished");
    await host.createTask({ ...investigation, attachments: ["log_2"] });
    await assert.rejects(host.reviewTask(first!.id, { verdict: "retry", note: "check again" }), /already queued or running/);
    await assert.rejects(host.updateTask(first!.id, { instructions: "check again", note: "more evidence" }), /already queued or running/);
    assert.equal((await task(first!.id)).runs[0]?.answer, "original evidence");
    assert.equal((await host.listReports(["awaiting-review"])).length, 6);
  });

  it("limits exploration to its share of the workers and starts tasks from a given base", async () => {
    const explore = (title: string) => host.createTask({ title, agent: "workspace", instructions: "try it", origin: { kind: "exploration" } });
    const first = await explore("E1");
    await explore("E2");
    const third = await explore("E3");
    await host.createTask({ title: "D", agent: "workspace", instructions: "x", origin: { kind: "discovery" } });
    // concurrency 10 with share 0.2 leaves two slots for exploration; other work is not held back.
    await until(() => launcher.runs.length === 3);
    await host.idle();
    assert.equal(launcher.forTask(third.id).length, 0);
    launcher.forTask(first.id)[0]!.resolve({ status: "completed", answer: "tried" });
    await until(() => launcher.forTask(third.id).length === 1);

    await assert.rejects(host.createTask({ title: "x", agent: "workspace", instructions: "x", origin: { kind: "discovery" }, base: "agent/a" }), /does not accept a starting point/);
    await assert.rejects(host.createTask({ title: "x", agent: "developer", instructions: "x", origin: { kind: "discovery" }, base: "agent/../main" }), /invalid starting point/);
    const based = await host.createTask({ title: "review", agent: "developer", instructions: "review the change", origin: { kind: "discovery" }, base: "agent/20261114-92de2b22" });
    await until(() => launcher.forTask(based.id).length === 1);
    assert.equal(launcher.forTask(based.id)[0]!.request.task.base, "agent/20261114-92de2b22");
    assert.match(launcher.forTask(based.id)[0]!.request.input, /Starting point: agent\/20261114-92de2b22/);
    const moved = await host.updateTask(based.id, { base: "agent/other", note: "review the newer branch" });
    assert.equal(moved.base, "agent/other");
    assert.notEqual(moved.sessionId, based.sessionId);
    assert.match(String(createManagerTools(launcher.agents).get("create_task")!.inputSchema.properties!.base!.description), /Only for developer \(an agent\/\* branch\)/);

    await host.stop();
    settings.value = { ...settings.value, explorationShare: 0 };
    host = makeHost();
    await host.start();
    await assert.rejects(explore("E4"), /exploration is turned off/);
  });

  it("distinguishes missing task costs from zero and preserves retry outcomes", async () => {
    const { describeTask } = await import("../src/manager/agent.ts");
    const created = await host.createTask({ title: "Retry", agent: "workspace", instructions: "check", origin: { kind: "discovery" } });
    const sample = { ...created, runs: [] as typeof created.runs };
    assert.doesNotMatch(describeTask(sample), /reported cost/i);
    const run = { revision: 1, startedAt: created.createdAt, finishedAt: created.createdAt };
    sample.runs.push({ ...run, runId: "first", attempt: 1, outcome: "failed" }, { ...run, runId: "second", attempt: 2, outcome: "interrupted" });
    assert.match(describeTask(sample), /unknown \(0\/2 runs with cost\)/);
    sample.runs.push({ ...run, runId: "third", attempt: 3, outcome: "completed", usage: { inputTokens: 3, outputTokens: 4, cost: 0 } });
    const history = describeTask(sample);
    assert.match(history, /reported cost 0 \(1\/3 runs with cost\)/);
    assert.match(history, /outcome failed[\s\S]*Reported cost: unknown[\s\S]*outcome interrupted[\s\S]*Reported cost: 0; tokens in\/out: 3\/4/);
  });

  it("keeps ideas and lessons, reads saved outputs, and asks for a weekly retrospective", async () => {
    const created = await host.createTask({ title: "A", agent: "workspace", instructions: "x", origin: { kind: "discovery" } });
    await until(() => launcher.runs.length === 1);
    const content = `${"a".repeat(30_000)}${"b".repeat(10_000)}`;
    const original = `${"x".repeat(29_999)}😀${"y".repeat(2_100_000)}\nlast evidence\n`;
    const originalFile = "12345678-9abc-4def-8abc-123456789abc.txt";
    const artifactDirectory = launcher.runs[0]!.request.artifactDirectory;
    assert.ok(artifactDirectory);
    await mkdir(artifactDirectory, { recursive: true, mode: 0o700 });
    await writeFile(path.join(artifactDirectory, originalFile), original, { flag: "wx", mode: 0o600 });
    launcher.runs[0]!.resolve({
      status: "completed",
      answer: content,
      usage: { inputTokens: 1, outputTokens: 1, cost: 1.25 },
      artifacts: [
        { name: "big.txt", mediaType: "text/plain", summary: "big", content, truncated: false },
        { name: "retained.txt", mediaType: "text/plain", summary: "retained without inline preview", content: "", truncated: true, storedFile: originalFile },
        { name: "bad-reference.txt", mediaType: "text/plain", summary: "untrusted", content: "fallback", truncated: true, storedFile: "../../obj.md" },
      ],
    });
    await until(async () => (await task(created.id)).status === "finished");
    assert.equal((await task(created.id)).runs[0]!.answer, content);
    const file = (await task(created.id)).runs[0]!.artifacts![0]!.file!;
    const page = await host.readArtifact(created.id, file, 0);
    assert.match(page, /^a{30000}\n\n\[characters 0-30000 of 40000; continue with offset 30000\]$/);
    assert.match(await host.readArtifact(created.id, file, 30_000), /^b{10000}\n\n\[characters 30000-40000 of 40000\]$/);
    const artifacts = (await task(created.id)).runs[0]!.artifacts!;
    const retained = artifacts[1]!;
    assert.equal(retained.truncated, false);
    assert.equal(path.basename(retained.file!), originalFile);
    assert.ok((await host.readArtifact(created.id, retained.file!, 0)).startsWith(`${original.slice(0, 30_001)}\n\n[characters 0-30001`));
    assert.match(await host.readArtifact(created.id, retained.file!, original.length - 14), /^last evidence\n/);
    assert.match(await host.readArtifact(created.id, artifacts[2]!.file!, 0), /^fallback\n/);
    assert.match(artifacts[2]!.summary, /stored original is unavailable/);
    await assert.rejects(host.readArtifact(created.id, `tasks/${created.id}.json`, 0), /no saved output/);
    await assert.rejects(host.readArtifact(created.id, "../../etc/passwd", 0), /no saved output/);

    await host.updateIdeas("- 用评测结果自动生成回归用例");
    await host.updateLessons("- 任务要写清验收方式", false);
    await assert.rejects(host.updateLessons("x".repeat(9_000), false), /lessons exceed/);
    await host.idle();
    const before = cycles.length;
    host.wake("requested by test", false);
    await until(() => cycles.length > before);
    const situation = cycles[cycles.length - 1]!.situation;
    assert.match(situation, /## Your ideas list\n- 用评测结果/);
    assert.match(situation, /## Your lessons\n- 任务要写清/);
    assert.match(situation, /Worker runs: 1 \(completed 1\)/);
    assert.match(situation, /Cost: workers 1\.25 \(1\/1 runs\), your cycles unknown/);
    assert.match(situation, /A weekly retrospective is due/);
    assert.match(situation, new RegExp(`Artifact big\\.txt \\(${file.replace(/[.]/g, "\\.")}\\)`));

    await host.updateLessons("- 任务要写清验收方式\n- 少开重复任务", true);
    await host.idle();
    const after = cycles.length;
    host.wake("requested by test", false);
    await until(() => cycles.length > after);
    assert.match(cycles[cycles.length - 1]!.situation, /Last retrospective: \d{4}-/);
  });

  it("posts a risk notice before a risky action and withdraws it only after it went well", async () => {
    const first = await host.beginRiskyAction("replace the worker runtime", "set run: true again in the config");
    assert.deepEqual(posted, [{ id: first.id }]);
    assert.equal((await host.openRiskNotices()).length, 1);
    assert.match(await host.endRiskyAction(first.id, "ok", "still running"), /withdrew/);
    assert.deepEqual(withdrawn, [first.id]);
    assert.equal((await host.openRiskNotices()).length, 0);
    await assert.rejects(host.endRiskyAction(first.id, "ok", "again"), /not open/);

    const second = await host.beginRiskyAction("b", "r");
    await host.endRiskyAction(second.id, "problem", "workers fail to start");
    assert.deepEqual(posted[1], { id: second.id });
    assert.deepEqual(posted[2], { id: second.id, note: "workers fail to start" });
    assert.deepEqual(withdrawn, [first.id]);
    for (let index = 0; index < 3; index += 1) await host.beginRiskyAction(`x${index}`, "r");
    await assert.rejects(host.beginRiskyAction("one too many", "r"), /still open/);

    // A notice left by a host that died is shown to the next one.
    await host.stop();
    const state = await store.readState();
    state.riskNotices = state.riskNotices!.map((notice) => ({ ...notice, hostPid: 1 }));
    await store.writeState(state);
    cycles = [];
    host = makeHost();
    await host.start();
    await until(() => cycles.length === 1);
    assert.match(cycles[0]!.situation, /Open risk notices[\s\S]*before the host restarted/);
  });

  it("refuses risky actions and omits notification text without a channel", async () => {
    await host.stop();
    cycles = [];
    host = makeHost(undefined, false);
    await host.start();
    await until(() => cycles.length === 1);
    assert.deepEqual(host.capabilities(), { notifications: false, landing: false });
    assert.match(cycles[0]!.situation, /No notification channel/);
    await assert.rejects(host.beginRiskyAction("a", "r"), /not allowed/);
  });

  it("answers status and wake requests on its socket", async () => {
    const server = await serveHostApi(path.join(root, "run", "test.sock"), host);
    try {
      const status = await callHostApi(path.join(root, "run", "test.sock"), "GET", "/status");
      assert.equal(status.status, 200);
      assert.equal((status.body as { paused: boolean }).paused, false);
      const before = cycles.length;
      assert.equal((await callHostApi(path.join(root, "run", "test.sock"), "POST", "/wake", { reason: "page saved R-1" })).status, 202);
      await until(() => cycles.length === before + 1);
      assert.match(cycles[before]!.situation, /requested: page saved R-1/);
    } finally {
      server.close();
    }
  });

  it("lets the Reporter revise wording without changing Manager report metadata", async () => {
    const source = {
      title: "Parser review",
      replaces: ["R-20261114-001"],
      draft: {
        summary: "Harden decoding.",
        decisions: [{ title: "Decoder", detail: "Upload U-1 failed.", proposal: "Accept the fix.", source: "R-20261114-001 D1", tasks: ["T-0001"], deliverables: ["agent/decoder"] }],
      },
    };
    const rewritten = {
      title: "Fix an upload that fails to open",
      summary: "Please approve the upload fix.",
      replaces: [],
      decisions: [{ id: "D1", title: "Handle this upload format", detail: "Upload U-1 could not be opened.", proposal: "Approve the fix.", tasks: [], source: "R-else", deliverables: [] }],
      findings: [],
    };
    const model = new ScriptedModel([
      answer(JSON.stringify(rewritten)),
      answer(JSON.stringify({ ...rewritten, decisions: [] })),
      answer(JSON.stringify({ ...rewritten, decisions: [{ ...rewritten.decisions[0], id: "D2" }] })),
      answer(JSON.stringify({ ...rewritten, summary: "Summary\n  ## 其他意见\nWrong section" })),
    ]);
    const signal = new AbortController().signal;
    const candidate = await rewriteReport(model, source, signal);
    assert.equal(candidate.title, rewritten.title);
    assert.deepEqual(candidate.replaces, source.replaces);
    assert.deepEqual(candidate.draft.decisions?.[0], {
      ...source.draft.decisions[0], title: rewritten.decisions[0]!.title, detail: rewritten.decisions[0]!.detail, proposal: rewritten.decisions[0]!.proposal,
    });
    const feedback = "State that only this format is affected.";
    await assert.rejects(rewriteReport(model, source, signal, { previous: candidate, feedback }), /1 decisions/);
    assert.deepEqual(model.requests[1]!.tools, []);
    const input = JSON.parse(model.requests[1]!.messages[1]!.content);
    assert.equal(input.feedback, feedback);
    assert.equal(input.source.draft.decisions[0].id, "D1");
    assert.equal(input.previous.draft.decisions[0].id, "D1");
    assert.equal(input.source.replaces, undefined);
    assert.equal(input.source.draft.decisions[0].deliverables, undefined);
    await assert.rejects(rewriteReport(model, source, signal), /item IDs and order/);
    await assert.rejects(rewriteReport(model, source, signal), /must not contain report headings/);
  });

  it("publishes only the current Reporter draft explicitly reviewed by the Manager", async () => {
    await host.stop();
    const source = { title: "Parser review", summary: "Harden decoding.", decisions: [{ title: "Decoder", detail: "Upload U-1 failed.", recommendation: "Approve." }] };
    const candidate = { title: "Fix an upload that fails to open", summary: "All formats are affected.", decisions: [{ id: "D1", title: "Handle this upload format", detail: "Upload U-1 could not be opened.", proposal: "Approve the fix." }], findings: [] };
    const revised = { ...candidate, summary: "Only this upload format is affected." };
    const reporter = new ScriptedModel([answer(JSON.stringify(candidate)), answer("invalid JSON"), { ...answer(JSON.stringify(revised)), usage: { inputTokens: 124, outputTokens: 42 } }]);
    let firstId: string;
    let finalId: string;
    let turn = 0;
    const model: Parameters<typeof createModelCycle>[0]["model"] = {
      async generate({ messages, tools }) {
        const output = messages.filter((message) => message.role === "tool").at(-1)?.content ?? "";
        switch (++turn) {
          case 1:
            assert.equal(tools.some((tool) => tool.name === "write_report"), false);
            assert.match(messages[0]!.content, /affected files or functions/);
            assert.doesNotMatch(messages[0]!.content, /Prefer paired examples/);
            return callTools(call("direct", "write_report", source));
          case 2:
            assert.match(output, /tool "write_report" is not available/);
            return callTools(call("draft", "draft_report", source));
          case 3:
            assert.deepEqual(await host.listReports(), []);
            firstId = JSON.parse(output).draft_id;
            assert.match(output, /All formats are affected/);
            return callTools(call("revise", "revise_report", { draft_id: firstId, feedback: "Only this format is affected." }));
          case 4:
            assert.match(output, /did not return a JSON report/);
            return callTools(call("unapproved", "publish_report", { draft_id: firstId }));
          case 5:
            assert.match(output, /Revise the failed Reporter draft/);
            return callTools(call("retry", "revise_report", { draft_id: firstId, feedback: "Only this format is affected." }));
          case 6:
            assert.deepEqual(await host.listReports(), []);
            finalId = JSON.parse(output).draft_id;
            assert.match(output, /Only this upload format is affected/);
            return callTools(call("stale", "publish_report", { draft_id: firstId }));
          case 7:
            assert.match(output, /current Reporter draft ID/);
            return callTools(call("publish", "publish_report", { draft_id: finalId }));
          default:
            assert.match(output, /wrote R-/);
            return answer("Reviewed and published.");
        }
      },
    };
    const traceDirectory = path.join(root, "reporter-trace");
    const editorial = { name: "editorial", sections: [], reportInstructions: ["Prefer paired examples."] };
    const result = await createModelCycle({ model, reporterModel: reporter, environment: editorial, traceDirectory })({ cycleId: "reporter", situation: "Review an upload fix.", ops: host, signal: new AbortController().signal });
    assert.equal(result.summary, "Reviewed and published.", result.error);
    assert.equal(result.usage?.inputTokens, 124 + 3 * answer("").usage!.inputTokens + 7 * callTools().usage!.inputTokens);
    const calls = (await readFile(path.join(traceDirectory, "reporter.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line)).filter((entry) => entry.type === "model_call" && entry.purpose === "reporter");
    assert.deepEqual(calls.map((entry) => entry.turn), [2, 3, 5]);
    assert.equal(reporter.requests.length, calls.length);
    reporter.requests.forEach(({ messages }, index) => {
      assert.match(messages[0]!.content, /Prefer paired examples/);
      assert.equal(calls[index].charsSent, messages.reduce((sum, message) => sum + message.content.length, 0));
    });
    assert.match(new ManagerAgent(undefined, editorial).getDefinition().instructions.join("\n"), /Prefer paired examples/);
    assert.doesNotMatch(new ManagerAgent(undefined, editorial, true).getDefinition().instructions.join("\n"), /Prefer paired examples/);
    assert.doesNotMatch(new ManagerAgent().getDefinition().instructions.join("\n"), /Prefer paired examples/);
    assert.equal(calls[2].usage.inputTokens, 124);
    assert.ok(calls.every((entry) => entry.content === undefined));
    const [report] = await host.listReports();
    assert.equal(report?.title, candidate.title);
    assert.match(await host.readReport(report!.id), /Only this upload format is affected/);
    assert.doesNotMatch(await host.readReport(report!.id), /All formats are affected/);
  });

  it("drives the host through the model and the manager tools", async () => {
    await host.stop();
    const model = new ScriptedModel([
      callTools(
        call("c1", "create_task", { title: "Fix test", agent: "developer", instructions: "Make the parser test pass.", origin: "discovery" }),
        call("c2", "set_schedule", { wake_interval_min: 30, reason: "work is active" }),
        call("c3", "set_schedule", { run: false, reason: "stop" }),
      ),
      callTools(
        call("c4", "write_report", {
          title: "修复解析测试",
          summary: "解析测试的修复方案需要你确认。",
          decisions: [
            {
              title: "顺便重构解析器",
              background: "解析测试失败。",
              evidence: "CI 运行 R-1 中该测试失败。",
              change: "修改 parse()。",
              impact: "所有上传。",
              risk: "输出可能变化；已有测试覆盖。",
              recommendation: "暂不重构，先修测试。",
              tasks: ["T-0001"],
            },
            { title: "Markdown review", detail: "#### Changes\n\n| File | Result |\n|---|---|\n| `src/parser.ts` | fixed |\n\n```ts\nconst changed = true;\n```", recommendation: "Keep the focused fix." },
          ],
          findings: [{ title: "Markdown finding", detail: "**Evidence**\n\n- Captured output\n- No extra change required" }],
        }),
        call("c5", "write_report", { title: "x", summary: "y".repeat(401) }),
      ),
      answer("Created T-0001 and reported."),
    ]);
    host = makeHost(createModelCycle({ model, traceDirectory: path.join(root, "cycles") }));
    await host.start();
    await until(async () => (await store.readState()).lastCycle?.summary === "Created T-0001 and reported.");
    const state = await store.readState();
    assert.equal(state.lastCycle!.status, "completed");
    assert.equal(settings.value.wakeIntervalMin, 30);
    assert.equal(settings.value.run, true);
    const toolResults = model.requests[1]!.messages.filter((message) => message.role === "tool").map((message) => message.content);
    assert.match(toolResults[2]!, /run: is not allowed|not allowed/);
    const [report] = await host.listReports();
    assert.equal(report!.status, "awaiting-review");
    assert.deepEqual(report!.tasks, ["T-0001"]);
    const decision = (await store.readReport(report!.id))!.report.decisions[0]!;
    assert.equal(decision.title, "顺便重构解析器");
    assert.equal(decision.proposal, "暂不重构，先修测试。");
    assert.equal(decision.detail, "**背景**：解析测试失败。\n\n**依据**：CI 运行 R-1 中该测试失败。\n\n**改动**：修改 parse()。\n\n**影响范围**：所有上传。\n\n**风险与验证**：输出可能变化；已有测试覆盖。");
    const markdown = (await store.readReport(report!.id))!.report;
    assert.match(markdown.decisions[1]!.detail, /\| File \| Result \|[\s\S]*```ts\nconst changed = true;/);
    assert.match(markdown.body, /### Markdown finding[\s\S]*\*\*Evidence\*\*/);
    const secondTurn = model.requests[2]!.messages.filter((message) => message.role === "tool").map((message) => message.content);
    assert.match(secondTurn[secondTurn.length - 1]!, /at most 400 characters/, "an overlong summary is refused");
    assert.equal((await task("T-0001")).status, "running");
    const trace = await readFile(path.join(root, "cycles", `${state.lastCycle!.id}.jsonl`), "utf8");
    assert.match(trace, /"type":"tool_call"/);
  });
});

describe("manager identity and tools per environment", () => {
  const agents = [{ name: "developer", description: "d" }];
  const environment: ManagerEnvironment = {
    name: "test",
    sections: [{ title: "Environment: test", lines: ["Write reports in Simplified Chinese."] }],
    tools: [
      {
        name: "restart_service",
        description: "Restarts the service the manager runs in.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        effect: "external",
        execute: () => ({ content: "restarted" }),
      },
    ],
    riskyTools: ["restart_service"],
  };

  it("keeps general instructions free of environment facts and adds notification tools only with a channel", () => {
    const plain = new ManagerAgent({ notifications: false }).getDefinition();
    const text = plain.instructions.join("\n");
    assert.match(text, /no channel to the owner/);
    assert.doesNotMatch(text, /Simplified Chinese|agent\/\*|notify_owner/);
    assert.deepEqual(createManagerTools(agents).names().sort(), [...plain.toolNames].sort());

    const full = new ManagerAgent({ notifications: true }, environment).getDefinition();
    assert.match(full.instructions.join("\n"), /begin_risky_action[\s\S]*## Environment: test\n- Write reports in Simplified Chinese\./);
    const registry = createManagerTools(agents, { capabilities: { notifications: true }, environment });
    assert.deepEqual(registry.names().sort(), [...full.toolNames].sort());
    assert.ok(registry.has("notify_owner") && registry.has("end_risky_action") && registry.has("restart_service"));
  });

  it("runs a risky environment tool only while a risk notice is open", async () => {
    const registry = createManagerTools(agents, { capabilities: { notifications: true }, environment });
    let open: unknown[] = [];
    const ops = { openRiskNotices: async () => open } as unknown as ManagerOps;
    const execution = { runId: "r", toolCallId: "t", signal: new AbortController().signal, context: { ops } as ManagerToolContext };
    const restart = registry.get("restart_service")!;
    const refused = await restart.execute({}, execution);
    assert.equal(refused.isError, true);
    assert.match(refused.content, /begin_risky_action first/);
    open = [{ id: "K-1" }];
    assert.equal((await restart.execute({}, execution)).content, "restarted");
  });
});

describe("process worker launcher", () => {
  it("grants a private original directory only to the assigned child process", async (testContext) => {
    const root = await mkdtemp(path.join(tmpdir(), "manager-worker-files-"));
    testContext.after(() => rm(root, { force: true, recursive: true }));
    const storedFile = "12345678-9abc-4def-8abc-123456789abc.txt";
    const body = "a".repeat(2_100_000) + "\nend\n";
    const script = `
      const { writeFileSync } = require("node:fs");
      const path = require("node:path");
      const directory = process.env[${JSON.stringify(WORKER_ARTIFACT_DIRECTORY_ENV)}];
      process.stdin.resume();
      process.stdin.on("end", () => {
        const storedFile = ${JSON.stringify(storedFile)};
        if (directory) writeFileSync(path.join(directory, storedFile), "a".repeat(2100000) + "\\nend\\n", { flag: "wx", mode: 0o600 });
        console.log(JSON.stringify({ kind: "artifact", name: "result.txt", summary: "result", content: "preview", truncated: true, storedFile }));
        console.log(JSON.stringify({ kind: "result", status: "completed", finalText: "done" }));
      });
    `;
    const launcher = new ProcessWorkerLauncher({
      command: process.execPath, args: ["-e", script], cwd: root,
      env: { [WORKER_ARTIFACT_DIRECTORY_ENV]: path.join(root, "forbidden-inherited-directory") },
      agents: [{ name: "workspace", description: "test workspace" }],
      buildRequest: ({ runId, input }) => ({ runId, input }),
    });
    const task: Task = { id: "T-0001", title: "artifact", agent: "workspace", instructions: "", status: "queued", revision: 1, attempt: 1, origin: { kind: "discovery" }, createdAt: "", updatedAt: "", sessionId: "s", notes: [], runs: [] };
    const ungranted = await launcher.start({ task, runId: "ungranted", input: "x" }).done;
    assert.equal(ungranted.status, "completed");
    assert.equal(ungranted.artifacts[0]?.storedFile, undefined);
    const granted = await launcher.start({ task, runId: "granted", input: "x", artifactDirectory: root }).done;
    assert.equal(granted.status, "completed");
    assert.equal(granted.artifacts[0]?.storedFile, storedFile);
    assert.equal(granted.artifacts[0]?.content, "preview");
    assert.equal(await readFile(path.join(root, storedFile), "utf8"), body);
  });

  it("collects the run protocol and kills the worker's process tree on stop", async () => {
    const script = `
      const { spawn } = require("node:child_process");
      let input = "";
      process.stdin.on("data", (chunk) => (input += chunk));
      process.stdin.on("end", () => {
        const request = JSON.parse(input);
        const out = (line) => process.stdout.write(JSON.stringify(line) + "\\n");
        out({ kind: "run", runId: request.runId });
        out({ kind: "event", event: { type: "tool_finished", name: "run_command", status: "failed", error: "exit 1" } });
        if (request.mode === "hang") {
          const child = spawn("sleep", ["30"], { stdio: "ignore" });
          out({ kind: "event", event: { type: "child", pid: child.pid } });
          process.on("SIGTERM", () => {});
          return;
        }
        out({ kind: "artifact", name: "changes.patch", mediaType: "text/x-diff", summary: "Local branch agent/x", content: "diff", truncated: false });
        out({ kind: "result", status: "completed", finalText: "done " + request.input, turns: 2, toolCalls: 3, inputCommit: "a".repeat(40) });
      });
    `;
    const childPids: number[] = [];
    const cleaned: number[] = [];
    const launcher = new ProcessWorkerLauncher({
      cleanupRunner: async pid => {
        await new Promise<void>(resolve => setImmediate(resolve));
        cleaned.push(pid);
      },
      command: process.execPath,
      args: ["-e", script],
      cwd: tmpdir(),
      env: { PATH: "/usr/bin:/bin" },
      agents: [{ name: "developer", description: "d" }],
      buildRequest: ({ runId, input, task }) => ({ runId, input, mode: task.title }),
    });
    const base: Task = { id: "T-0001", title: "ok", agent: "developer", instructions: "", status: "queued", revision: 1, attempt: 1, origin: { kind: "discovery" }, createdAt: "", updatedAt: "", sessionId: "s", notes: [], runs: [] };
    const finished = await launcher.start({ task: base, runId: "run-1", input: "hello" }).done;
    assert.equal(finished.status, "completed");
    assert.equal(finished.answer, "done hello");
    assert.equal(finished.inputCommit, "a".repeat(40));
    assert.equal(finished.artifacts[0]!.summary, "Local branch agent/x");
    assert.deepEqual(finished.toolFailures, [{ name: "run_command", status: "failed", error: "exit 1" }]);

    const handle = launcher.start({ task: { ...base, title: "hang" }, runId: "run-2", input: "" });
    await sleep(500);
    const ps = await new Promise<string>((resolve) => {
      const child = spawn("ps", ["-o", "pid=", "--ppid", String(handle.pid)]);
      let out = "";
      child.stdout.on("data", (chunk) => (out += chunk));
      child.on("close", () => resolve(out));
    });
    childPids.push(...ps.trim().split(/\s+/).filter(Boolean).map(Number));
    assert.equal(childPids.length, 1);
    handle.stop(300);
    await handle.done;
    assert.equal(cleaned.length, 2);
    assert.equal(cleaned[1], handle.pid);
    const stopped = await handle.done;
    assert.equal(stopped.signal, "SIGKILL");
    assert.equal(stopped.status, undefined);
    await until(() => childPids.every((pid) => !isProcessAlive(pid)));
  });
});
