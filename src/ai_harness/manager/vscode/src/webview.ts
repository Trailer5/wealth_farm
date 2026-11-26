import MarkdownIt from "markdown-it";
import { ClipboardCopy, GitCompare, PanelBottomOpen, PanelRightOpen, RefreshCw, X, createElement as icon } from "lucide";
import {
  calendarLocator, parseReviewResponse, REVIEW_CHOICES, REVIEW_VERSION, reviewFailure, WORKER_RUN_ID, WORKER_TASK_ID,
  type Evidence, type ReportDetail, type ReportStatus, type ReviewChange, type ReviewRequest, type ReviewResponse,
} from "../../review_contract/protocol.ts";

declare function acquireVsCodeApi(): { postMessage(message: unknown): void };
const vscode = acquireVsCodeApi();
const app = document.querySelector<HTMLElement>("#app")!;
const reportId = app.dataset.report!;
const taskId = app.dataset.task;
const runId = app.dataset.run || undefined;
const markdown = new MarkdownIt({ html: false, linkify: false }).disable(["link", "image", "autolink"]);
const statusLabels: Record<ReportStatus, string> = { "awaiting-review": "待审", "for-info": "知会", reviewed: "已记录审阅", acknowledged: "已处理", closed: "已关闭" };
const choiceLabels: Record<string, string> = { approve: "批准", revise: "退回", reject: "拒绝", pending: "待决定" };
const evidenceReasons: Record<string, string> = { no_audit: "没有审计记录", no_deliverable: "没有代码交付", not_locked: "没有锁定已复核的提交" };

function element<Tag extends keyof HTMLElementTagNameMap>(tag: Tag, className = "", text?: string): HTMLElementTagNameMap[Tag] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label: string, run?: () => void, glyph?: SVGElement): HTMLButtonElement {
  const control = element("button", glyph ? "icon" : "", glyph ? undefined : label);
  control.type = "button";
  if (glyph) {
    glyph.setAttribute("aria-hidden", "true");
    control.append(glyph);
    control.setAttribute("aria-label", label);
    control.title = label;
  }
  if (run) control.addEventListener("click", run);
  return control;
}

function showTask(task: string, direction: "right" | "down", run?: string): void {
  vscode.postMessage({ kind: "openTask", task, direction, run });
}

function taskRow(task: string, label: string, run?: string): HTMLElement {
  const row = element("div", "inspect-row");
  row.append(element("span", "inspect-label", label));
  if (WORKER_TASK_ID.test(task) && (!run || WORKER_RUN_ID.test(run))) {
    row.append(button("在右侧打开任务", () => showTask(task, "right", run), icon(PanelRightOpen)),
      button("在下方打开任务", () => showTask(task, "down", run), icon(PanelBottomOpen)));
  }
  return row;
}

function fileRows(evidence: Evidence): HTMLElement {
  const files = element("div", "inspect-files");
  for (const file of evidence.files) {
    const row = element("div", "inspect-row");
    const target = { file, decision: evidence.decisionId, reference: evidence.reference, commit: evidence.commit };
    const open = button(file, () => vscode.postMessage({ kind: "openFile", ...target }));
    open.className = "inspect-link inspect-label";
    open.title = `在编辑器中打开 ${file}`;
    row.append(open);
    if (evidence.commit) row.append(button("查看审阅 diff", () => vscode.postMessage({ kind: "openDiff", ...target }), icon(GitCompare)));
    files.append(row);
  }
  return files;
}

function renderedText(text: string, tasks: readonly { id: string; status: string }[] = []): HTMLElement {
  const content = element("div", "markdown");
  content.innerHTML = markdown.render(text);
  const linked = new Set(tasks.filter(({ status }) => status !== "unavailable").map(({ id }) => id));
  if (!linked.size) return content;
  const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  for (const node of nodes) {
    if (node.parentElement?.closest("pre, code, button")) continue;
    const matches = [...node.data.matchAll(/\bT-\d{4,20}\b/g)].filter(([id]) => linked.has(id));
    if (!matches.length) continue;
    const fragment = document.createDocumentFragment();
    let start = 0;
    for (const match of matches) {
      const id = match[0];
      fragment.append(node.data.slice(start, match.index));
      const open = button(id, () => showTask(id, "right"));
      open.className = "inspect-link";
      open.title = "在右侧打开任务";
      fragment.append(open);
      start = match.index! + id.length;
    }
    fragment.append(node.data.slice(start));
    node.replaceWith(fragment);
  }
  return content;
}

