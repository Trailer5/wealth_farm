import { ChevronLeft, ChevronRight, ClipboardList, FileText, GitCommitHorizontal, Inbox, ListChecks, Search, TriangleAlert } from "lucide-react";
import Link from "next/link";
import ReactMarkdown from "react-markdown";
import { REPORT_STATUSES, REVIEW_VERSION, type ReportDetail, type ReportStatus } from "../../../ai_harness/manager/review_contract/protocol.ts";
import { fixtureProvider, reviewReader, type Scenario } from "../lib/provider.ts";
import { DecisionPreview } from "./decision-preview.tsx";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const statusLabels: Record<ReportStatus, string> = { "awaiting-review": "待审", "for-info": "知会", reviewed: "已记录审阅", acknowledged: "已处理", closed: "已关闭", discarded: "已弃用" };
const reasons: Record<string, string> = { no_audit: "没有审计记录", no_deliverable: "没有代码交付", not_locked: "没有锁定已复核的提交" };
const PAGE_SIZE = 20;

function Markdown({ children }: { children: string }) {
  return <ReactMarkdown skipHtml disallowedElements={["a", "img"]} unwrapDisallowed>{children}</ReactMarkdown>;
}

function Report({ report }: { report: ReportDetail }) {
  return <>
    <header className="report-header">
      <div className="report-meta"><span className={`status ${report.status === "awaiting-review" ? "pending" : ""}`}>{statusLabels[report.status]}</span>
        <span>{report.id}</span><time dateTime={report.updated}>{report.updated.slice(0, 10)}</time></div>
      <h1>{report.title}</h1>
    </header>
    <div className="report-content">
      <section className="primary-report" aria-label="决定与报告正文">
        <div className="section-heading"><ListChecks aria-hidden size={18} /><h2>需要你决定</h2><span>{report.pendingDecisions} 项待决定</span></div>
        {!report.decisions.length && <p className="muted">这份报告没有决定项。</p>}
        {report.decisions.map((decision) => <DecisionPreview key={`${report.id}/${decision.id}`} decision={decision}>
          <div className="prose"><Markdown>{[decision.detail, decision.proposal].filter(Boolean).join("\n\n")}</Markdown></div>
        </DecisionPreview>)}
        <details className="report-body" open><summary><FileText aria-hidden size={17} />报告正文</summary>
          <div className="prose"><Markdown>{report.body}</Markdown></div>
        </details>
      </section>
      <aside className="references" aria-label="证据与任务">
        <section><div className="section-heading"><GitCommitHorizontal aria-hidden size={18} /><h2>复核证据</h2></div>
          {!report.evidence.length && <p className="muted">没有复核证据。</p>}
          {report.evidence.map((evidence, index) => <div className="reference" key={`${evidence.decisionId}/${index}`}>
            <div className="reference-heading"><span className="decision-id">{evidence.decisionId}</span><strong>{evidence.reference}</strong></div>
            {evidence.commit ? <code aria-label="锁定提交">{evidence.commit}</code> : <p className="muted">{reasons[evidence.reason ?? ""] ?? "证据不可用"}</p>}
            {evidence.reviewTask && <p className="muted">复核任务 · {evidence.reviewTask}</p>}
            {evidence.files.map((file) => <p className="muted" key={file}>{file}</p>)}
          </div>)}
        </section>
        <section><div className="section-heading"><ClipboardList aria-hidden size={18} /><h2>相关任务</h2></div>
          {!report.tasks.length && <p className="muted">没有关联任务。</p>}
          {report.tasks.map((task) => <div className="reference" key={task.id}>
            <strong>{task.title}</strong><p className="muted">{task.id}{task.note ? ` · ${task.note}` : ""}</p>
          </div>)}
        </section>
      </aside>
    </div>
  </>;
}

type Params = Record<string, string | string[] | undefined>;

