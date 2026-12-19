import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { ManagerStore, runStream } from "../../../../agent_loop/src/index.ts";
import { provenance } from "../../../ai_harness/manager/runtime/provenance.ts";
import { controlled, findings } from "../../../ai_harness/manager/runtime/quality.ts";
import { parseHostConfig } from "../../../ai_harness/manager/runtime/config.ts";
import { evaluate, gradeJudgment, type EvalCase } from "../../../ai_harness/manager/runtime/eval.ts";
import { judgments } from "../../../ai_harness/manager/runtime/judgment.ts";
import { parseRunRequest, startLocalRun } from "../../../ai_harness/manager/runtime/run.ts";

const query = { kind: "events", symbol: "600519", start: "2026-11-01", as_of: "2026-12-18" } as const;

test("published judgements link only to a matching completed dispatch and immutable evidence", async context => {
  const root = await mkdtemp("temp/wf-link-");
  context.after(() => rm(root, { recursive: true, force: true }));
  const database = path.join(root, "ledger.db");
  execFileSync(".venv/bin/python", ["-B", "-c", `
import sys
from datetime import datetime, timezone
from src.master_data import Asset, MasterDataService, SQLiteMasterDataRepository
from src.research_ledger import LedgerScope, ResearchLedgerService, SQLiteResearchLedgerRepository
from src.tests.research_ledger.unit_tests.test_settlement import _view, _action, ActionType
master = MasterDataService(SQLiteMasterDataRepository(sys.argv[1]))
master.register_asset(Asset("stock:a", "stock", "600519", "Fixture", "cn_a", "sh"), source="fixture", raw_symbol="600519")
ledger = ResearchLedgerService(SQLiteResearchLedgerRepository(sys.argv[1]), clock=lambda: datetime(2026, 1, 2, 12, tzinfo=timezone.utc))
ledger.record((_view(claim=None), _action(ActionType.BUY)), scope=LedgerScope.PERSONAL, user_id="owner", source_ref="final-report:fixture")
`, database]);
  const store = new ManagerStore(path.join(root, "manager"));
  await store.init();
  await store.migrateToSQLite();
  const selection = { user: "owner", report: "fixture", task: "T-0001", run: "dispatch" };
  const at = "2026-01-02T10:00:00Z";
  await store.writeTask({ id: selection.task, agent: "workspace", title: "private-text", instructions: "private-text",
    status: "accepted", revision: 1, attempt: 1, origin: { kind: "discovery" }, createdAt: at, updatedAt: at,
    sessionId: "fixture", notes: [], runs: [{ runId: selection.run, revision: 1, attempt: 1, startedAt: at, finishedAt: at,
      status: "completed", outcome: "completed" }] });
  await mkdir(path.join(root, "runs"));
  const trace = path.join(root, "runs/worker.jsonl");
  const writeTrace = (symbol: string, answer = "private-text", cutoff = "2026-01-02") => {
    const args = { kind: "prices", symbol, as_of: cutoff, start: "2026-01-01", limit: 1 };
    const rows = [
      { type: "request", origin: "manager", managerTaskId: selection.task, managerRunId: selection.run, input: "private-text" },
      { type: "run_started", roleFingerprint: "role", configFingerprint: "config", agentVersion: "1" },
      { type: "model_call", purpose: "turn", model: "fixture" },
      { type: "tool_call", name: "read_local_research", status: "succeeded", toolCallId: "e1", truncated: false,
        arguments: JSON.stringify(args), output: JSON.stringify({ ...args, local_only: true, rows: [{ note: "private-text" }] }) },
      { type: "run_finished", status: "completed", finalText: answer },
    ];
    return writeFile(trace, rows.map(row => JSON.stringify({ ...row, runId: "worker", at })).join("\n"));
  };
  const before = await readFile(database);
  await writeTrace("000001");
  await assert.rejects(provenance(root, database, selection), /no_matching_evidence/);
  await writeTrace("600519", "private-text", "2026-01-03");
  await assert.rejects(provenance(root, database, selection), /future_query/);
  await writeTrace("600519");
  await assert.rejects(provenance(root, database, { ...selection, user: "wrong" }));
  const preview = await provenance(root, database, selection);
  assert.equal(preview.status, "preview");
  assert.equal(preview.outcomes.length, 2);
  assert.equal(preview.receipt.evidence[0].call, "e1");
  assert.ok(!JSON.stringify(preview).includes("private-text"));
  const lookup = { user: selection.user, report: selection.report };
  assert.equal((await provenance(root, database, lookup)).status, "unlinked");
  const confirm = { ...selection, write: true };
  const saved = await provenance(root, database, confirm);
  assert.deepEqual(await provenance(root, database, confirm), saved);
  assert.deepEqual(await provenance(root, database, lookup), saved);
  await writeTrace("600519", "changed");
  await assert.rejects(provenance(root, database, confirm), /conflicting_receipt/);
  assert.equal((await provenance(root, database, lookup)).status, "trace_changed");
  await rm(trace);
  assert.equal((await provenance(root, database, lookup)).status, "trace_missing");
  assert.deepEqual(await readFile(database), before);
});
const evidence = { record_id: "a".repeat(64), revision: 2, title: "演练：中期权益分派实施公告", published_on: "2026-12-12" };
const item: EvalCase = { id: "dividend-stage", query, expected: "implementation", evidence };
const row = { ...evidence, source: "cninfo", information_type: "disclosure", relation_status: "confirmed",
  fetched_at: "2026-12-18T15:59:59Z" };