const requests = new Map<number, (response: unknown) => void>();
let sequence = 0;
window.addEventListener("message", ({ data }) => requests.get(data?.requestId)?.(data.response));

function send<Op extends ReviewRequest["op"]>(request: ReviewRequest & { op: Op }): Promise<ReviewResponse<Op>> {
  return new Promise((resolve) => {
    const requestId = ++sequence;
    const timer = window.setTimeout(() => {
      requests.delete(requestId);
      resolve(reviewFailure("timeout", "审阅请求超时，请先刷新报告。"));
    }, 15_000);
    requests.set(requestId, (response) => {
      window.clearTimeout(timer);
      requests.delete(requestId);
      try { resolve(parseReviewResponse(response, request.op)); }
      catch { resolve(reviewFailure("unavailable", "宿主返回了不兼容的审阅数据。")); }
    });
    vscode.postMessage({ requestId, request });
  });
}

function message(response: Extract<ReviewResponse, { ok: false }>): string {
  switch (response.error.code) {
    case "conflict": return "报告已更新。请刷新、核对新内容后再确认。";
    case "not_found": return "找不到这份报告。";
    case "config_unavailable": return "审阅配置缺失或不可读。请检查 WSL Manager 配置和当前根目录的目标设置。";
    case "invalid_request": return "审阅内容无效，请核对决定项和批注。";
    case "timeout": return "请求超时。提交状态未确认，请先刷新报告。";
    default: return /^\p{Script=Han}/u.test(response.error.message) ? response.error.message : "审阅暂不可用，请检查 WSL 和 Manager 运行时。";
  }
}

type Draft = { tag: string; changes: Map<string, ReviewChange>; comment?: string; refreshRequired: boolean };
const draftByReport = new Map<string, Draft>();
const detail = element("section", "detail");
const refresh = button("刷新报告", () => { void loadDetail(); }, icon(RefreshCw));
app.append(detail);

let report: ReportDetail | undefined;
let busy = false;
let detailLoading = false;
let confirming = false;
let feedback = "";
let failed = false;

function state(text: string, error = false): HTMLElement {
  const node = element("p", error ? "state error" : "state", text);
  node.setAttribute("role", error ? "alert" : "status");
  return node;
}

async function loadDetail(): Promise<void> {
  if (busy || detailLoading) return;
  detailLoading = true;
  feedback = "";
  confirming = false;
  renderDetail();
  const response = await send({ version: REVIEW_VERSION, op: "getReport", id: reportId });
  detailLoading = false;
  if (!response.ok) {
    report = undefined;
    feedback = message(response);
    failed = true;
  } else {
    report = response.data;
    const draft = draftByReport.get(reportId);
    if (draft) draft.refreshRequired = false;
  }
  renderDetail();
}

