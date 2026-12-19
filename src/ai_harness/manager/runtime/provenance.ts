import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { ManagerStore } from "../../../../agent_loop/src/index.ts";
import { FORMAL_CONFIG, PROJECT_ROOT, readHostConfig } from "./config.ts";
import { dispatchTraces } from "./history.ts";

type Selection = { user: string; report: string; task?: string; run?: string; write?: boolean };
type Judgement = { entryId: string; kind: string; digest: string; symbol: string; asOf: string; recordedAt: string; outcome: unknown };
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

function ledger(database: string, selection: Selection): Judgement[] {
  const output = execFileSync(join(PROJECT_ROOT, ".venv/bin/python"), ["-B", "-m", "src.ai_harness.manager.report_provenance"], {
    cwd: PROJECT_ROOT, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
    input: JSON.stringify({ database, user: selection.user, report: selection.report }),
  });
  return JSON.parse(output);
}

function inspectTrace(text: string, traceId: string, task: string, run: string, entries: Judgement[]) {
  const records = text.trimEnd().split("\n").map(line => JSON.parse(line));
  const request = records[0];
  if (request.type !== "request" || request.origin !== "manager" || request.managerTaskId !== task ||
      request.managerRunId !== run || request.runId !== traceId) throw new Error("dispatch_mismatch");
  const events = records.filter(event => event.runId === traceId);
  const started = events.filter(event => event.type === "run_started");
  const ends = events.filter(event => event.type === "run_finished");
  const end = ends[0];
  const start = started[0];
  if (started.length !== 1 || ends.length !== 1 || end.status !== "completed" || events.at(-1) !== end ||
      !entries.every(entry => Date.parse(end.at) <= Date.parse(entry.recordedAt))) throw new Error("invalid_run_timing");
  const models = new Set(events.filter(event => event.type === "model_call" && event.purpose === "turn").map(event => event.model));
  const [model] = models;
  if (models.size !== 1 || typeof model !== "string" || !model || !start.roleFingerprint || !start.configFingerprint) {
    throw new Error("incomplete_model_identity");
  }
  const evidence = [];
  for (const event of events) {
    if (event.type !== "tool_call" || event.name !== "read_local_research" || event.status !== "succeeded" ||
        event.truncated !== false || typeof event.toolCallId !== "string" || !event.toolCallId) continue;
    const query = JSON.parse(event.arguments);
    const result = JSON.parse(event.output);
    if (entries.some(entry => query.as_of > entry.asOf || result.as_of > entry.asOf)) throw new Error("future_query");
    if (!entries.every(entry => entry.symbol === query.symbol) ||
        result.local_only !== true || result.symbol !== query.symbol || result.as_of !== query.as_of ||
        result.kind !== query.kind || result.gap || !/^\d{4}-\d\d-\d\d$/.test(query.as_of) ||
        !(Date.parse(start.at) <= Date.parse(event.at) && Date.parse(event.at) <= Date.parse(end.at))) continue;
    if (query.kind === "run-recipe" ? !result.recipe :
      !["prices", "events", "financials"].includes(query.kind) || query.start !== result.start ||
      !Array.isArray(result.rows) || !result.rows.length) continue;
    evidence.push({ call: event.toolCallId, kind: query.kind, asOf: query.as_of, at: event.at,
      queryDigest: digest(event.arguments), resultDigest: digest(event.output) });
  }
  if (!evidence.length) throw new Error("no_matching_evidence");
  return { traceId, traceDigest: digest(text), model, agentVersion: start.agentVersion,
    roleFingerprint: start.roleFingerprint, configFingerprint: start.configFingerprint,
    projectFingerprint: events.find(event => event.type === "project_instructions")?.projectFingerprint ?? null,
    inputDigest: digest(request.input), evidence };
}

export async function provenance(dataDir: string, database: string, selection: Selection) {
  const { user, report, task, run, write } = selection;
  if (!user.trim() || !report.trim() || (task === undefined) !== (run === undefined) || (write && !task)) {
    throw new Error("invalid_selection");
  }
  const entries = ledger(database, selection);
  const identities = entries.map(({ outcome, ...entry }) => entry);
  const outcomes = entries.map(({ entryId, outcome }) => ({ entryId, outcome }));
  const directory = join(dataDir, "provenance");
  const file = join(directory, `${digest(JSON.stringify([user, report]))}.json`);
  const saved = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (task === undefined || run === undefined) {
    if (!saved) return { status: "unlinked", entries: identities, outcomes };
    const receipt = JSON.parse(saved);
    if (JSON.stringify(receipt.entries) !== JSON.stringify(identities)) throw new Error("ledger_changed");
    if (!/^[\w-]+$/.test(receipt.traceId)) throw new Error("invalid_trace_id");
    const original = await readFile(join(dataDir, "runs", `${receipt.traceId}.jsonl`), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    const status = original === undefined ? "trace_missing" : digest(original) === receipt.traceDigest ? "linked" : "trace_changed";
    return { status, receipt, outcomes };
  }
  if (!/^T-\d{4,20}$/.test(task) || !/^[\w-]+$/.test(run)) throw new Error("invalid_selection");
  const root = join(dataDir, "manager");
  await stat(join(root, "manager.sqlite"));
  const stored = await new ManagerStore(root).readTask(task);
  const attempt = stored?.runs.find(item => item.runId === run);
  if (!stored || attempt?.outcome !== "completed" || attempt.status !== "completed") throw new Error("incomplete_dispatch");
  const traceId = (await dispatchTraces(dataDir)).get(`${task}/${run}`);
  if (!traceId) throw new Error("missing_or_ambiguous_trace");
  const text = await readFile(join(dataDir, "runs", `${traceId}.jsonl`), "utf8");
  const receipt = { task, run, revision: attempt.revision, agent: stored.agent,
    ...inspectTrace(text, traceId, task, run, entries), entries: identities };
  const encoded = JSON.stringify(receipt);
  if (saved !== undefined && saved !== encoded) throw new Error("conflicting_receipt");
  if (write && !saved) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = join(directory, randomUUID());
    await writeFile(temporary, encoded, { flag: "wx", mode: 0o600 });
    try { await link(temporary, file); } finally { await unlink(temporary); }
  }
  return { status: saved || write ? "linked" : "preview", receipt, outcomes };
}

async function main() {
  const { values } = parseArgs({ options: { "user-id": { type: "string" }, report: { type: "string" },
    task: { type: "string" }, run: { type: "string" }, write: { type: "boolean" }, help: { type: "boolean" } } });
  if (values.help) return console.log(`核对正式报告的判断、Manager 工作来源和最新固定末次结算。
./manager.sh provenance --user-id USER --report REPORT [--task T-0001 --run 派发号 [--write]]
省略任务和派发号查看已有记录。用 history --models --details 查派发号 runId，不用 traceId。
指定任务先预览，核对原始报告和证据后加 --write 确认本地关联。该操作不发布、不改账。`);
  const config = await readHostConfig(FORMAL_CONFIG);
  const result = await provenance(config.dataDir, join(PROJECT_ROOT, "data/database/wealth_farm.sqlite3"),
    { user: values["user-id"] ?? "", report: values.report ?? "", task: values.task, run: values.run, write: values.write });
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message :
      "无法复核，请检查参数、用户、正式报告、主数据和运行记录。用 ./manager.sh provenance --help 查看用法。");
    process.exitCode = 2;
  });
}