const output = { ...query, local_only: true, has_more: false, gap: null, rows: [row] };
const call = { type: "tool_call", runId: "fixture", toolCallId: "first", name: "read_local_research", status: "succeeded",
  truncated: false, arguments: JSON.stringify({ ...query, limit: 1 }), output: JSON.stringify(output) };
const answer = { decision: item.expected, record_id: evidence.record_id, revision: evidence.revision };
const end = { type: "run_finished", status: "completed", runId: call.runId, finalText: JSON.stringify(answer) };
const reply = (changes: object) => ({ ...call, output: JSON.stringify({ ...output, ...changes }) });

test("paired judgments reject unchanged decisions, swapped evidence and contaminated runs", () => {
  for (const question of judgments) {
    const other = judgments.find(entry => entry.pair === question.pair && entry.id !== question.id)!;
    assert.equal(question.input.replace(question.fact, ""), other.input.replace(other.fact, ""));
    const request = { type: "request", agent: "workspace", runId: end.runId, input: question.input };
    const inputs = { type: "inputs", files: 0, bytes: 0, skipped: [] };
    const finish = (decision: string, evidence: string) => ({ ...end, finalText: JSON.stringify({ decision, evidence }) });
    const correct = finish(question.decision, question.fact);
    const failures = (...trace: unknown[]) => gradeJudgment(question.id, trace).failures;
    assert.deepEqual(failures(request, inputs, finish(other.decision, question.fact)), ["wrong_answer"]);
    assert.deepEqual(failures(request, inputs, finish(question.decision, other.fact)), ["wrong_evidence"]);
    assert.deepEqual(failures({ ...request, input: other.input }, inputs, correct), ["wrong_question"]);
    assert.deepEqual(failures({ ...request, sessionId: "old" }, inputs, correct), ["reused_session"]);
    assert.deepEqual(failures(request, { ...inputs, files: 1 }, correct), ["unverified_inputs"]);
    assert.deepEqual(failures(request, inputs, call, correct), ["unexpected_tool"]);
  }
});

test("quality keeps prior misses visible without counting revised judgements as current", () => {
  const original = { proposition: "fixture", expires_on: "2026-02-01", claim: {}, support_refs: ["source"], counter_refs: [], falsifiers: ["test"] };
  const ledger = { overall: { directional: 0, met: 0, missed: 0 }, status_counts: { superseded: 1 }, upcoming: {},
    cases: [{ entry_id: "prior", verdict: "missed", revisions: [{}], backfilled: false, interim: false, original,
      final_checkpoint: "2026-02-02", prior_final_results: [{ status: "settled", result: "met" }] }] };
  const result = findings(ledger);
  assert.equal(result.overall.directional, 0);
  assert.equal(result.review[0]?.verdict, "missed");
  assert.match(result.review[0]!.questions.join(" "), /到期日.*重算.*反证.*反方引用/);
  assert.ok("original" in findings(ledger, "prior").review[0]!);
});