function renderDetail(): void {
  const toolbar = element("div", "detail-toolbar");
  toolbar.append(refresh);
  detail.replaceChildren(toolbar);
  refresh.disabled = busy || detailLoading;
  if (detailLoading) { detail.append(state("正在读取报告详情…")); return; }
  if (!report) {
    detail.append(state(feedback || "没有可显示的报告。", Boolean(feedback)));
    return;
  }
  const current = report;
  const draft: Draft = draftByReport.get(current.id) ?? { tag: current.tag, changes: new Map(), refreshRequired: false };
  const remember = () => { draftByReport.set(current.id, draft); };
  const stale = draft.tag !== current.tag;
  const header = element("header", "detail-header");
  header.append(element("span", "eyebrow", statusLabels[current.status]), element("h2", "", current.title),
    element("p", "row-meta", `${current.id} · ${current.updated.slice(0, 10)}`));
  detail.append(header);
  if (feedback) detail.append(state(feedback, failed));
  if (stale) {
    const conflict = element("div", "notice");
    conflict.append(state("报告已更新。核对当前内容后，可沿用草稿。", true), button("已核对，沿用草稿", () => {
      const ids = new Set(current.decisions.map(({ id }) => id));
      for (const id of draft.changes.keys()) if (!ids.has(id)) draft.changes.delete(id);
      draft.tag = current.tag;
      remember();
      confirming = false;
      renderDetail();
    }));
    detail.append(conflict);
  }
  const writable = app.dataset.writable === "true" && current.reviewWritable === true && current.status !== "closed";
  const editable = writable && !busy;
  const decisionHeading = element("h3", "section-title", "需要你决定");
  detail.append(decisionHeading);
  if (!current.decisions.length) detail.append(state("这份报告没有决定项。"));
  for (const decision of current.decisions) {
    const section = element("article", "decision");
    const content = renderedText([decision.detail, decision.proposal].filter(Boolean).join("\n\n"), current.tasks);
    section.append(element("h4", "", `${decision.id} · ${decision.title}`), element("span", "row-meta", `已记录：${choiceLabels[decision.decision] ?? decision.decision}`), content);
    for (const evidence of current.evidence.filter(({ decisionId }) => decisionId === decision.id)) {
      const row = element("div", "evidence");
      row.append(element("strong", "", evidence.reference), element("code", "", evidence.commit ?? (evidenceReasons[evidence.reason ?? ""] ?? "证据不可用")));
      if (evidence.reviewTask) row.append(taskRow(evidence.reviewTask, `复核 ${evidence.reviewTask}${evidence.reviewRun ? ` · ${evidence.reviewRun}` : ""}`, evidence.reviewRun ?? undefined));
      if (evidence.hostReplay) {
        const replay = evidence.hostReplay;
        const stamp = element("div", "row-meta", `发布时的宿主复验：${replay.check} · ${replay.by} · ${replay.at}`);
        stamp.title = `日志 SHA-256：${replay.logSha256}`;
        row.append(stamp);
      } else if (evidence.commit) row.append(element("div", "row-meta", "报告未附宿主复验证据"));
      if (evidence.files.length) row.append(fileRows(evidence));
      section.append(row);
    }
    const select = element("select");
    select.setAttribute("aria-label", `${decision.id} 的决定`);
    select.append(new Option("不变更", ""), ...REVIEW_CHOICES.map((choice) => new Option(choiceLabels[choice], choice)));
    const change = draft.changes.get(decision.id);
    select.value = change?.decision ?? "";
    const comment = element("textarea");
    comment.setAttribute("aria-label", `${decision.id} 的批注`);
    comment.placeholder = "决定项批注";
    comment.maxLength = 2_000;
    comment.value = change?.comment ?? decision.comment;
    select.disabled = comment.disabled = !editable;
    const changeDraft = () => {
      const changedComment = comment.value === decision.comment ? undefined : comment.value;
      const changedDecision = (select.value || undefined) as ReviewChange["decision"];
      if (changedComment !== undefined || changedDecision) draft.changes.set(decision.id, { id: decision.id, decision: changedDecision, comment: changedComment });
      else draft.changes.delete(decision.id);
      remember();
      cancelConfirmation();
    };
    select.addEventListener("change", changeDraft);
    comment.addEventListener("input", changeDraft);
    const controls = element("div", "decision-fields");
    controls.append(select, comment);
    if (writable) section.append(controls);
    else if (decision.comment) section.append(renderedText(decision.comment));
    detail.append(section);
  }
  const comment = element("textarea");
  comment.placeholder = "整份报告批注";
  comment.setAttribute("aria-label", "整份报告批注");
  comment.maxLength = 4_000;
  comment.value = draft.comment ?? "";
  comment.disabled = !editable;
  comment.addEventListener("input", () => { draft.comment = comment.value; remember(); cancelConfirmation(); });
  const bar = element("div", "save-bar");
  const confirmCallout = state("此操作只记录审阅，不合入代码或唤醒 Manager。");
  confirmCallout.hidden = !confirming;
  const dirty = () => draft.changes.size > 0 || Boolean(draft.comment?.trim());
  const label = () => busy ? "正在记录…" : confirming ? "确认记录" : "记录审阅";
  const submit = button(label(), () => {
    if (!confirming) { confirming = true; renderDetail(); return; }
    void saveDraft(current.id, draft);
  });
  const cancel = button("取消", () => { cancelConfirmation(); });
  submit.className = "primary";
  function cancelConfirmation(): void {
    confirming = false;
    confirmCallout.hidden = cancel.hidden = true;
    submit.textContent = label();
    submit.disabled = !editable || stale || draft.refreshRequired || !dirty();
  }
  cancel.hidden = !confirming;
  submit.disabled = !editable || stale || draft.refreshRequired || !dirty();
  if (writable) { bar.append(confirmCallout, cancel, submit); detail.append(comment, bar); }
  const references = element("details");
  references.open = current.tasks.length > 0;
  references.append(element("summary", "", `相关任务 · ${current.tasks.length}`));
  for (const task of current.tasks) {
    const label = `${task.id} · ${task.title}`;
    references.append(task.status === "unavailable" ? element("p", "row-meta", `${label}（任务不可用）`) : taskRow(task.id, label));
  }
  const body = element("details");
  body.open = true;
  body.append(element("summary", "", "报告正文"), renderedText(current.body, current.tasks));
  if (app.dataset.calendar === "true" && calendarLocator(current)) body.append(button("复制本地日历定位参数", () => vscode.postMessage({ kind: "copyCalendar" }), icon(ClipboardCopy)));
  detail.append(references, body);
}

