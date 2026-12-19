"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { BellRing, ChevronLeft, ChevronRight, ClipboardList, FileText, GitCommitHorizontal, Inbox, ListChecks, Play, RefreshCw, Search, Square, TriangleAlert } from "lucide-react";
import ReactMarkdown from "react-markdown";
import { REPORT_STATUSES, REVIEW_CHOICES, type Evidence, type ManagerOverview, type ReportDetail, type ReportList, type ReportStatus, type ReviewDiff, type WorkerDetail } from "../../../ai_harness/manager/review_contract/protocol.ts";
import { send } from "../lib/console.ts";
import { DecisionPreview } from "./decision-preview.tsx";

const states = { running: "运行中", waiting: "等待中", paused: "暂停", starting: "启动中", stopping: "停止中", stopped: "已停止", failed: "启动失败", unavailable: "不可用" };

const statusLabels: Record<ReportStatus, string> = { "awaiting-review": "待审", "for-info": "知会", reviewed: "已记录审阅", acknowledged: "已处理", closed: "已关闭", discarded: "已弃用" };
const reasons: Record<string, string> = { no_audit: "没有审计记录", no_deliverable: "没有代码交付", not_locked: "没有锁定已复核的提交" };
const PAGE_SIZE = 20;

function Markdown({ children }: { children: string }) {
  return <ReactMarkdown skipHtml disallowedElements={["a", "img"]} unwrapDisallowed>{children}</ReactMarkdown>;
}

function Report({ report, saved }: { report: ReportDetail; saved: (report: ReportDetail) => void }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [inspect, setInspect] = useState<WorkerDetail | ReviewDiff | string>("");
  const dialog = useRef<HTMLDialogElement>(null);
  const dirty = useRef(false);
  const writable = report.reviewWritable && ["awaiting-review", "for-info"].includes(report.status);
  useEffect(() => {
    function guard(event: BeforeUnloadEvent) { if (dirty.current) event.preventDefault(); }
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, []);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!writable || saving) return;
    const data = new FormData(event.currentTarget);
    const comment = String(data.get("comment") ?? "").trim();
    const decisions = report.decisions.flatMap(({ id }) => {
      const decision = REVIEW_CHOICES.find(value => value === data.get(id));
      const note = String(data.get(`${id}-comment`) ?? "").trim();
      return decision || note ? [{ id, decision, comment: note || undefined }] : [];
    });
    if (!confirm(decisions.length || comment ? `确认提交 ${report.id} 的审阅？` : "未填写决定或意见。确认交回 Manager，保留所有未决定项？")) return;
    setSaving(true);
    try {
      const result = await send("saveReview", { id: report.id, tag: report.tag, comment, decisions });
      dirty.current = false;
      saved(result.report);
    } catch (failure) { setError(failure instanceof Error ? failure.message : "请刷新确认审阅结果"); }
    finally { setSaving(false); }
  }
  async function open(task: string, evidence?: Evidence, file?: string) {
    setInspect("读取中…");
    dialog.current?.showModal();
    try {
      setInspect(evidence?.commit && file ? await send("getDiff", { id: report.id, file, commit: evidence.commit,
        reference: evidence.reference, decision: evidence.decisionId }) : await send("getTask", { id: report.id, task }));
    } catch (failure) { setInspect(failure instanceof Error ? failure.message : "详情不可用"); }
  }
  return <>
    <header className="report-header">
      <div className="report-meta"><span className={`status ${report.status === "awaiting-review" ? "pending" : ""}`}>{statusLabels[report.status]}</span>
        <span>{report.id}</span><time dateTime={report.updated}>{report.updated.slice(0, 10)}</time></div>
      <h1>{report.title}</h1>
    </header>
    <div className="report-content">
      <section className="primary-report" aria-label="决定与报告正文">
        <form onSubmit={submit} onChange={() => { dirty.current = true; }}><fieldset disabled={!writable || saving}>
        <div className="section-heading"><ListChecks aria-hidden size={18} /><h2>审阅决定</h2><span>{report.pendingDecisions} 项待决定</span></div>
        {!report.decisions.length && <p className="muted">这份报告没有决定项。</p>}
        {report.decisions.map((decision) => <DecisionPreview key={`${report.id}/${decision.id}`} decision={decision}>
          <div className="prose"><Markdown>{[decision.detail, decision.proposal].filter(Boolean).join("\n\n")}</Markdown></div>
        </DecisionPreview>)}
        {writable && <div className="submit-review"><label>其他意见<textarea name="comment" maxLength={4000} /></label>
          {error && <p role="alert" className="error">{error}</p>}
          <button className="primary" type="submit">{saving ? "提交中…" : "提交审阅"}</button></div>}
        </fieldset></form>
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
            {evidence.files.map((file) => <button type="button" className="inspect" disabled={!evidence.commit} onClick={() => open("", evidence, file)} key={file}>{file}</button>)}
          </div>)}
        </section>
        <section><div className="section-heading"><ClipboardList aria-hidden size={18} /><h2>相关任务</h2></div>
          {!report.tasks.length && <p className="muted">没有关联任务。</p>}
          {report.tasks.map((task) => <div className="reference" key={task.id}>
            <button className="inspect" onClick={() => open(task.id)}>{task.title}</button><p className="muted">{task.id} · {task.status}{task.note ? ` · ${task.note}` : ""}</p>
          </div>)}
        </section>
      </aside>
    </div>
    <dialog ref={dialog} aria-label="审阅详情">
      <form method="dialog"><button>关闭</button></form>
      {typeof inspect === "string" ? <p>{inspect}</p> : "runs" in inspect ? <>
        <h2>{inspect.title}</h2><p>{inspect.agent} · {inspect.status}</p><pre>{inspect.instructions}</pre>
        {inspect.runs.map(run => <section key={run.id}><h3>{run.at} · {run.status}</h3><pre>{run.answer}</pre><p className="error">{run.error}</p>
          {run.artifacts.map(item => <p key={item.name}>{item.name} · {item.summary}</p>)}</section>)}
        <p>{inspect.review}</p>{inspect.truncated && <p>仅显示部分记录</p>}
      </> : <div className="snapshots">{[inspect.before, inspect.after].map((content, index) => <section key={index}>
        <strong>{index ? "交付版本" : "基线版本"}</strong><pre>{content ?? "此版本无该文件"}</pre></section>)}</div>}
    </dialog>
  </>;
}

