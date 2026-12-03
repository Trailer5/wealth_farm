import { json } from "./client.js";
import { byId, displayTime, element, icon, showNotice, showSession, statusLabel } from "./common.js";

const records = byId("records");
const detail = byId("record-detail");
const notice = byId("manager-notice");
const search = byId("search-records");
const params = new URL(location.href).searchParams;
let tab = params.has("task") ? "task" : "report";
let overview;
let selected = null;
let detailRequest = 0;
let listRequest = 0;
let saving = false;
let searchTimer;
const historyLimit = { report: 20, task: 20 };
const queries = { report: "", task: "" };

function status(value) {
  const badge = element("span", "status", statusLabel(value));
  badge.dataset.status = value;
  return badge;
}

function fileButton(kind, id, label = id) {
  const button = element("button", "file-link");
  button.type = "button";
  button.append(icon(kind === "task" ? "manager" : "file"), element("span", "", label));
  button.addEventListener("click", () => {
    setTab(kind);
    void openRecord(kind, id);
  });
  return button;
}

function sections() {
  if (!overview) return [];
  return tab === "report"
    ? [["Needs attention", overview.reports.attention], ["Recent reports", overview.reports.recent], ["History", overview.reports.history]]
    : [["Active tasks", overview.tasks.active], ["Closed tasks", overview.tasks.closed]];
}

function renderList() {
  if (!overview) return;
  const nodes = [];
  const query = queries[tab].toLowerCase();
  for (const [title, items] of sections()) {
    const visible = tab === "report" && title !== "History" && query
      ? items.filter((item) => `${item.title} ${item.id}`.toLowerCase().includes(query)) : items;
    if (!visible.length) continue;
    const section = element("section", "record-group");
    section.append(element("h3", "group-label", title));
    for (const item of visible) {
      const button = element("button", "rail-row record-row");
      button.type = "button";
      if (item.id === selected?.id && tab === selected.kind) button.setAttribute("aria-current", "true");
      const copy = element("span", "row-copy");
      copy.append(element("span", "record-id", item.id), element("strong", "row-title", item.title), status(item.status));
      button.append(copy, icon("chevron"));
      button.addEventListener("click", () => void openRecord(tab, item.id));
      section.append(button);
    }
    nodes.push(section);
  }
  records.replaceChildren(...(nodes.length ? nodes : [element("p", "muted empty-list", query ? "No matching records" : `No ${tab}s yet`)]));
  const [shown, total] = tab === "report" ? [overview.reports.history.length, overview.reports.historyTotal] : [overview.tasks.closed.length, overview.tasks.closedTotal];
  byId("more-records").hidden = shown >= total || shown < historyLimit[tab] || historyLimit[tab] >= 500;
}

async function loadOverview() {
  const ticket = ++listRequest;
  const query = new URLSearchParams({ report: queries.report, task: queries.task, reportHistory: historyLimit.report, taskHistory: historyLimit.task });
  const loaded = await json(`manager?${query}`);
  if (ticket !== listRequest) return;
  overview = loaded;
  byId("host-status").textContent = loaded.host ? "Running" : "Offline";
  byId("host-status").dataset.running = String(Boolean(loaded.host));
  byId("host-config").textContent = loaded.run === null ? "No scheduler connected" : loaded.run ? "Scheduling enabled" : "Scheduling disabled";
  byId("pending-count").textContent = Object.values(loaded.reports.awaitingReview).reduce((sum, count) => sum + count, 0);
  byId("active-count").textContent = loaded.tasks.active.length;
  byId("next-wake").textContent = displayTime(loaded.nextWakeAt);
  byId("wake").hidden = !loaded.host;
  renderList();
}

function setTab(kind) {
  tab = kind;
  for (const button of document.querySelectorAll("[data-tab]")) button.setAttribute("aria-pressed", String(button.dataset.tab === kind));
  search.placeholder = `Find a ${kind}`;
  search.value = queries[kind];
  renderList();
}