async function saveDraft(id: string, draft: Draft): Promise<void> {
  busy = true;
  confirming = false;
  feedback = "";
  renderDetail();
  const response = await send({ version: REVIEW_VERSION, op: "saveReview", id, tag: draft.tag, decisions: [...draft.changes.values()],
    ...(draft.comment?.trim() ? { comment: draft.comment } : {}) });
  busy = false;
  if (response.ok) {
    draftByReport.delete(id);
    report = response.data.report;
    feedback = "审阅已记录，未合入代码。";
    failed = false;
  } else {
    draft.refreshRequired = ["timeout", "conflict", "unavailable"].includes(response.error.code);
    feedback = message(response);
    failed = true;
  }
  renderDetail();
}

async function loadWorker(task: string): Promise<void> {
  const toolbar = element("div", "detail-toolbar");
  const reload = button("刷新任务", () => { void loadWorker(task); }, icon(RefreshCw));
  reload.disabled = true;
  toolbar.append(reload, button("关闭任务", () => vscode.postMessage({ kind: "closeTask" }), icon(X)));
  detail.replaceChildren(toolbar, state("正在读取任务…"));
  const result = await send({ version: REVIEW_VERSION, op: "getTask", id: reportId, task, run: runId });
  reload.disabled = false;
  if (!result.ok) {
    detail.replaceChildren(toolbar, state(result.error.code === "not_found" ? "找不到此报告关联的任务或运行。" : message(result), true));
    return;
  }
  const worker = result.data;
  const header = element("header", "detail-header");
  header.append(element("span", "eyebrow", `${worker.agent} · ${worker.status}`), element("h2", "", worker.title), element("p", "row-meta", worker.id));
  detail.replaceChildren(toolbar, header);
  if (worker.truncated) detail.append(state("部分运行记录或长文本已截断。"));
  if (worker.instructions) {
    const instructions = element("details");
    instructions.append(element("summary", "", "任务说明"), renderedText(worker.instructions));
    detail.append(instructions);
  }
  if (worker.review || worker.notes.length) {
    const notes = element("details");
    notes.append(element("summary", "", "复核与备注"));
    if (worker.review) notes.append(renderedText(worker.review));
    for (const note of worker.notes) notes.append(element("p", "row-meta", note.at), renderedText(note.note));
    detail.append(notes);
  }
  if (worker.evidence.length) {
    const files = element("details");
    files.open = true;
    files.append(element("summary", "", "相关文件"));
    for (const entry of worker.evidence) files.append(element("p", "row-meta", entry.reference), fileRows(entry));
    detail.append(files);
  }
  detail.append(element("h3", "section-title", "运行记录"));
  if (!worker.runs.length) detail.append(state("暂无运行记录。"));
  for (const [index, run] of worker.runs.entries()) {
    const record = element("details");
    record.open = index === 0;
    record.append(element("summary", "", `${run.id === runId ? "已复核运行 · " : ""}${run.status} · ${run.at}`));
    if (run.error) record.append(state(run.error, true));
    if (run.answer) record.append(renderedText(run.answer));
    for (const artifact of run.artifacts) record.append(element("h4", "", artifact.name), renderedText(artifact.summary));
    if (!run.answer && !run.error && !run.artifacts.length) record.append(state("暂无输出。"));
    detail.append(record);
  }
}

if (taskId) void loadWorker(taskId);
else void loadDetail();