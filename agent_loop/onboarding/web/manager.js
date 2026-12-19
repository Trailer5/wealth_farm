import { json } from "./client.js";
import { byId, displayTime, element, icon, markdown, showNotice, showSession, statusLabel, usageLabel } from "./common.js";

const records = byId("records");
const panels = { report: byId("report-detail"), task: byId("task-detail") };
const category = byId("report-kind");
const notice = byId("manager-notice");
const search = byId("search-records");
const params = new URL(location.href).searchParams;
let tab = params.has("task") ? "task" : "report";
let overview;
const selected = { report: null, task: null };
const requests = { report: null, task: null };
let dirty = false;
let listRequest = 0;
let saving = false;
let codeEnabled = false;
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
      if (item.id === selected[tab]) button.setAttribute("aria-current", "true");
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
  if (category.value) query.set("reportKind", category.value);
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

async function loadStats() {
  const stats = byId("statistics");
  try {
    const { week, month } = await json("manager/statistics");
    const { approve, revise, reject, pending } = month.decisions;
    const lines = [
      `7 days · ${week.completedRuns}/${week.runs} runs completed`,
      `30 days · ${approve} approved · ${revise} revise · ${reject} rejected · ${pending} pending`,
      `${month.branches.merged}/${month.branches.produced} branches merged`,
    ];
    for (const [name, usage] of Object.entries(week.cache ?? {})) {
      if (usage.samples) lines.push(`${statusLabel(name)} · ${usageLabel(usage, usage.missingUsageSamples)}`);
    }
    stats.replaceChildren(...lines.map(line => element("p", "", line)));
  } catch {
    stats.textContent = "Statistics unavailable";
  }
}

function setTab(kind) {
  tab = kind;
  category.hidden = tab !== "report";
  for (const button of document.querySelectorAll("[data-tab]")) button.setAttribute("aria-pressed", String(button.dataset.tab === kind));
  search.placeholder = `Find a ${kind}`;
  search.value = queries[kind];
  renderList();
}

function updateLocation(kind, id) {
  const url = new URL(location.href);
  url.searchParams.delete(kind);
  if (id) url.searchParams.set(kind, id);
  history.replaceState(null, "", url);
  byId("empty-detail").hidden = Boolean(selected.report || selected.task);
}

function detailHeader(id, title, state, subtitle, kind) {
  const header = element("header", "detail-heading");
  const labels = element("div", "detail-meta");
  labels.append(icon(kind === "report" ? "file" : "manager"), element("span", "record-id", id), status(state));
  if (codeEnabled) {
    const changes = element("button", "button", "View code");
    changes.type = "button";
    changes.addEventListener("click", () => openCode(kind, id));
    labels.append(changes);
  }
  const close = element("button", "icon-button close-pane");
  close.type = "button";
  close.title = `Close ${kind}`;
  close.setAttribute("aria-label", close.title);
  close.append(icon("plus"));
  close.addEventListener("click", () => closeRecord(kind));
  labels.append(close);
  header.append(labels, element("h2", "", title), element("p", "muted", subtitle));
  panels[kind].append(header);
}