function updateLocation(kind, id) {
  const url = new URL(location.href);
  url.searchParams.delete("report");
  url.searchParams.delete("task");
  if (id) url.searchParams.set(kind, id);
  history.replaceState(null, "", url);
}

function detailHeader(id, title, state, subtitle, kind) {
  const header = element("header", "detail-heading");
  const labels = element("div", "detail-meta");
  labels.append(icon(kind === "report" ? "file" : "manager"), element("span", "record-id", id), status(state));
  header.append(labels, element("h2", "", title), element("p", "muted", subtitle));
  detail.append(header);
}

function reportText(body) {
  const content = element("section", "report-copy");
  const headings = new Map([["摘要", "Summary"], ["调查结论", "Findings"], ["想法", "Ideas"], ["知会", "Notes"], ["处理记录", "Review log"]]);
  for (const block of body.split(/^## /m)) {
    const [heading, ...lines] = block.split("\n");
    const text = lines.join("\n").trim();
    if (!text || heading === "需要你决定" || heading === "其他意见") continue;
    content.append(element("h3", "section-heading", headings.get(heading) ?? heading), element("p", "prose", text));
  }
  return content;
}

function renderReport(report) {
  detail.replaceChildren();
  const { meta, decisions } = report;
  detailHeader(meta.id, meta.title, meta.status, `Updated ${displayTime(meta.updated)} · Revision ${meta.revision}`, "report");
  if (meta.tasks.length) {
    const files = element("div", "linked-records");
    files.append(...meta.tasks.map((id) => fileButton("task", id)));
    detail.append(files);
  }
  detail.append(reportText(report.body));
  const form = element("form", "review-form");
  form.append(element("h3", "section-heading", "Owner review"));
  const inputs = new Map();
  for (const decision of decisions) {
    const group = element("fieldset", "decision");
    group.append(element("legend", "decision-title", `${decision.id} · ${decision.title}`));
    if (decision.detail) group.append(element("p", "prose", decision.detail));
    if (decision.proposal) group.append(element("p", "proposal", decision.proposal));
    const fields = element("div", "review-fields");
    const choiceLabel = element("label", "field", "Decision");
    const choice = element("select");
    for (const value of ["pending", "approve", "revise", "reject"]) {
      const option = element("option", "", statusLabel(value));
      option.value = value;
      choice.append(option);
    }
    choice.value = decision.decision || "pending";
    choiceLabel.append(choice);
    const commentLabel = element("label", "field", "Decision note");
    const comment = element("input");
    comment.value = decision.comment ?? "";
    commentLabel.append(comment);
    fields.append(choiceLabel, commentLabel);
    group.append(fields);
    form.append(group);
    inputs.set(decision.id, { choice, comment });
  }
  const commentLabel = element("label", "field", "Report comment");
  const comment = element("textarea");
  comment.rows = 2;
  const commentSection = report.body.split(/^## 其他意见\s*$/m)[1];
  comment.value = commentSection?.split(/^## /m)[0].trim() ?? "";
  commentLabel.append(comment);
  const actions = element("div", "actions review-actions");
  const reload = element("button", "icon-button", "");
  reload.type = "button";
  reload.title = "Reload report";
  reload.setAttribute("aria-label", "Reload report");
  reload.append(icon("refresh"));
  reload.addEventListener("click", () => void openRecord("report", meta.id));
  const save = element("button", "button primary", "Save review");
  save.type = "submit";
  actions.append(reload, save);
  form.append(commentLabel, actions);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (saving) return;
    save.disabled = true;
    saving = true;
    showNotice(notice, "");
    try {
      const changes = Object.fromEntries([...inputs].map(([id, fields]) => [id, { decision: fields.choice.value, comment: fields.comment.value }]));
      const saved = await json(`manager/reports/${encodeURIComponent(meta.id)}`, { method: "POST", body: { tag: report.tag, decisions: changes, comment: comment.value } });
      if (selected?.id === meta.id) renderReport(saved);
      showNotice(notice, "Review saved");
      await loadOverview();
    } catch (error) {
      showNotice(notice, error.message, true);
    } finally {
      save.disabled = false;
      saving = false;
    }
  });
  detail.append(form);
}

function renderTask({ task }) {
  detail.replaceChildren();
  detailHeader(task.id, task.title, task.status, `${task.agent} · Revision ${task.revision} · Attempt ${task.attempt}`, "task");
  const content = element("section", "report-copy");
  content.append(element("h3", "section-heading", "Instructions"), element("p", "prose", task.instructions));
  if (task.review?.note) content.append(element("h3", "section-heading", "Review note"), element("p", "prose", task.review.note));
  content.append(element("h3", "section-heading", "Runs"));
  if (!task.runs.length) content.append(element("p", "muted", "No runs yet"));
  for (const run of [...task.runs].reverse()) {
    const row = element("div", "task-run");
    const meta = element("div", "detail-meta");
    meta.append(element("span", "record-id", run.runId), status(run.outcome ?? run.status ?? "running"));
    row.append(meta, element("p", "muted", displayTime(run.startedAt)));
    if (run.answer || run.error) row.append(element("p", "prose", run.answer || run.error));
    for (const artifact of run.artifacts ?? []) row.append(element("p", "prose", `${artifact.name} · ${artifact.summary}`));
    content.append(row);
  }
  detail.append(content);
}

async function openRecord(kind, id) {
  if (saving) return;
  const ticket = ++detailRequest;
  selected = { kind, id };
  updateLocation(kind, id);
  renderList();
  detail.replaceChildren(element("p", "muted empty-record", "Loading details…"));
  try {
    const data = await json(`manager/${kind}s/${encodeURIComponent(id)}`);
    if (ticket !== detailRequest) return;
    if (kind === "report") renderReport(data);
    else renderTask(data);
  } catch (error) {
    if (ticket === detailRequest) detail.replaceChildren(element("p", "empty-record", error.message));
  }
}

function openFirst() {
  const first = sections().flatMap(([, items]) => items)[0];
  if (first) return openRecord(tab, first.id);
  selected = null;
  updateLocation(tab);
  detail.replaceChildren(element("p", "muted empty-record", `No ${tab}s yet`));
}

async function refresh(action, reloadDetail = false) {
  const button = byId(action);
  button.disabled = true;
  showNotice(notice, "");
  try {
    if (action === "wake") {
      await json("manager/wake", { method: "POST" });
      showNotice(notice, "Wake requested");
    }
    await loadOverview();
    if (!selected) await openFirst();
    else if (reloadDetail) await openRecord(selected.kind, selected.id);
  } catch (error) {
    showNotice(notice, error.message, true);
  } finally {
    button.disabled = false;
  }
}

byId("refresh").addEventListener("click", () => void refresh("refresh", true));
byId("wake").addEventListener("click", () => void refresh("wake"));
for (const button of document.querySelectorAll("[data-tab]")) button.addEventListener("click", () => {
  if (saving || tab === button.dataset.tab) return;
  setTab(button.dataset.tab);
  void openFirst();
});
function saveSearch() {
  queries[tab] = search.value.trim();
  historyLimit[tab] = 20;
}
search.addEventListener("input", () => {
  saveSearch();
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => void refresh("refresh"), 250);
});
byId("record-search").addEventListener("submit", (event) => {
  event.preventDefault();
  saveSearch();
  clearTimeout(searchTimer);
  void refresh("refresh");
});
byId("more-records").addEventListener("click", () => {
  historyLimit[tab] += 20;
  void refresh("refresh");
});

setTab(tab);
try {
  await Promise.all([showSession(), loadOverview()]);
  const id = params.get(tab);
  if (id) await openRecord(tab, id);
  else await openFirst();
} catch (error) {
  showNotice(notice, error.message, true);
  detail.replaceChildren(element("p", "muted empty-record", "Manager unavailable"));
}