export default async function Page({ searchParams }: { searchParams: Promise<Params> }) {
  const { scenario: rawScenario, status: rawStatus, q, offset: rawOffset, report: selected } = await searchParams;
  const scenario: Scenario = rawScenario === "empty" || rawScenario === "error" ? rawScenario : "sample";
  const status = rawStatus ?? "awaiting-review";
  const offset = typeof rawOffset === "string" && /^\d{1,3}$/.test(rawOffset) ? Number(rawOffset) : rawOffset === undefined ? 0 : -1;
  const reader = reviewReader(fixtureProvider(scenario));
  const list = await reader.list({ version: REVIEW_VERSION, op: "listReports", ...(status === "all" ? {} : { status }), query: q, limit: PAGE_SIZE, offset });
  const currentId = selected ?? (list.ok ? list.data.reports[0]?.id : undefined);
  const detail = list.ok && currentId ? await reader.get({ version: REVIEW_VERSION, op: "getReport", id: currentId }) : undefined;
  const link = (report?: string, nextOffset = offset) => {
    const params = new URLSearchParams();
    if (scenario !== "sample") params.set("scenario", scenario);
    if (typeof status === "string") params.set("status", status);
    if (typeof q === "string" && q) params.set("q", q);
    if (nextOffset > 0) params.set("offset", String(nextOffset));
    if (report) params.set("report", report);
    return `/?${params}`;
  };
  return <>
    <header className="topbar"><div className="top-inner">
      <Link href="/" className="product"><span className="brand"><ClipboardList size={21} aria-hidden /></span>
        <span><strong>Manager</strong><small>Wealth Farm</small></span></Link>
      <nav className="scenarios" aria-label="合成场景">
        {([["sample", "审阅样例"], ["empty", "空队列"], ["error", "读取故障"]] as const).map(([value, label]) =>
          <Link key={value} href={value === "sample" ? "/" : `/?scenario=${value}`} aria-current={scenario === value ? "page" : undefined}>{label}</Link>)}
      </nav>
      <span className="mode"><span />合成数据 · 只读</span>
    </div></header>
    <main className="workspace">
      <aside className="inbox" aria-label="报告列表">
        <div className="list-heading"><Inbox size={20} aria-hidden /><h2>审阅收件箱</h2>{list.ok && <span className="list-count">{list.data.reports.length}</span>}</div>
        <form key={JSON.stringify([scenario, status, q])} action="/" method="get" className="filters" role="search">
          {scenario !== "sample" && <input type="hidden" name="scenario" value={scenario} />}
          <label className="search-box"><span className="sr-only">搜索报告</span><input type="search" name="q" maxLength={120} defaultValue={typeof q === "string" ? q : ""} placeholder="搜索标题、正文或决定" /></label>
          <label><span className="sr-only">报告状态</span><select name="status" defaultValue={typeof status === "string" ? status : "awaiting-review"}>
            <option value="all">全部状态</option>{REPORT_STATUSES.map((value) => <option key={value} value={value}>{statusLabels[value]}</option>)}
          </select></label>
          <button type="submit" className="icon-button" title="搜索" aria-label="搜索"><Search size={16} aria-hidden /></button>
        </form>
        <div className="reports">
          {!list.ok ? <p className="list-state error" role="alert">{list.error.message}</p> : !list.data.reports.length ?
            <p className="list-state">没有匹配的报告。</p> : list.data.reports.map((report) =>
              <Link key={report.id} href={link(report.id)} className="report-link" aria-current={currentId === report.id ? "true" : undefined}>
                <span className="row-title">{report.title}</span><ChevronRight size={16} aria-hidden />
                <span className="row-meta">{statusLabels[report.status]} · {report.pendingDecisions} 项待决定</span><time dateTime={report.updated}>{report.updated.slice(0, 10)}</time>
              </Link>)}
        </div>
        {list.ok && (offset > 0 || list.data.nextOffset !== null) && <nav className="pagination" aria-label="报告翻页">
          {offset > 0 && <Link className="icon-button" aria-label="上一页" title="上一页" href={link(undefined, Math.max(0, offset - PAGE_SIZE))}><ChevronLeft size={16} /></Link>}
          <span>第 {Math.floor(offset / PAGE_SIZE) + 1} 页</span>
          {list.data.nextOffset !== null && <Link className="icon-button" aria-label="下一页" title="下一页" href={link(undefined, list.data.nextOffset)}><ChevronRight size={16} /></Link>}
        </nav>}
      </aside>
      <section className="detail" aria-label="报告详情">
        {detail?.ok ? <Report report={detail.data} /> : <div className="empty-detail">
          {!list.ok || detail?.ok === false ? <><TriangleAlert aria-hidden size={30} /><h1>报告不可用</h1>
            {detail?.ok === false && <p role="alert">{detail.error.message}</p>}<Link href="/">返回审阅样例</Link></> :
            <><Inbox aria-hidden size={30} /><h1>没有可审阅的报告</h1></>}
        </div>}
      </section>
    </main>
  </>;
}