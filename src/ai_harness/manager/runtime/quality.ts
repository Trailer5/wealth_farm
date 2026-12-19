import { spawn } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { FORMAL_CONFIG, PROJECT_ROOT, readHostConfig } from "./config.ts";
import { suite } from "./eval.ts";
import { history } from "./history.ts";
import { judgments } from "./judgment.ts";

type View = {
  entry_id: string; verdict: string; backfilled: boolean; revisions: unknown[]; interim: boolean;
  final_checkpoint: string | null;
  event_signal?: { observable_id: string; result: "met" | "missed"; period_end: string; available_at: string;
    recorded_at: string; value: string; evidence_refs: string[] };
  original: { proposition: string; claim: unknown; expires_on: string; support_refs: string[]; counter_refs: string[]; falsifiers: string[] };
  prior_final_results: { result: string; status: string }[];
};
type Ledger = { cases: View[]; overall: { directional: number; met: number; missed: number };
  status_counts: Record<string, number>; upcoming: Record<string, number> };

async function readLedger(date: string): Promise<Ledger> {
  const child = spawn(join(PROJECT_ROOT, ".venv/bin/python"), ["-B", "-m", "src.research_orchestration.cli",
    "ledger", "--verify-on", date, "--explain"], { cwd: PROJECT_ROOT, stdio: ["ignore", "pipe", "ignore"] });
  const chunks: Buffer[] = [];
  child.stdout.on("data", chunk => chunks.push(chunk));
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  if (code !== 0) throw new Error("账本读取失败，请核对日期和本机 ledger --verify-on。");
  return JSON.parse(Buffer.concat(chunks).toString());
}

export function findings(ledger: Ledger, entry?: string) {
  const cases = ledger.cases.filter(item => !entry || item.entry_id === entry);
  if (entry && !cases.length) throw new Error("未找到该日期可见的系统观点。");
  const review = cases.flatMap(item => {
    const { original, verdict } = item;
    const questions = [];
    if (item.event_signal) {
      questions.push(item.event_signal.result === "missed"
        ? "事件观测已反驳原指标判断。核对事件定义与原命题是否一致，追查哪些后续结论依赖已失效的前提。"
        : "事件观测已满足指标。核对原命题和实际发生路径，结果吻合不代表原因正确。");
    }
    if (item.final_checkpoint && item.final_checkpoint !== original.expires_on) {
      questions.push(`观点到期日 ${original.expires_on} 与最终检查点 ${item.final_checkpoint} 不一致，核对两日实际使用的观测值。`);
    }
    if (item.prior_final_results.some(prior => prior.status === "settled" && prior.result !== verdict)) {
      questions.push("重算改变了结果。先比较两次观测的数据版本和口径，再判断是否需要改观点。");
    }
    if (verdict === "missed") questions.push("实际值与原先的阈值或基准差在哪里？哪项原始假设受到反证？");
    if (verdict === "missing_final" || verdict === "data_insufficient") questions.push("核对最终检查点的数据覆盖和结算记录，暂不计分。");
    if (verdict === "not_settleable" || !original.claim) questions.push("这条结论能否明确观测对象、期限和比较标准？");
    if (!original.support_refs?.length) questions.push("哪个可回查的事实支持原判断？");
    if (!original.counter_refs?.length) questions.push("未记录反方引用。最强的相反解释是什么，什么事实能区分两种解释？");
    if (!original.falsifiers?.length) questions.push("出现什么可观察事实时应改变判断？");
    if (item.interim && !item.event_signal) questions.push("中途观测是否触及原证伪条件？它不能替代最终结果。");
    if (!entry && !questions.length && !item.revisions.length) return [];
    const summary = { entry_id: item.entry_id, proposition: original.proposition, verdict, final_checkpoint: item.final_checkpoint,
      backfilled: item.backfilled, revised: item.revisions.length > 0,
      ...(item.event_signal && { event_signal: item.event_signal, support_refs: original.support_refs }) };
    return [{ ...(entry ? item : summary), questions }];
  });
  const priority = (item: typeof review[number]) => item.event_signal?.result === "missed" ? 3
    : item.verdict === "missed" ? 2 : item.event_signal ? 1 : 0;
  review.sort((left, right) => priority(right) - priority(left));
  const signals = review.filter(item => item.event_signal);
  const contradicted = signals.filter(item => item.event_signal?.result === "missed").length;
  const alerts = signals.length ? `事件指标已有反证 ${contradicted} 条、已满足 ${signals.length - contradicted} 条，未计入最终结果。` : "";
  return {
    conclusion: alerts + (ledger.overall.directional ? `最终可判定 ${ledger.overall.directional} 条，命中 ${ledger.overall.met} 条，未命中 ${ledger.overall.missed} 条。`
      : "目前没有可判定的最终样本，不能评价判断准确性。"),
    overall: ledger.overall, statusCounts: ledger.status_counts, upcoming: ledger.upcoming,
    review, scope: "统计仅含当前有效的前向系统观点。修订前版本和补录只供回查，不计分。命中不证明推理正确。",
    ...(!entry && { inspect: "./manager.sh quality --entry 观点条目编号 --as-of 复盘日期" }),
  };
}

export async function controlled(directory: string) {
  const { results, totalPairs, passedPairs } = await suite(directory);
  const unavailable = results.filter(result => result.failures.some(reason => !["wrong_answer", "wrong_evidence"].includes(reason)));
  const mistakes = results.filter(result => !result.passed && !unavailable.includes(result)).map(result => {
    const expected = judgments.find(item => item.id === result.id)!;
    return { ...result, expected: expected.decision, decidingFact: expected.fact };
  });
  return { totalPairs, passedPairs, questions: results.length, gradable: results.length - unavailable.length,
    mistakes, unavailable, scope: "只反映指定追踪在固定题上的表现；缺失、格式或运行异常不作判断错误归因。" };
}

async function operations() {
  const config = await readHostConfig(FORMAL_CONFIG);
  const result = await history(config.dataDir);
  const window = result.windows[0];
  if (!window) return { gap: result.gap };
  const { tasks, terminal, accepted, runs, retries, retryAfter, missingFinal } = window;
  return { tasks, terminal, accepted, runs, retries, retryAfter, missingFinal,
    scope: "当前全量运行历史，仅排查交付与运行问题；验收不代表观点正确。" };
}

async function main() {
  const { values } = parseArgs({ options: { "as-of": { type: "string" }, entry: { type: "string" },
    suite: { type: "string" }, help: { type: "boolean" } } });
  if (values.help) return console.log(`只读复盘系统观点，优先查看事件反证、未命中、重算变化、修订与证据缺口。不调用模型。
./manager.sh quality [--as-of YYYY-MM-DD] [--suite 追踪目录]
./manager.sh quality --entry 观点条目编号
--as-of 仅限定观点账本的上海日期，默认今天。--entry 聚焦一条观点，统计仍为全体。
--suite 复用已有固定题追踪。Manager 历史为当前状态，三者不合成总分。`);
  const date = values["as-of"] ?? new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(new Date());
  const research = findings(await readLedger(date), values.entry);
  const fixedCases = values.suite ? await controlled(values.suite) : { gap: "suite_not_supplied" };
  const manager = await operations().catch(() => ({ gap: "history_unavailable" }));
  console.log(JSON.stringify({ asOf: date, research, fixedCases, manager }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : "复盘失败，请检查输入。");
    process.exitCode = 2;
  });
}