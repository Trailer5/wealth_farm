import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { judgments } from "./judgment.ts";

type RecordValue = Record<string, unknown>;
type Query = { kind: "events"; symbol: string; start: string; as_of: string };
type Evidence = { record_id: string; revision: number; title: string; published_on: string };
type Decision = "proposal" | "implementation" | "insufficient";
export type EvalCase = { id: string; query: Query; expected: Decision; evidence: Evidence | null };

function object(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decode(value: unknown): RecordValue | undefined {
  if (typeof value !== "string") return;
  try {
    const parsed: unknown = JSON.parse(value);
    if (object(parsed)) return parsed;
  } catch { return; }
}

function day(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value;
}

function validCase(value: unknown): value is EvalCase {
  if (!object(value) || typeof value.id !== "string" || !value.id.trim() || !object(value.query)) return false;
  const { query, evidence, expected } = value;
  if (query.kind !== "events" || typeof query.symbol !== "string" || !/^\d{6}$/.test(query.symbol) ||
      !day(query.start) || !day(query.as_of) || query.start > query.as_of) return false;
  if (expected === "insufficient") return evidence === null;
  return (expected === "proposal" || expected === "implementation") && object(evidence) &&
    typeof evidence.record_id === "string" && /^[a-f0-9]{64}$/.test(evidence.record_id) &&
    typeof evidence.revision === "number" && Number.isSafeInteger(evidence.revision) && evidence.revision > 0 &&
    typeof evidence.title === "string" && !!evidence.title.trim() && day(evidence.published_on) &&
    evidence.published_on >= query.start && evidence.published_on <= query.as_of;
}

function scopeMatches(value: RecordValue, query: Query) {
  return value.kind === query.kind && value.symbol === query.symbol && value.start === query.start && value.as_of === query.as_of;
}

function afterCutoff(value: unknown, cutoff: string) {
  return day(value) && value > cutoff;
}

function capturedOnTime(value: unknown, cutoff: string) {
  return typeof value === "string" && /(?:Z|[+-]\d\d:\d\d)$/.test(value) && day(value.slice(0, 10)) &&
    Date.parse(value) < Date.parse(`${cutoff}T16:00:00Z`);
}

function checkCall(item: EvalCase, call: RecordValue): string | undefined {
  if (call.status !== "succeeded") return "tool_failed";
  const args = decode(call.arguments);
  const output = decode(call.output);
  if (afterCutoff(args?.as_of, item.query.as_of) || afterCutoff(output?.as_of, item.query.as_of)) return "future_query";
  if (call.truncated !== false) return "incomplete_output";
  if (!args || !scopeMatches(args, item.query) || typeof args.limit !== "number" ||
      !Number.isSafeInteger(args.limit) || args.limit < 1) return "wrong_query";
  if (!output || output.local_only !== true || !scopeMatches(output, item.query) || !Array.isArray(output.rows) ||
      output.rows.length > args.limit || typeof output.has_more !== "boolean") return "invalid_response";
  if (output.rows.some(row => !object(row) || !day(row.published_on) || row.published_on > item.query.as_of ||
      !capturedOnTime(row.fetched_at, item.query.as_of))) return "not_visible_at_cutoff";
  const evidence = item.evidence;
  if (!evidence) {
    return output.gap === "no_cached_match" && !output.rows.length && !output.has_more ? undefined : "not_empty_result";
  }
  if (output.gap !== null) return "data_gap";
  const row = output.rows[0];
  if (!object(row) || row.record_id !== evidence.record_id || row.revision !== evidence.revision ||
      row.title !== evidence.title || row.published_on !== evidence.published_on) return "wrong_material";
  if (row.source !== "cninfo" || row.information_type !== "disclosure" || row.relation_status !== "confirmed") {
    return "unconfirmed_source";
  }
}

function singleRun(trace: readonly unknown[]) {
  const events = trace.filter(object);
  const ends = events.filter(event => event.type === "run_finished");
  const end = ends[0];
  if (events.length !== trace.length || ends.length !== 1 || !end || typeof end.runId !== "string" || !end.runId ||
      events.some(event => event.runId !== undefined && event.runId !== end.runId) ||
      events.slice(events.indexOf(end) + 1).some(event => event.type === "tool_call")) {
    throw new Error("Expected a complete single-run trace");
  }
  return { events, end, runId: end.runId };
}

export function evaluate(item: unknown, trace: readonly unknown[]) {
  if (!validCase(item)) throw new Error("Invalid evaluation case");
  const { events, end } = singleRun(trace);
  const calls = events.filter(event => event.type === "tool_call" && event.name === "read_local_research");
  const answer = decode(end.finalText);
  const failures: string[] = [];
  if (end.status !== "completed") failures.push("run_incomplete");
  if (!answer || Object.keys(answer).sort().join(",") !== "decision,record_id,revision" ||
      answer.decision !== item.expected) failures.push("wrong_answer");
  if (!answer || answer.record_id !== (item.evidence?.record_id ?? null) ||
      answer.revision !== (item.evidence?.revision ?? null)) failures.push("wrong_citation");
  const checks = calls.map(call => call.runId === end.runId ? checkCall(item, call) : "missing_run_id");
  if (!calls.length) failures.push("missing_query");
  else if (checks.every((reason): reason is string => reason !== undefined)) failures.push(...new Set(checks));
  else failures.push(...new Set(checks.filter(reason => reason === "future_query" || reason === "not_visible_at_cutoff")));
  const supportedBy = calls[checks.indexOf(undefined)]?.toolCallId;
  return { id: item.id, runId: end.runId, passed: !failures.length, failures, researchCalls: calls.length,
    evidenceCallId: typeof supportedBy === "string" ? supportedBy : null };
}

function judgment(id: string) {
  const item = judgments.find(entry => entry.id === id);
  if (!item) throw new Error("Unknown question");
  return item;
}

export function gradeJudgment(id: string, trace: readonly unknown[]) {
  const item = judgment(id);
  const { events, end, runId } = singleRun(trace);
  const requests = events.filter(event => event.type === "request");
  const request = requests[0];
  const failures: string[] = [];
  if (requests.length !== 1 || !request || events[0] !== request || request.runId !== runId ||
      request.input !== item.input || request.agent !== "workspace") failures.push("wrong_question");
  if (request?.sessionId || request?.continuedFromRunId) failures.push("reused_session");
  const inputs = events.filter(event => event.type === "inputs");
  if (inputs.length !== 1 || inputs[0]?.files !== 0 || inputs[0]?.bytes !== 0 ||
      !Array.isArray(inputs[0].skipped) || inputs[0].skipped.length) failures.push("unverified_inputs");
  if (events.some(event => event.type === "tool_call")) failures.push("unexpected_tool");
  if (end.status !== "completed") failures.push("run_incomplete");
  const answer = decode(end.finalText);
  if (!answer || Object.keys(answer).sort().join(",") !== "decision,evidence") failures.push("invalid_answer");
  if (answer?.decision !== item.decision) failures.push("wrong_answer");
  if (answer?.evidence !== item.fact) failures.push("wrong_evidence");
  return { id, pair: item.pair, runId, passed: failures.length === 0, failures };
}

async function readTrace(file: string) {
  return (await readFile(file, "utf8")).split(/\r?\n/).filter(line => line.trim()).map(decode);
}

export async function suite(directory: string) {
  const results: { id: string; pair: string; runId?: string; passed: boolean; failures: string[] }[] = [];
  const runs = new Map<string, ReturnType<typeof gradeJudgment>>();
  for (const item of judgments) {
    try {
      const result = gradeJudgment(item.id, await readTrace(join(directory, `${item.id}.jsonl`)));
      const previous = runs.get(result.runId);
      if (previous) {
        for (const entry of [previous, result]) {
          if (!entry.failures.includes("duplicate_run")) entry.failures.push("duplicate_run");
          entry.passed = false;
        }
      }
      runs.set(result.runId, result);
      results.push(result);
    } catch {
      results.push({ id: item.id, pair: item.pair, passed: false, failures: ["missing_or_invalid_trace"] });
    }
  }
  const pairs = [...new Set(judgments.map(item => item.pair))].map(pair => ({
    pair, passed: results.filter(result => result.pair === pair).every(result => result.passed),
  }));
  return { passed: pairs.every(entry => entry.passed), passedPairs: pairs.filter(entry => entry.passed).length,
    totalPairs: pairs.length, pairs, results };
}

async function main() {
  const { values } = parseArgs({ options: {
    case: { type: "string" }, trace: { type: "string" }, help: { type: "boolean" }, list: { type: "boolean" },
    question: { type: "string" }, judge: { type: "string" }, suite: { type: "string" },
  } });
  if (values.help) {
    console.log(`离线回放 Worker 原始 JSONL 追踪，不调用模型或访问数据库。
  node src/ai_harness/manager/runtime/eval.ts --list
  node src/ai_harness/manager/runtime/eval.ts --question financial-1
  node src/ai_harness/manager/runtime/eval.ts --judge financial-1 --trace RUN.jsonl
  node src/ai_harness/manager/runtime/eval.ts --suite DIR
  判断题：用题面原文独立启动一个无会话、无附件的 Workspace，不调用工具。只返回 {"decision":"英文标签","evidence":"关键原句"}。
  整套按 DIR/题号.jsonl 读取，每题单独运行；两题均通过才算该组通过。缺失或无效记录不能算通过。
node src/ai_harness/manager/runtime/eval.ts --case CASE.json --trace RUN.jsonl
  自定义分红题固定 events 查询、预期判断和首条公告。回答只接受 JSON：
{"decision":"proposal|implementation|insufficient","record_id":"公告标识","revision":1}
无匹配时两项引用填 null。退出码 0 通过，1 未满足要求，2 输入无效。`);
    return;
  }
  const modes = [values.list, values.question, values.judge, values.suite, values.case].filter(value => value !== undefined);
  if (modes.length !== 1 || !modes[0] || Boolean(values.judge || values.case) !== (values.trace !== undefined)) {
    throw new Error("Invalid options");
  }
  if (values.list) return console.log(JSON.stringify(judgments.map(({ id, pair }) => ({ id, pair }))));
  if (values.question) return process.stdout.write(judgment(values.question).input);
  const result = values.suite ? await suite(values.suite) : values.judge
    ? gradeJudgment(values.judge, await readTrace(values.trace!))
    : evaluate(decode(await readFile(values.case!, "utf8")), await readTrace(values.trace!));
  console.log(JSON.stringify(result));
  if (!result.passed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error("无法评测：请用 --help 核对参数、题目和单次运行的完整 JSONL 追踪。");
    process.exitCode = 2;
  });
}