export default function Page() {
  const [address, setAddress] = useState<string>();
  useEffect(() => { setAddress(location.search); }, []);
  if (address === undefined) return null;
  return <ConsoleView params={new URLSearchParams(address)} />;
}

function ConsoleView({ params }: { params: URLSearchParams }) {
  const status = REPORT_STATUSES.find(value => value === params.get("status")) ?? "all";
  const q = params.get("q") ?? "";
  const offset = Number(params.get("offset") ?? 0);
  const selected = params.get("report");
  const [overview, setOverview] = useState<ManagerOverview>();
  const [list, setList] = useState<ReportList>();
  const [detail, setDetail] = useState<ReportDetail>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let active = true;
    async function check() {
      try { const state = await send("getOverview", {}); if (active) setOverview(state); }
      catch { if (active) setOverview(undefined); }
    }
    void check();
    const timer = setInterval(check, 15000);
    return () => { active = false; clearInterval(timer); };
  }, [refresh]);
  useEffect(() => {
    let active = true;
    async function load() {
      setError("");
      try {
        const reports = await send("listReports", { ...(status === "all" ? {} : { status }), query: q, limit: PAGE_SIZE, offset });
        if (!active) return;
        setList(reports);
        const id = selected ?? reports.reports[0]?.id;
        const report = id ? await send("getReport", { id }) : undefined;
        if (active) setDetail(report);
      } catch (failure) { if (active) setError(failure instanceof Error ? failure.message : "报告读取失败"); }
    }
    void load();
    return () => { active = false; };
  }, [status, q, offset, selected, refresh]);
  async function control(action: "start" | "stop" | "wake") {
    const label = { start: "启动", stop: "停止", wake: "唤醒" }[action];
    if (!confirm(`确认${label} Manager？${action === "stop" ? "" : "可能产生模型调用费用。"}`)) return;
    setBusy(true);
    try { await send("controlManager", { action }); setNotice(`${label}请求已受理`); setOverview(await send("getOverview", {})); }
    catch (failure) { setNotice(failure instanceof Error ? failure.message : "请刷新确认状态"); }
    finally { setBusy(false); }
  }
  const currentId = detail?.id;
  const link = (report?: string, nextOffset = offset) => {
    const params = new URLSearchParams();
    if (typeof status === "string") params.set("status", status);
    if (typeof q === "string" && q) params.set("q", q);
    if (nextOffset > 0) params.set("offset", String(nextOffset));
    if (report) params.set("report", report);
    return `/?${params}`;
  };
  return <>
    <header className="topbar"><div className="top-inner">
      <a href="/" className="product"><span className="brand"><ClipboardList size={21} aria-hidden /></span>
        <span><strong>Manager</strong><small>Wealth Farm</small></span></a>
      <div className="health"><strong>{overview ? states[overview.state] : "状态未知"}</strong>
        {overview && <span>执行 {overview.running.length} / {overview.concurrency} · 排队 {overview.queued}</span>}</div>
      <nav className="controls" aria-label="Manager 控制">
        <button disabled={busy || !overview?.canStart} onClick={() => control("start")} title={overview?.canStart ? "启动" : "需要已绑定且停止的正式服务"}><Play size={15}/>启动</button>
        <button disabled={busy || !overview?.canWake} onClick={() => control("wake")}><BellRing size={15}/>唤醒</button>
        <button disabled={busy || !overview?.canStop} onClick={() => control("stop")}><Square size={14}/>停止</button>
        <button title="刷新" aria-label="刷新" onClick={() => setRefresh(value => value + 1)}><RefreshCw size={16}/></button>
      </nav>
    </div></header>
    {notice && <p className="notice" role="status">{notice}</p>}
    <main className="workspace">
      <aside className="inbox" aria-label="报告列表">
        <div className="list-heading"><Inbox size={20} aria-hidden /><h2>审阅收件箱</h2>{list && <span className="list-count">{list.reports.length}</span>}</div>
        <form action="/" method="get" className="filters" role="search">
          <label className="search-box"><span className="sr-only">搜索报告</span><input type="search" name="q" maxLength={120} defaultValue={typeof q === "string" ? q : ""} placeholder="搜索标题、正文或决定" /></label>
          <label><span className="sr-only">报告状态</span><select name="status" defaultValue={typeof status === "string" ? status : "awaiting-review"}>
            <option value="all">全部状态</option>{REPORT_STATUSES.map((value) => <option key={value} value={value}>{statusLabels[value]}</option>)}
          </select></label>
          <button type="submit" className="icon-button" title="搜索" aria-label="搜索"><Search size={16} aria-hidden /></button>
        </form>
        <div className="reports">
          {!list ? <p className="list-state">{error || "读取中…"}</p> : !list.reports.length ?
            <p className="list-state">没有匹配的报告。</p> : list.reports.map((report) =>
              <a key={report.id} href={link(report.id)} className="report-link" aria-current={currentId === report.id ? "true" : undefined}>
                <span className="row-title">{report.title}</span><ChevronRight size={16} aria-hidden />
                <span className="row-meta">{statusLabels[report.status]} · {report.pendingDecisions} 项待决定</span><time dateTime={report.updated}>{report.updated.slice(0, 10)}</time>
              </a>)}
        </div>
        {list && (offset > 0 || list.nextOffset !== null) && <nav className="pagination" aria-label="报告翻页">
          {offset > 0 && <a className="icon-button" aria-label="上一页" title="上一页" href={link(undefined, Math.max(0, offset - PAGE_SIZE))}><ChevronLeft size={16} /></a>}
          <span>第 {Math.floor(offset / PAGE_SIZE) + 1} 页</span>
          {list.nextOffset !== null && <a className="icon-button" aria-label="下一页" title="下一页" href={link(undefined, list.nextOffset)}><ChevronRight size={16} /></a>}
        </nav>}
      </aside>
      <section className="detail" aria-label="报告详情">
        {detail && !error ? <Report key={detail.tag} report={detail} saved={report => {
          setNotice(`${report.id} 审阅已记录`);
          setDetail(report);
          setList(previous => previous && ({ ...previous, reports: previous.reports.map(row => row.id === report.id ? report : row)
            .filter(row => status === "all" || row.status === status) }));
        }} /> : <div className="empty-detail">
          {error ? <><TriangleAlert aria-hidden size={30} /><h1>报告不可用</h1><p role="alert">{error}</p><a href="/">返回收件箱</a></> :
            <><Inbox aria-hidden size={30} /><h1>{!list || list.reports.length ? "读取中…" : "没有可审阅的报告"}</h1></>}
        </div>}
      </section>
    </main>
  </>;
}