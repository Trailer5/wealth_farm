import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DEV_REVIEW_REPORTS } from "../../src/ai_harness/manager/review_contract/fixtures.ts";
import { parseReviewResponse, REVIEW_VERSION, type ReviewRequest } from "../../src/ai_harness/manager/review_contract/protocol.ts";
import { parseHostConfig } from "../node/config.ts";
import { managerMain, managerRuntimeDir, parseManagerArguments, systemdUnit, updateManagerConfig } from "../node/manager.ts";
import { committedProjectRules } from "../node/run.ts";
import { branchState, ManagerStore, ProcessWorkerLauncher, type Task } from "../src/index.ts";

const MAIN = fileURLToPath(new URL("../node/main.ts", import.meta.url));
const execFileAsync = promisify(execFile);
const model = { api: "chat", baseUrl: "https://example.test/v1", model: "synthetic" };

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Owner", "-c", "user.email=owner@example.test", ...args], { cwd, encoding: "utf8" }).trim();
}

async function repository(root: string): Promise<string> {
  const repo = path.join(root, "repo");
  await mkdir(repo);
  git(repo, "init", "-q", "-b", "main");
  await writeFile(path.join(repo, "README.md"), "hello\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  return repo;
}

// A chat-completions server answering each request with the next scripted reply.
async function chatServer(replies: ((body: { messages: { role: string; content: string }[] }) => object)[]): Promise<{ server: Server; url: string; calls: () => number }> {
  let calls = 0;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const delta = replies[Math.min(calls, replies.length - 1)]!(body);
    calls += 1;
    const toolCall = "tool_calls" in delta;
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: toolCall ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, calls: () => calls };
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

describe("standalone manager configuration and commands", () => {
  it("recovers calendar delivery across competing CLI runs and rolls back an interrupted receipt", { skip: process.getuid?.() !== 0 }, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "manager-calendar-cli-"));
    try {
      const state = path.join(root, "state");
      const config = path.join(root, "calendar.json");
      const stopped = { run: false, discovery: false, calendarReports: true };
      const writeConfig = (manager: object) => writeFile(config, JSON.stringify({ model, dataDir: state, network: false, manager }));
      const store = new ManagerStore(path.join(state, "manager"));
      await store.init();
      await store.migrateToSQLite();
      const [node, alternate] = ["a".repeat(64), "b".repeat(64)];
      const deadline = "2026-11-25T18:17:12.123456Z";
      const snapshot = { createdAt: new Date().toISOString(), gapCount: 0, rows: [{ node, deadline, status: "overdue" }] };
      const crashFixture = path.join(root, "crash-before-receipt.mjs");
      await writeFile(crashFixture, `import { strict as assert } from "node:assert";
import { DatabaseSync } from "node:sqlite";
const prepare = DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare = function (sql) {
  if (sql.startsWith("INSERT INTO calendar_deliveries")) {
    assert.equal(prepare.call(this, "SELECT count(*) AS count FROM reports").get().count, 1);
    process.kill(process.pid, "SIGKILL");
  }
  return prepare.call(this, sql);
};`);
      const invoke = async (input: unknown, preload?: string) => {
        const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", ...(preload ? ["--import", preload] : []),
          MAIN, "manager", "calendar-report", "--config", config], { timeout: 10_000 });
        let output = "";
        let error = "";
        child.stdout.setEncoding("utf8").on("data", (text) => { output += text; });
        child.stderr.setEncoding("utf8").on("data", (text) => { error += text; });
        child.stdin.on("error", () => undefined);
        const closed = once(child, "close");
        child.stdin.end(JSON.stringify(input));
        const [code, signal] = await closed;
        const data = output ? JSON.parse(output) : undefined;
        return { code, signal, data: data?.kind === "error" ? undefined : data, error: data?.error ?? error };
      };
      await writeConfig({ ...stopped, calendarReports: false });
      assert.match((await invoke(snapshot)).error, /reports are disabled/);
      await writeConfig({ ...stopped, run: true });
      assert.match((await invoke(snapshot)).error, /dedicated stopped configuration/);
      await writeConfig(stopped);
      const stale = await invoke({ ...snapshot, createdAt: new Date(Date.now() - 3_600_000).toISOString() });
      assert.equal(stale.code, 2);
      assert.equal(stale.data.status, "stale_snapshot");
      const partial = await invoke({ ...snapshot, gapCount: 1 });
      assert.equal(partial.code, 2);
      assert.equal(partial.data.status, "partial_snapshot");
      assert.equal((await invoke({ ...snapshot, rows: [] })).data.status, "no_due_nodes");
      assert.match((await invoke({ ...snapshot, rows: [{ ...snapshot.rows[0], title: "private fixture" }] })).error, /invalid calendar snapshot shape/);

      await store.deliverCalendarReport({ key: `${node}:overdue`, expiresAt: 0, title: "Expired", summary: "Expired" });
      const sqlite = process.getBuiltinModule("node:sqlite") as { DatabaseSync: new (file: string) => {
        exec(sql: string): void;
        prepare(sql: string): { run(...values: string[]): unknown };
        close(): void;
      } } | undefined;
      assert.ok(sqlite, "calendar recovery tests require node:sqlite");
      const database = new sqlite.DatabaseSync(path.join(store.root, "manager.sqlite"));
      try {
        database.exec("CREATE TRIGGER reject_calendar_receipt BEFORE INSERT ON calendar_deliveries BEGIN SELECT RAISE(ABORT, 'receipt interrupted'); END");
        const interrupted = await invoke(snapshot);
        assert.notEqual(interrupted.code, 0);
        assert.match(interrupted.error, /receipt interrupted/);
        assert.equal((await store.listReports()).reports.length, 0);
        database.exec("DROP TRIGGER reject_calendar_receipt");
        const killed = await invoke(snapshot, crashFixture);
        assert.equal(killed.signal, "SIGKILL", killed.error);
        assert.equal((await store.listReports()).reports.length, 0);
        const contenders = await Promise.all([invoke(snapshot), invoke(snapshot)]);
        assert.deepEqual(contenders.map(({ code }) => code), [0, 0]);
        assert.deepEqual(contenders.map(({ data }) => data.status).sort(), ["already_delivered", "delivered"]);
        const reportId = contenders[0]!.data.reportId;
        assert.equal(contenders[1]!.data.reportId, reportId);
        assert.equal((await invoke(snapshot)).data.reportId, reportId);
        assert.equal((await invoke({ ...snapshot, rows: [{ node: alternate, deadline, status: "due" }] })).data.status, "daily_limit");
        assert.equal((await store.listReports()).reports.length, 1);
        assert.equal((await store.readReport(reportId))?.report.meta.status, "for-info");
        assert.ok((await store.readReport(reportId))?.text.includes(deadline));
        database.prepare("UPDATE reports SET text = ? WHERE id = ?").run("unverifiable fixture", reportId);
        const unverified = await invoke(snapshot);
        assert.notEqual(unverified.code, 0);
        assert.equal(unverified.data, undefined);
        assert.equal((await store.listReports()).reports.length, 1);
      } finally { database.close(); }
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("records structured Owner review offline without waking or changing Git refs", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "manager-owner-review-"));
    const socket = process.platform === "win32" ? undefined : createServer((request, response) => {
      const wake = request.method === "POST" && request.url === "/wake";
      if (wake) wakeCalls += 1;
      response.writeHead(wake ? 202 : 503).end();
    });
    let wakeCalls = 0;
    try {
      const repo = await repository(directory);
      const base = git(repo, "rev-parse", "HEAD");
      git(repo, "switch", "-c", "agent/dev-review-fixture");
      await writeFile(path.join(repo, "README.md"), "reviewed\n");
      await writeFile(path.join(repo, "added.txt"), "added\n");
      git(repo, "add", "-A");
      git(repo, "commit", "-m", "review fixture changes");
      const head = git(repo, "rev-parse", "HEAD");
      git(repo, "switch", "main");
      git(repo, "branch", "-f", "agent/dev-review-fixture", base);
      const refs = git(repo, "show-ref");
      const config = path.join(directory, "owner.json");
      await writeFile(config, JSON.stringify({ model, dataDir: "state", repository: { path: "repo" }, manager: { owner: "dev-owner", run: false } }));
      const store = new ManagerStore(path.join(directory, "state", "manager"));
      await store.init();
      await store.migrateToSQLite();
      if (socket) {
        socket.listen(store.paths.socket);
        await once(socket, "listening");
      }
      const sample = DEV_REVIEW_REPORTS[0]!;
      const decision = sample.decisions[0]!;
      const taskAt = new Date(Date.now() - 3_600_000).toISOString();
      await store.appendEvent({ type: "cycle_finished", at: taskAt,
        usage: { inputTokens: 400, outputTokens: 40, cachedInputTokens: 50, cacheReportedInputTokens: 200 } });
      await store.appendEvent({ type: "cycle_finished", at: new Date(Date.now() - 8 * 86_400_000).toISOString(),
        usage: { inputTokens: 800, outputTokens: 40, cachedInputTokens: 800 } });
      await store.writeTask({ id: "T-0001", title: "Worker fixture", status: "accepted", agent: "developer", instructions: "Review fixture changes",
        revision: 1, attempt: 1, origin: { kind: "discovery" }, createdAt: taskAt, updatedAt: taskAt, sessionId: "fixture", notes: [],
        runs: [{ runId: "dev-run", revision: 1, attempt: 1, startedAt: taskAt, finishedAt: taskAt, outcome: "completed", answer: "Reviewed the changes",
          usage: { inputTokens: 200, outputTokens: 20, cachedInputTokens: 80, cacheReportedInputTokens: 100 } },
          { runId: "missing-usage", revision: 1, attempt: 2, startedAt: taskAt, finishedAt: taskAt, outcome: "failed" },
          { runId: "missing-cache", revision: 1, attempt: 3, startedAt: taskAt, finishedAt: taskAt, outcome: "completed", usage: { inputTokens: 100, outputTokens: 10 } },
          { runId: "measured-zero", revision: 1, attempt: 4, startedAt: taskAt, finishedAt: taskAt, outcome: "completed", usage: { inputTokens: 100, outputTokens: 10, cachedInputTokens: 0 } }] });
      const meta = await store.createReport({ title: `开发验收：${sample.title}`, tasks: [], now: new Date(), draft: {
        summary: sample.body, decisions: [{ title: decision.title, detail: decision.detail, proposal: decision.proposal, audit: { deliverables: [
          { name: "agent/dev-review-fixture", base, head, files: [{ path: "README.md", added: 1, deleted: 1 }, { path: "added.txt", added: 1, deleted: 0 }],
            review: { taskId: "T-0001", runId: "dev-run" } },
          { name: "agent/dev-unlocked", head, files: [] },
        ] } }],
      } });
      const invoke = <Op extends ReviewRequest["op"]>(op: Op, input: object, options?: { extra?: object; config?: string }) => {
        const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", MAIN, "manager", "owner-review", "--config", options?.config ?? config], {
          input: JSON.stringify({ version: REVIEW_VERSION, op, ...input, ...options?.extra }), encoding: "utf8", timeout: 10_000,
        });
        assert.equal(result.status, 0, result.stderr || result.error?.message);
        return parseReviewResponse(JSON.parse(result.stdout), op);
      };
      const list = invoke("listReports", { query: decision.proposal, group: "active", limit: 1 });
      assert.ok(list.ok);
      assert.deepEqual(list.data.reports.map((report) => report.id), [meta.id]);
      const empty = invoke("listReports", { query: "not in fixture" });
      assert.ok(empty.ok);
      assert.deepEqual(empty.data.reports, []);
      for (const extra of [{ op: "wake" }, { config: "other.json" }, { offset: 200 }, { query: "x".repeat(65_536) }]) {
        const invalid = invoke("listReports", {}, { extra });
        assert.ok(!invalid.ok && invalid.error.code === "invalid_request");
      }
      const missing = invoke("listReports", {}, { config: path.join(directory, "missing.json") });
      assert.ok(!missing.ok && missing.error.code === "config_unavailable");
      const loaded = invoke("getReport", { id: meta.id });
      assert.ok(loaded.ok);
      assert.deepEqual(loaded.data.evidence.map(({ commit, reason }) => [commit, reason]), [[head, null], [null, "not_locked"]]);
      const overview = invoke("getOverview", {});
      assert.ok(overview.ok);
      assert.equal(overview.data.state, "stopped");
      assert.equal(overview.data.cacheHit, 0.4);
      assert.equal(overview.data.managerCacheHit, 0.25);
      assert.equal(overview.data.cacheCoverage, 0.5);
      assert.equal(overview.data.sampledRuns, 4);
      assert.equal(overview.data.missingUsageRuns, 1);
      assert.equal(overview.data.missingCacheMetricRuns, 1);
      assert.equal(overview.data.canStart, false);
      assert.equal(overview.data.consoleRevision, 1);
      const start = invoke("controlManager", { action: "start" });
      assert.ok(!start.ok && start.error.code === "unavailable");
      assert.equal(JSON.parse(await readFile(config, "utf8")).manager.run, false);
      const task = invoke("getTask", { id: meta.id, task: "T-0001", run: "dev-run" });
      assert.ok(task.ok);
      assert.equal(task.data.runs[0]?.id, "dev-run");
      assert.equal(task.data.runs[0]?.answer, "Reviewed the changes");
      assert.deepEqual(task.data.evidence[0]?.files, ["README.md", "added.txt"]);
      for (const selector of [{ task: "T-9999" }, { task: "T-0001", run: "unrelated" }]) {
        const denied = invoke("getTask", { id: meta.id, ...selector });
        assert.ok(!denied.ok && denied.error.code === "not_found");
      }
      const diff = { id: meta.id, decision: "D1", commit: head, reference: "agent/dev-review-fixture" };
      const changed = invoke("getDiff", { ...diff, file: "README.md" });
      assert.ok(changed.ok);
      assert.deepEqual(changed.data, { before: "hello\n", after: "reviewed\n" });
      const added = invoke("getDiff", { ...diff, file: "added.txt" });
      assert.ok(added.ok);
      assert.deepEqual(added.data, { before: null, after: "added\n" });
      const unlisted = invoke("getDiff", { ...diff, file: "other.txt" });
      assert.ok(!unlisted.ok && unlisted.error.code === "not_found");
      const traversal = invoke("getDiff", { ...diff, file: "../README.md" });
      assert.ok(!traversal.ok && traversal.error.code === "invalid_request");
      const input = { id: meta.id, tag: loaded.data.tag, decisions: [{ id: "D1", decision: "approve", comment: "同意记录，不合入" }],
        comment: "整份报告批注\n## 需要你决定\n仅记录，不作为新章节。" };
      const unknown = invoke("saveReview", { ...input, decisions: [{ id: "D99", decision: "approve" }] });
      assert.ok(!unknown.ok && unknown.error.code === "invalid_request");
      const saved = invoke("saveReview", input);
      assert.ok(saved.ok);
      assert.equal(saved.data.report.revision, 2);
      const completed = invoke("listReports", { group: "completed", query: decision.proposal });
      assert.ok(completed.ok);
      assert.deepEqual(completed.data.reports.map((report) => report.id), [meta.id]);
      const active = invoke("listReports", { group: "active" });
      assert.ok(active.ok);
      assert.deepEqual(active.data.reports, []);
      assert.match(saved.data.report.body, /^\\## 需要你决定$/m);
      const stale = invoke("saveReview", input);
      assert.ok(!stale.ok && stale.error.code === "conflict");
      const oldCli = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", MAIN, "manager", "report", "--config", config, "--report", meta.id], { encoding: "utf8", timeout: 10_000 });
      assert.equal(oldCli.status, 0, oldCli.stderr);
      assert.match(oldCli.stdout, /同意记录，不合入/);
      const events = await store.recentEvents(10);
      assert.deepEqual(events.map(({ type, by, via, revision, decisions }) => ({ type, by, via, revision, decisions })),
        [
          ...Array.from({ length: 2 }, () => ({ type: "cycle_finished", by: undefined, via: undefined, revision: undefined, decisions: undefined })),
          { type: "report_reviewed", by: "dev-owner", via: "vscode-owner-review", revision: 2, decisions: { D1: "approve" } },
        ]);
      assert.equal(git(repo, "show-ref"), refs);
      assert.equal(await readFile(path.join(repo, "README.md"), "utf8"), "hello\n");
      assert.equal(wakeCalls, 0);
    } finally {
      if (socket?.listening) await closeServer(socket);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("validates opt-in HTTP monitors without defaulting their timing", () => {
    const monitor = { id: "health", url: "http://127.0.0.1:10081/health", intervalMs: 200, timeoutMs: 100, staleAfterMs: 500 };
    const configWith = (...monitors: unknown[]) => parseHostConfig({ model, manager: { monitors } }, os.tmpdir());
    assert.deepEqual(configWith(monitor).manager?.monitors, [monitor]);
    assert.deepEqual(configWith().manager?.monitors, []);
    assert.throws(() => configWith(monitor, monitor), /duplicate monitor id/);
    assert.throws(() => configWith({ ...monitor, id: "../health" }), /monitor id/);
    assert.throws(() => configWith({ ...monitor, timeoutMs: undefined }), /timeoutMs/);
    assert.throws(() => configWith({ ...monitor, url: "http://user:pass@127.0.0.1/health" }), /monitor url/);
    assert.throws(() => configWith({ ...monitor, url: "file:///health" }), /monitor url/);
  });

  it("validates the manager section and rewrites only its values", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "agent-loop-manager-config-"));
    try {
      assert.throws(() => parseHostConfig({ model, manager: { concurrency: 0 } }, directory), /concurrency/);
      assert.throws(() => parseHostConfig({ model, manager: { landTests: ["/abs/"] } }, directory), /landTests/);
      assert.throws(() => parseHostConfig({ model, repository: { path: "repo", dependencies: [{ source: "x", target: "relative" }] } }, directory), /absolute/);
      const file = path.join(directory, "config.json");
      await writeFile(file, JSON.stringify({ model, dataDir: "state", manager: { owner: "me", wakeIntervalMin: 30 } }), { mode: 0o640 });
      const config = await updateManagerConfig(file, { run: false, concurrency: 3 });
      assert.deepEqual([config.manager!.run, config.manager!.concurrency, config.manager!.wakeIntervalMin, config.manager!.owner], [false, 3, 30, "me"]);
      await assert.rejects(updateManagerConfig(file, { concurrency: 99 }), /concurrency/);
      assert.equal(JSON.parse(await readFile(file, "utf8")).manager.concurrency, 3, "an invalid change leaves the file as it was");
      assert.equal(managerRuntimeDir(config), path.join(directory, "state", "manager"));
      const unit = systemdUnit(file, { node: "/usr/bin/node", stopGraceSec: 60 });
      assert.match(unit, new RegExp(`ExecStart=/usr/bin/node .* ${MAIN.replace(/[.]/g, "\\.")} manager serve --config ${file.replace(/[.]/g, "\\.")}`));
      assert.match(unit, /Restart=on-failure\n/);
      assert.match(unit, /TimeoutStopSec=90/);
      assert.throws(() => parseManagerArguments(["review", "--config", file]), /--report/);
      assert.throws(() => parseManagerArguments(["review", "--config", file, "--report", "R-1", "--decide", "D1=maybe"]), /decide/);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("uses committed Owner rules rather than worktree edits or candidate instructions", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "manager-committed-rules-"));
    try {
      const repo = await repository(directory);
      const marker = "src/ai_harness/manager/config.example.json";
      const rules = [".agent/AGENT_README.md", ".agent/docs/common/working_principles.md", ".agent/docs/develop/development_rule.md"];
      const put = async (relative: string, text: string) => {
        const file = path.join(repo, relative);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, text);
      };
      assert.equal(await committedProjectRules(repo), undefined);
      await put(marker, "{}");
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", "Add project marker");
      await assert.rejects(committedProjectRules(repo), /Missing or invalid committed Wealth Farm project rules/);
      for (const file of rules) await put(file, "Approved committed rules");
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", "Commit rules");
      const base = git(repo, "rev-parse", "HEAD");
      git(repo, "checkout", "-qb", "agent/candidate");
      await put(rules[0]!, "Candidate rules");
      git(repo, "commit", "-qam", "Change rules");
      git(repo, "checkout", "-q", "main");
      await put(rules[0]!, "Unsaved rules");
      const result = await committedProjectRules(repo);
      assert.equal(result?.commit, base);
      assert.match(result!.rules, /Approved committed rules/);
      assert.doesNotMatch(result!.rules, /Candidate rules|Unsaved rules/);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("requires host replay and retries only the pinned commit without squashing twice", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "agent-loop-manager-review-"));
    try {
      const repo = await repository(directory);
      git(repo, "config", "--local", "user.name", "Owner");
      git(repo, "config", "--local", "user.email", "owner@example.test");
      git(repo, "checkout", "-q", "-b", "agent/20261118-fix");
      await writeFile(path.join(repo, "README.md"), "hello\nfixed\n");
      git(repo, "commit", "-q", "-am", "Fix readme");
      const head = git(repo, "rev-parse", "HEAD");
      git(repo, "checkout", "-q", "main");
      const file = path.join(directory, "config.json");
      await writeFile(file, JSON.stringify({ model, dataDir: "state", repository: { path: "repo" }, manager: { owner: "me" } }));
      const store = new ManagerStore(path.join(directory, "state", "manager"));
      await store.init();
      const at = new Date().toISOString();
      await store.writeTask({ id: "T-0001", title: "Independent review", agent: "developer", instructions: "read-only review", status: "accepted", revision: 1,
        attempt: 1, origin: { kind: "discovery" }, base: "agent/20261118-fix", createdAt: at, updatedAt: at, sessionId: "s", notes: [],
        runs: [{ runId: "r-review", revision: 1, attempt: 1, startedAt: at, finishedAt: at, inputCommit: head, outcome: "completed" }] });
      const meta = await store.createReport({
        title: "t",
        draft: { summary: "s", decisions: [{ title: "Fix the readme", proposal: "merge", audit: { deliverables: [{ name: "agent/20261118-fix", head, files: [], review: { taskId: "T-0001", runId: "r-review" } }] } }] },
        tasks: [],
        now: new Date(),
      });
      const review = async (...args: string[]) => {
        let out = "";
        const code = await managerMain(["review", "--config", file, "--report", meta.id, ...args], { env: {}, out: (text) => (out += text), log: () => {} });
        return { code, out };
      };
      const noReplay = await review("--decide", "D1=approve");
      assert.equal(noReplay.code, 1);
      assert.match(noReplay.out, /宿主复验/);
      assert.equal(await readFile(path.join(repo, "README.md"), "utf8"), "hello\n");
      if (process.platform !== "linux") return;
      const hostLog = path.join(directory, "host-check.log");
      await writeFile(hostLog, `Verified ${head}\n`, { mode: 0o600 });
      const record = (commit: string) => managerMain(["record-replay", "--config", file, "--branch", "agent/20261118-fix", "--commit", commit,
        "--check", "readme fixture inspection", "--log", hostLog], { env: {}, out: () => {}, log: () => {} });
      await assert.rejects(record("b".repeat(40)), /no longer points/);
      assert.equal(await record(head), 0);
      await writeFile(path.join(repo, "README.md"), "owner edit\n");
      const blocked = await review("--decide", "D1=approve", "--comment-on", "D1=looks right");
      assert.equal(blocked.code, 1, blocked.out);
      assert.match(blocked.out, /not merged/);
      assert.equal((await store.readReport(meta.id))?.report.decisions[0]?.decision, "approve");
      assert.equal(await readFile(path.join(repo, "README.md"), "utf8"), "owner edit\n");

      await writeFile(path.join(repo, "README.md"), "hello\n");
      git(repo, "checkout", "-q", "agent/20261118-fix");
      await writeFile(path.join(repo, "README.md"), "later revision\n");
      git(repo, "commit", "-qam", "Not reviewed");
      git(repo, "checkout", "-q", "main");
      assert.equal((await review("--comment", "Retry when ready")).code, 0);
      assert.equal(await readFile(path.join(repo, "README.md"), "utf8"), "hello\n");

      const retried = await review("--decide", "D1=approve");
      assert.equal(retried.code, 0, retried.out);
      assert.match(retried.out, /D1 agent\/20261118-fix: 已合入 main/);
      assert.equal(git(repo, "log", "-1", "--format=%s"), "Fix the readme");
      assert.equal(await readFile(path.join(repo, "README.md"), "utf8"), "hello\nfixed\n");
      assert.match(git(repo, "branch", "--list", "agent/*"), /agent\/20261118-fix/, "a moved branch is retained");
      const landed = git(repo, "rev-parse", "HEAD");
      git(repo, "update-ref", "-d", "refs/agent-merged/agent/20261118-fix");
      await writeFile(path.join(repo, "README.md"), "owner follow-up\n");
      git(repo, "commit", "-qam", "Edit after the squash");
      const afterFollowup = git(repo, "rev-parse", "HEAD");
      const replayed = await review("--decide", "D1=approve");
      assert.equal(replayed.code, 0, replayed.out);
      assert.match(replayed.out, new RegExp(landed.slice(0, 10)));
      assert.equal(git(repo, "rev-parse", "HEAD"), afterFollowup);
      assert.equal(git(repo, "rev-parse", "refs/agent-merged/agent/20261118-fix"), head);
      assert.equal(await branchState(repo, "agent/20261118-fix"), "open");
      assert.equal((await store.recentEvents(20)).filter((event) => event.type === "branch_merged").length, 1);
      const stored = (await store.readReport(meta.id))!;
      assert.deepEqual([stored.report.decisions[0]!.decision, stored.report.decisions[0]!.comment], ["approve", "looks right"]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

const sandboxReady = process.getuid?.() === 0 && spawnSync("/usr/bin/systemctl", ["show", "--property=Version", "--value"], { encoding: "utf8" }).status === 0
  && spawnSync("/usr/bin/bwrap", ["--version"]).status === 0;

describe("standalone manager with the real sandbox", { skip: sandboxReady ? false : "requires Linux root, systemd and bubblewrap" }, () => {
  it("runs a developer task on a copy of the repository and returns its commits as a local branch", { timeout: 60_000 }, async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "agent-loop-developer-"));
    const { server, url } = await chatServer([
      () => ({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "run_command", arguments: JSON.stringify({ command: "cd repo && printf 'more\\n' >> README.md && git commit -qam 'Extend the readme' && git log --oneline | wc -l" }) } }] }),
      (body) => {
        assert.match(body.messages.filter((message) => message.role === "tool").at(-1)!.content, /\b2\b/);
        return { content: "extended" };
      },
      () => ({ content: "Review complete." }),
    ]);
    try {
      const repo = await repository(directory);
      await writeFile(path.join(repo, ".env"), "SECRET=1\n");
      git(repo, "add", "-f", ".env");
      git(repo, "commit", "-q", "-m", "tracked secret");
      const file = path.join(directory, "config.json");
      const request = path.join(directory, "request.json");
      await writeFile(file, JSON.stringify({ model: { ...model, baseUrl: url }, dataDir: "state", repository: { path: "repo", project: { name: "Demo" } } }));
      await writeFile(request, JSON.stringify({ input: "extend the readme", agent: "developer", sessionId: "session-1" }));
      const { stdout } = await execFileAsync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", MAIN, "run", "--config", file, "--request", request], {
        env: { NODE_ENV: "test", PATH: "/usr/local/bin:/usr/bin:/bin" },
        encoding: "utf8",
        timeout: 50_000,
      });
      const lines = stdout.trim().split("\n").map((line) => JSON.parse(line));
      assert.equal(lines.at(-1).status, "completed");
      assert.equal(lines.at(-1).inputCommit, git(repo, "rev-parse", "HEAD"));
      const patch = lines.find((line) => line.kind === "artifact" && line.name === "changes.patch");
      assert.match(patch.summary, /^Local branch agent\/\d{8}-session- \(1 commit on [0-9a-f]{10}\); not pushed\./);
      assert.match(patch.content, /\+more/);
      assert.doesNotMatch(patch.content, /SECRET/, ".env stays out of the copy");
      const branch = git(repo, "branch", "--list", "agent/*", "--format=%(refname:short)");
      assert.match(git(repo, "log", "-1", "--format=%an%n%B", branch), /^Developer agent\nExtend the readme\n\nAgent-Run: .+\nAgent-Session: session-1$/);
      const worker = new ProcessWorkerLauncher({
        command: process.execPath,
        args: ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", MAIN, "run", "--config", file],
        cwd: directory,
        env: { NODE_ENV: "test", PATH: "/usr/local/bin:/usr/bin:/bin" },
        agents: [{ name: "developer", description: "review", base: "local branch" }],
        buildRequest: ({ task, input }) => ({ agent: "developer", input, base: task.base, sessionId: task.sessionId }),
      });
      const review: Task = { id: "T-0001", title: "Review", agent: "developer", instructions: "Review the changes.", base: branch, status: "queued", revision: 1, attempt: 1, origin: { kind: "discovery" }, createdAt: "", updatedAt: "", sessionId: "review-session", notes: [], runs: [] };
      const fresh = await worker.start({ task: review, runId: "review-1", input: review.instructions }).done;
      assert.equal(fresh.status, "completed");
      assert.equal(fresh.inputCommit, git(repo, "rev-parse", branch));
      const reused = await worker.start({ task: review, runId: "review-2", input: review.instructions }).done;
      assert.equal(reused.status, "completed");
      assert.equal(reused.inputCommit, undefined, "a continued workspace is not a fresh review snapshot");
      assert.equal(git(repo, "status", "--porcelain"), "", "the owner's working tree is untouched");
    } finally {
      await closeServer(server);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("serves the manager, answers status and wake, waits while run is false and stops on SIGTERM", { timeout: 60_000 }, async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "agent-loop-manager-serve-"));
    const { server, url, calls } = await chatServer([() => ({ content: "Nothing to do in this cycle." })]);
    let health = 204;
    let redirected = 0;
    const healthServer = createServer((request, response) => {
      if (request.url === "/target") { redirected += 1; response.writeHead(204).end(); return; }
      if (health === 302) response.setHeader("Location", "/target");
      response.writeHead(health).end("untrusted health body");
    });
    healthServer.listen(0, "127.0.0.1");
    await once(healthServer, "listening");
    const monitor = { id: "health", url: `http://127.0.0.1:${(healthServer.address() as { port: number }).port}/health`, intervalMs: 50, timeoutMs: 500, staleAfterMs: 5_000 };
    const file = path.join(directory, "config.json");
    const io = { env: {}, log: () => {} };
    const command = async (...args: string[]) => {
      let out = "";
      const code = await managerMain([args[0]!, "--config", file, ...args.slice(1)], { ...io, out: (text) => (out += text) });
      return { code, out };
    };
    const serve = () => spawn(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", MAIN, "manager", "serve", "--config", file], {
      env: { NODE_ENV: "test", PATH: "/usr/local/bin:/usr/bin:/bin" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let child: ReturnType<typeof serve> | undefined;
    try {
      await writeFile(file, JSON.stringify({ model: { ...model, baseUrl: url }, dataDir: "state", manager: { owner: "me", run: false, monitors: [monitor] } }));
      const socket = path.join(directory, "state", "manager", "run", "host.sock");
      child = serve();
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      assert.equal(existsSync(socket), false, "a host with run: false waits without serving");
      assert.match((await command("status")).out, /^run: false; host: not running/);
      child.kill("SIGTERM");
      assert.equal((await once(child, "close"))[0], 0);

      await command("start");
      child = serve();
      let stderr = "";
      child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      for (let waited = 0; !(await command("status")).out.includes("host: running"); waited += 250) {
        assert.ok(waited < 20_000, `the host did not start:\n${stderr}`);
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      for (let waited = 0; !(await command("status")).out.includes("monitor health: healthy"); waited += 50) {
        assert.ok(waited < 5_000, "the health source did not sample");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      health = 302;
      for (let waited = 0; !(await command("status")).out.includes("monitor health: unhealthy"); waited += 50) {
        assert.ok(waited < 5_000, "the health source did not observe the redirect response");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(redirected, 0);
      assert.deepEqual(await command("wake"), { code: 0, out: "woken\n" });
      for (let waited = 0; calls() === 0; waited += 250) {
        assert.ok(waited < 20_000, "the manager did not run a cycle");
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      child.kill("SIGTERM");
      assert.equal((await once(child, "close"))[0], 0, stderr);
      assert.match(stderr, /manager stopped/);
      assert.match((await command("status")).out, /monitor health: unhealthy; .*incident .* open/);
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        const closed = once(child, "close");
        child.kill("SIGTERM");
        await closed;
      }
      await closeServer(healthServer);
      await closeServer(server);
      await rm(directory, { recursive: true, force: true });
    }
  });
});