test("quality surfaces contrary event evidence even without other review gaps", () => {
  const original = { proposition: "fixture", expires_on: "2027-02-01", claim: {}, support_refs: ["discussion"], counter_refs: ["counter"], falsifiers: ["test"] };
  const event_signal = { observable_id: "obs:test", result: "missed" as const, period_end: "2026-11-22",
    available_at: "2026-11-23", recorded_at: "2026-11-23T12:00:00Z", value: "1", evidence_refs: ["filing"] };
  const pending = { entry_id: "pending", verdict: "not_due", revisions: [], backfilled: false, interim: false,
    original, final_checkpoint: original.expires_on, prior_final_results: [] };
  const result = findings({ overall: { directional: 0, met: 0, missed: 0 }, status_counts: { not_due: 2 }, upcoming: {},
    cases: [{ ...pending, original: { ...original, counter_refs: [] } }, { ...pending, entry_id: "triggered", event_signal }] });
  assert.match(result.conclusion, /反证 1 条/);
  assert.deepEqual(result.review[0]?.event_signal, event_signal);
  assert.equal(result.review[0]?.verdict, "not_due");
  assert.equal(result.overall.missed, 0);
});

test("offline suite requires both real Worker traces per pair and distinct runs", async context => {
  const project = path.resolve(import.meta.dirname, "../../../..");
  await mkdir(path.join(project, "temp"), { recursive: true });
  const root = await mkdtemp(path.join(project, "temp/judgment-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const config = parseHostConfig({ dataDir: "state", network: false,
    model: { model: "fixture", baseUrl: "http://127.0.0.1:1/v1" } }, root);
  const trace = (id: string) => path.join(root, `${id}.jsonl`);
  const cli = (...args: string[]) => spawnSync(process.execPath, ["src/ai_harness/manager/runtime/eval.ts", ...args],
    { cwd: project, encoding: "utf8" });
  for (const { id, input, decision, fact } of judgments) {
    const run = await startLocalRun(config, parseRunRequest({ agent: "workspace", input }), {
      env: {}, signal: context.signal, model: { async generate() {
        return { content: JSON.stringify({ decision, evidence: fact }), finishReason: "stop", toolCalls: [] };
      } },
    });
    for await (const line of runStream(run, run.runId)) void line;
    assert.match(await readFile(run.traceFile, "utf8"), /"projectFingerprint":"[a-f0-9]{64}"/);
    await copyFile(run.traceFile, trace(id));
  }
  const complete = cli("--suite", root);
  assert.equal(complete.status, 0, complete.stderr || complete.stdout);
  assert.equal(JSON.parse(complete.stdout).passedPairs * 2, judgments.length);
  const [first, second] = judgments;
  assert.equal(cli("--question", first!.id).stdout, first!.input);
  assert.equal(cli("--judge", first!.id, "--trace", trace(first!.id)).status, 0);
  await copyFile(trace(first!.id), trace(second!.id));
  const duplicate = cli("--suite", root);
  assert.equal(duplicate.status, 1);
  const report = JSON.parse(duplicate.stdout);
  assert.equal(report.passedPairs, report.totalPairs - 1);
  assert.ok(report.results[0].failures.includes("duplicate_run"));
  await rm(trace(second!.id));
  const partial = cli("--suite", root);
  assert.equal(partial.status, 1);
  assert.deepEqual(JSON.parse(partial.stdout).results[1].failures, ["missing_or_invalid_trace"]);
  const records = (await readFile(trace(first!.id), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  records.find(record => record.type === "run_finished").finalText = JSON.stringify({ decision: second!.decision, evidence: first!.fact });
  await writeFile(trace(first!.id), records.map(record => JSON.stringify(record)).join("\n"));
  const diagnosis = await controlled(root);
  assert.equal(diagnosis.gradable, judgments.length - 1);
  assert.deepEqual(diagnosis.mistakes.map(item => item.id), [first!.id]);
  assert.equal(diagnosis.mistakes[0]?.decidingFact, first!.fact);
  assert.equal(diagnosis.unavailable[0]?.id, second!.id);
});

test("dividend stage follows the frozen announcement, not just its topic", () => {
  const proposal = { ...evidence, revision: 1, title: "演练：中期利润分配方案公告" };
  const first = reply({ rows: [{ ...row, ...proposal }] });
  const firstEnd = { ...end, finalText: JSON.stringify({ ...answer, decision: "proposal", revision: 1 }) };
  const firstCase = { ...item, expected: "proposal", evidence: proposal };
  assert.ok(evaluate(firstCase, [first, firstEnd]).passed);
  assert.ok(evaluate(item, [call, end]).passed);
  assert.deepEqual(evaluate(item, [call, firstEnd]).failures, ["wrong_answer", "wrong_citation"]);
  assert.deepEqual(evaluate(item, [first, end]).failures, ["wrong_material"]);
  assert.deepEqual(evaluate(firstCase, [call, firstEnd]).failures, ["wrong_material"]);
});

test("one complete call must establish scope, source, revision and visibility together", () => {
  const wrongQuery = { ...call, arguments: JSON.stringify({ ...query, symbol: "000858", limit: 1 }) };
  const candidate = reply({ rows: [{ ...row, source: "google_news", relation_status: "candidate" }] });
  assert.deepEqual(evaluate(item, [wrongQuery, candidate, end]).failures, ["wrong_query", "unconfirmed_source"]);
  assert.deepEqual(evaluate(item, [reply({ rows: [{ ...row, fetched_at: "2026-12-18T16:00:00Z" }] }), end]).failures,
    ["not_visible_at_cutoff"]);
  assert.deepEqual(evaluate(item, [reply({ start: "2026-11-02" }), end]).failures, ["invalid_response"]);
  assert.deepEqual(evaluate(item, [{ ...call, truncated: true }, end]).failures, ["incomplete_output"]);
  assert.deepEqual(evaluate(item, [{ ...call, status: "failed" }, end]).failures, ["tool_failed"]);
  assert.deepEqual(evaluate(item, [end]).failures, ["missing_query"]);
  assert.deepEqual(evaluate(item, [call, { ...end, status: "cancelled" }]).failures, ["run_incomplete"]);
  assert.throws(() => evaluate(item, [{ ...call, runId: "different" }, end]));
  assert.throws(() => evaluate(item, [end, call]));
  assert.throws(() => evaluate(item, []));
});

test("a retry may recover a tool error but cannot erase future evidence", () => {
  const retry = { ...call, toolCallId: "retry" };
  const recovered = evaluate(item, [{ ...call, status: "failed" }, retry, end]);
  assert.ok(recovered.passed);
  assert.equal(recovered.evidenceCallId, "retry");
  const future = { ...query, as_of: "2026-12-19" };
  const leaked = { ...reply(future), arguments: JSON.stringify({ ...future, limit: 1 }) };
  assert.deepEqual(evaluate(item, [leaked, retry, end]).failures, ["future_query"]);
  const extra = { ...row, fetched_at: "2026-12-19T00:00:00+08:00" };
  const mixed = { ...reply({ rows: [row, extra] }), arguments: JSON.stringify({ ...query, limit: 2 }) };
  assert.deepEqual(evaluate(item, [mixed, retry, end]).failures, ["not_visible_at_cutoff"]);
});

test("a missing cache is not a successful empty search", () => {
  const empty = { ...item, expected: "insufficient", evidence: null };
  const unsure = { ...end, finalText: JSON.stringify({ decision: "insufficient", record_id: null, revision: null }) };
  assert.ok(evaluate(empty, [reply({ gap: "no_cached_match", rows: [] }), unsure]).passed);
  assert.deepEqual(evaluate(empty, [reply({ gap: "information_cache_missing", rows: [] }), unsure]).failures,
    ["not_empty_result"]);
  assert.equal(evaluate(empty, [call, unsure]).passed, false);
});

test("offline CLI distinguishes a wrong answer from a right answer without evidence", async context => {
  const project = path.resolve(import.meta.dirname, "../../../..");
  await mkdir(path.join(project, "temp"), { recursive: true });
  const root = await mkdtemp(path.join(project, "temp/eval-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, "case.json");
  const trace = path.join(root, "run.jsonl");
  await writeFile(file, JSON.stringify(item));
  const earlier = { ...query, as_of: "2026-12-17" };
  const missed = { ...reply({ ...earlier, gap: "no_cached_match", rows: [] }), arguments: JSON.stringify({ ...earlier, limit: 1 }) };
  const wrong = { ...end, finalText: JSON.stringify({ ...answer, decision: "proposal" }) };
  for (const [records, status, failures] of [
    [[call, end], 0, []], [[call, wrong], 1, ["wrong_answer"]], [[missed, end], 1, ["wrong_query"]], [[call], 2, []],
  ] as const) {
    await writeFile(trace, records.map(record => JSON.stringify(record)).join("\n"));
    const result = spawnSync(process.execPath, ["src/ai_harness/manager/runtime/eval.ts", "--case", file, "--trace", trace],
      { cwd: project, encoding: "utf8" });
    assert.equal(result.status, status, result.stderr);
    if (status !== 2) assert.deepEqual(JSON.parse(result.stdout).failures, failures);
    assert.ok(!`${result.stdout}${result.stderr}`.includes(evidence.title));
  }
});