function openCode(kind, id) {
  const dialog = byId("code-dialog");
  const delivery = byId("delivery");
  const files = byId("changed-file");
  const versions = byId("code-versions");
  const info = byId("code-info");
  let current;
  async function load(branch, file) {
    current?.abort();
    const controller = new AbortController();
    current = controller;
    const params = new URLSearchParams({ [kind]: id });
    if (branch) params.set("branch", branch);
    if (file) params.set("file", file);
    versions.replaceChildren();
    if (!branch) delivery.replaceChildren();
    if (!file) files.replaceChildren();
    info.textContent = "Loading changes…";
    try {
      const data = await json(`manager/code?${params}`, { signal: controller.signal });
      if (controller.signal.aborted) return;
      if (!branch) {
        for (const item of data.deliveries) delivery.add(new Option(item.name, item.name));
        if (delivery.value) return load(delivery.value);
        info.textContent = "No linked code delivery";
      } else if (!file) {
        for (const item of data.files) {
          const option = new Option(`${item.path} (+${item.added} −${item.deleted})`, item.path);
          option.disabled = !item.viewable;
          files.add(option);
        }
        const first = data.files.find(item => item.viewable);
        if (first) {
          files.value = first.path;
          return load(branch, first.path);
        }
        info.textContent = "No viewable text files";
      } else {
        info.textContent = `${id} · ${data.base.slice(0, 10)} → ${data.head.slice(0, 10)}`;
        for (const [label, text] of [["Before", data.file.original], ["After", data.file.modified]]) {
          const pane = element("section");
          pane.append(element("h3", "", label), element("pre", "", text ?? "File absent"));
          versions.append(pane);
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) info.textContent = error.message;
    }
  }
  dialog.onclose = () => current?.abort();
  delivery.onchange = () => load(delivery.value);
  files.onchange = () => load(delivery.value, files.value);
  dialog.showModal();
  void load();
}

function reportText(body) {
  const content = element("section", "report-copy");
  const headings = new Map([["摘要", "Summary"], ["调查结论", "Findings"], ["想法", "Ideas"], ["知会", "Notes"], ["处理记录", "Review log"]]);
  for (const block of body.split(/^## /m)) {
    const [heading, ...lines] = block.split("\n");
    const text = lines.join("\n").trim();
    if (!text || heading === "需要你决定" || heading === "其他意见") continue;
    content.append(element("h3", "section-heading", headings.get(heading) ?? heading), markdown(text));
  }
  return content;
}

function renderReport(report) {
  const detail = panels.report;
  dirty = false;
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
  form.addEventListener("input", () => { dirty = true; });
  form.append(element("h3", "section-heading", "Owner review"));
  const inputs = new Map();
  for (const decision of decisions) {
    const group = element("fieldset", "decision");
    group.append(element("legend", "decision-title", `${decision.id} · ${decision.title}`));
    if (decision.detail) group.append(markdown(decision.detail));
    if (decision.proposal) {
      const recommendation = markdown(decision.proposal);
      recommendation.classList.add("proposal");
      group.append(recommendation);
    }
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
  const feedback = element("div", "notice");
  feedback.hidden = true;
  feedback.setAttribute("role", "status");
  save.type = "submit";
  actions.append(reload, save);
  form.append(commentLabel, feedback, actions);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (saving) return;
    for (const field of form.elements) field.disabled = true;
    saving = true;
    showNotice(notice, "");
    try {
      const changes = Object.fromEntries([...inputs].map(([id, fields]) => [id, { decision: fields.choice.value, comment: fields.comment.value }]));
      const saved = await json(`manager/reports/${encodeURIComponent(meta.id)}`, { method: "POST", body: { tag: report.tag, decisions: changes, comment: comment.value } });
      renderReport(saved);
      showNotice(notice, "Review saved");
      void loadStats();
      await loadOverview().catch(() => showNotice(notice, "Review saved. Refresh the list to see its status."));
    } catch (error) {
      showNotice(feedback, error.status === 409 ? "The report changed. Your draft is still here. Copy your notes before reloading the report." : error.message, true);
      if (error.status === 409) save.dataset.stale = "true";
    } finally {
      for (const field of form.elements) field.disabled = false;
      save.disabled = save.dataset.stale === "true";
      saving = false;
    }
  });
  detail.append(form);
}

function renderTask({ task }) {
  const detail = panels.task;
  detail.replaceChildren();
  detailHeader(task.id, task.title, task.status, `${task.agent} · Revision ${task.revision} · Attempt ${task.attempt}`, "task");
  const content = element("section", "report-copy");
  content.append(element("h3", "section-heading", "Instructions"), markdown(task.instructions));
  if (task.review?.note) content.append(element("h3", "section-heading", "Review note"), markdown(task.review.note));
  content.append(element("h3", "section-heading", "Runs"));
  if (!task.runs.length) content.append(element("p", "muted", "No runs yet"));
  for (const run of [...task.runs].reverse()) {
    const row = element("div", "task-run");
    const meta = element("div", "detail-meta");
    meta.append(element("span", "record-id", run.runId), status(run.outcome ?? run.status ?? "running"));
    row.append(meta, element("p", "muted", `Revision ${run.revision} · Attempt ${run.attempt} · ${displayTime(run.startedAt)} → ${run.finishedAt ? displayTime(run.finishedAt) : "Running"}`));
    if (run.outcome === "superseded") row.append(element("p", "muted", "Superseded by a later revision"));
    if (run.usage) row.append(element("p", "muted", usageLabel(run.usage)));
    if (run.error) row.append(element("p", "notice error", run.error));
    if (run.answer) row.append(markdown(run.answer));
    for (const artifact of run.artifacts ?? []) row.append(element("p", "prose", `${artifact.name} · ${artifact.summary}`));
    content.append(row);
  }
  detail.append(content);
}

function canReplace(kind) {
  return kind !== "report" || (!saving && (!dirty || confirm("Discard unsaved review changes?")));
}

function closeRecord(kind) {
  if (!canReplace(kind)) return;
  requests[kind]?.abort();
  if (kind === "report") dirty = false;
  selected[kind] = null;
  panels[kind].hidden = true;
  panels[kind].replaceChildren();
  byId("empty-detail").textContent = "No record selected";
  updateLocation(kind, null);
  renderList();
}

async function openRecord(kind, id) {
  if (!canReplace(kind)) return;
  if (kind === "report") dirty = false;
  requests[kind]?.abort();
  const controller = new AbortController();
  requests[kind] = controller;
  const detail = panels[kind];
  detail.hidden = false;
  selected[kind] = id;
  updateLocation(kind, id);
  renderList();
  detail.replaceChildren(element("p", "muted empty-record", "Loading details…"));
  if (matchMedia("(max-width: 760px)").matches) detail.scrollIntoView({ block: "start" });
  try {
    const data = await json(`manager/${kind}s/${encodeURIComponent(id)}`, { signal: controller.signal });
    if (controller.signal.aborted) return;
    if (kind === "report") renderReport(data);
    else renderTask(data);
  } catch (error) {
    if (controller.signal.aborted) return;
    detail.replaceChildren();
    detailHeader(id, "Record unavailable", "failed", error.message, kind);
  }
}

function openFirst() {
  const first = sections().flatMap(([, items]) => items)[0];
  if (first) return openRecord(tab, first.id);
  byId("empty-detail").textContent = `No ${tab}s yet`;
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
    if (reloadDetail) {
      void loadStats();
      if (selected.report && !dirty && !saving) void openRecord("report", selected.report);
      if (selected.task) void openRecord("task", selected.task);
    }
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
  if (!selected[tab] && !queries[tab]) void openFirst();
});
category.addEventListener("change", () => {
  historyLimit.report = 20;
  void refresh("refresh");
});
window.addEventListener("beforeunload", event => {
  if (dirty) {
    event.preventDefault();
    event.returnValue = true;
  }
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
  void loadStats();
  const [session] = await Promise.all([showSession().catch(() => null), loadOverview()]);
  codeEnabled = session?.managerCode === true;
  const initial = Object.keys(panels).filter(kind => params.get(kind));
  if (initial.length) await Promise.all(initial.map(kind => openRecord(kind, params.get(kind))));
  else await openFirst();
} catch (error) {
  showNotice(notice, error.message, true);
  byId("empty-detail").textContent = "Manager unavailable";
}