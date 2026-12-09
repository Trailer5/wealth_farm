import { ArrowLeft, ArrowRight, ClipboardCopy, CodeXml, Eye, GitCompare, Plus, RefreshCw, Save, Search, Trash2, createElement as icon } from "lucide";
import { appendNote, pasteCells, renderReport, updateCells, type Cell } from "./research-markdown.ts";

declare function acquireVsCodeApi(): { postMessage(message: unknown): void };
const vscode = acquireVsCodeApi();
const app = document.querySelector<HTMLElement>("#app")!;
type Entry = { source_path: string; sha256: string; archived_at: string };
type Report = { report: Entry; versions: Entry[]; body: string };
type Mode = "preview" | "source";
let report: Report | undefined;
let draft = "";
let note = "";
let noteOpen = false;
let mode: Mode = "preview";
let busy = true;
let dirty = false;
let status = "正在读取归档…";
let error = false;
const values = new Map<string, string>();
const parked = new Map<string, { draft: string; note: string; noteOpen: boolean; mode: Mode; values: Map<string, string> }>();
let discardOnLoad = false;
let restoredDraft = false;
let cells: Cell[] = [];
const imageCache = new Map<string, string | undefined>();
const pendingImages = new Set<string>();
let saveButton: HTMLButtonElement | undefined;
let compareButton: HTMLButtonElement | undefined;
let reloadButton: HTMLButtonElement | undefined;
let statusLine: HTMLElement | undefined;

function node<Tag extends keyof HTMLElementTagNameMap>(tag: Tag, className = "", text?: string): HTMLElementTagNameMap[Tag] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function button(label: string, glyph: SVGElement, run: () => void, iconOnly = false): HTMLButtonElement {
  const control = node("button", iconOnly ? "icon" : "");
  control.type = "button";
  control.title = label;
  control.setAttribute("aria-label", label);
  glyph.setAttribute("aria-hidden", "true");
  control.append(glyph);
  if (!iconOnly) control.append(document.createTextNode(label));
  control.addEventListener("click", run);
  return control;
}

function reportBrowser(): { view: HTMLDetailsElement; receive: (message: BrowseResult) => void } {
  const view = node("details", "report-browser");
  const form = node("div", "browser-fields");
  const results = node("div", "browser-results");
  const progress = node("div", "browser-status");
  progress.setAttribute("role", "status");
  let offset = 0;
  let next: number | null = null;
  let pending = false;
  let filters: Record<string, unknown> = {};
  const input = (label: string, type: string, maxLength?: number) => {
    const field = node("input");
    field.type = type;
    if (maxLength) field.maxLength = maxLength;
    const wrapper = node("label", "", label);
    wrapper.append(field);
    form.append(wrapper);
    return field;
  };
  const query = input("关键词", "search", 120);
  const tag = input("标签", "text", 32);
  const audience = node("select");
  for (const [value, label] of [["", "全部"], ["user", "用户报告"], ["material", "Agent 研究材料"]]) {
    const option = node("option", "", label);
    option.value = value;
    audience.append(option);
  }
  const type = node("label", "", "类型");
  type.append(audience);
  form.append(type);
  const since = input("起始日（含）", "date");
  const before = input("截止日（不含）", "date");
  const submit = button("搜索", icon(Search), () => {
    if (before.value && since.value && before.value <= since.value) { progress.textContent = "截止日须晚于起始日"; return; }
    filters = { query: query.value.trim(), tag: tag.value.trim(), audience: audience.value || null, since: since.value || null, before: before.value || null };
    find(0);
  });
  const previous = button("上一页", icon(ArrowLeft), () => find(Math.max(0, offset - 25)), true);
  const forward = button("下一页", icon(ArrowRight), () => { if (next !== null) find(next); }, true);
  const pagination = node("div", "browser-pagination");
  pagination.append(previous, forward);
  pagination.hidden = true;
  function find(page: number): void {
    if (pending) return;
    offset = page;
    pending = true;
    pagination.hidden = true;
    results.replaceChildren();
    progress.textContent = "搜索中…";
    vscode.postMessage({ kind: "browse", ...filters, offset });
  }
  form.append(submit);
  form.addEventListener("keydown", (event) => { if (event.key === "Enter" && !event.isComposing && event.target instanceof HTMLInputElement) { event.preventDefault(); submit.click(); } });
  view.append(node("summary", "", "查找报告"), form, progress, results, pagination);
  return { view, receive(message) {
    pending = false;
    next = message.next ?? null;
    const matches = message.reports ?? [];
    progress.textContent = message.error ?? (matches.length ? "" : "没有匹配的报告");
    results.replaceChildren(...matches.map((entry) => {
      const item = node("button", "browser-result", entry.source_path.split("/").at(-1)?.replace(/\.md$/i, ""));
      item.type = "button";
      item.append(node("span", "", [entry.published_at.slice(0, 10), ...entry.tags].join(" · ")));
      item.addEventListener("click", () => vscode.postMessage({ kind: "browseOpen", ref: entry.source_path }));
      return item;
    }));
    previous.disabled = offset === 0;
    forward.disabled = next === null;
    pagination.hidden = !!message.error || (offset === 0 && next === null);
  } };
}

type BrowseResult = { reports?: { source_path: string; published_at: string; tags: string[] }[]; next?: number | null; error?: string };
const browser = reportBrowser();

function isLatest(): boolean { return !!report && report.report.sha256 === report.versions[0]?.sha256; }
function body(): string { return appendNote(updateCells(draft, cells, values), note); }
function maxSize(value: string): boolean { return new TextEncoder().encode(value).length <= 512 * 1024; }

function updateState(): void {
  const content = body();
  const hasChanges = !!report && content !== report.body;
  const hasDraft = hasChanges || parked.size > 0;
  if (hasDraft !== dirty) {
    dirty = hasDraft;
    vscode.postMessage({ kind: "dirty", dirty });
  }
  if (reloadButton) {
    const label = dirty ? "放弃草稿并重载" : "从归档重载";
    if (reloadButton.title !== label) {
      const glyph = icon(dirty ? Trash2 : RefreshCw);
      glyph.setAttribute("aria-hidden", "true");
      reloadButton.title = label;
      reloadButton.setAttribute("aria-label", label);
      reloadButton.classList.toggle("icon", !dirty);
      reloadButton.replaceChildren(glyph, ...(dirty ? [label] : []));
    }
  }
  const withinLimit = !hasChanges || maxSize(content);
  if (saveButton) saveButton.disabled = busy || !hasChanges || !withinLimit || !isLatest();
  if (compareButton) compareButton.disabled = busy || !withinLimit;
  if (statusLine) {
    statusLine.classList.toggle("error", error || !withinLimit);
    statusLine.textContent = !withinLimit ? "正文超出 512 KiB" : status || (hasChanges ? (isLatest() ? "未保存" : "草稿基于历史版本，不能直接保存") :
      parked.size ? "草稿保留在原版本" : isLatest() ? "" : "历史版本 · 只读");
  }
}

function send(kind: string, data: Record<string, unknown> = {}): void {
  if (busy) return;
  busy = true;
  status = kind === "save" ? "正在保存…" : kind === "compare" ? "正在读取最新版…" : "正在读取归档…";
  error = false;
  for (const control of app.querySelectorAll<HTMLButtonElement | HTMLSelectElement | HTMLInputElement | HTMLTextAreaElement>("button, select, input, textarea")) {
    if (!browser.view.contains(control)) control.disabled = true;
  }
  updateState();
  vscode.postMessage({ kind, ...data });
}

function save(): void {
  if (!report || busy || !isLatest()) return;
  const content = body();
  if (content !== report.body && maxSize(content)) send("save", { sha256: report.report.sha256, body: content });
}

function setMode(next: Mode): void {
  if (next === "source") {
    draft = body();
    values.clear();
    note = "";
    noteOpen = false;
  }
  mode = next;
  render();
  if (next === "source") app.querySelector("textarea")?.focus();
}

function imageTarget(placeholder: HTMLElement): string | undefined {
  try {
    const target = decodeURIComponent(placeholder.dataset.image ?? "");
    return /^assets\/[\w./()\p{L}\p{N} -]+\.png$/iu.test(target) && !target.split("/").includes("..") ? target : undefined;
  } catch { return undefined; }
}

function hydrateImages(): void {
  for (const placeholder of app.querySelectorAll<HTMLElement>("span[data-image]")) {
    const target = imageTarget(placeholder);
    if (!target || (imageCache.has(target) && !imageCache.get(target))) {
      placeholder.textContent = `${placeholder.dataset.label}（归档图表不可用）`;
      delete placeholder.dataset.image;
    } else if (imageCache.has(target)) {
      const image = node("img");
      image.alt = placeholder.dataset.label ?? "";
      image.loading = "lazy";
      image.src = `data:image/png;base64,${imageCache.get(target)}`;
      placeholder.replaceWith(image);
    } else if (pendingImages.size < 2 && !pendingImages.has(target)) {
      pendingImages.add(target);
      vscode.postMessage({ kind: "image", relative: target });
    }
  }
}

function editableTable(content: HTMLElement): void {
  const fields = new Map<string, HTMLInputElement>();
  const positions = new Map(cells.map((cell) => [`${cell.table}/${cell.row}/${cell.column}`, cell.id]));
  for (const target of content.querySelectorAll<HTMLTableCellElement>("td[data-cell]")) {
    const cell = cells[Number(target.dataset.cell)];
    const input = node("input", "cell-input");
    input.type = "text";
    input.placeholder = cell.placeholder || "待填";
    input.value = values.get(cell.id) ?? "";
    input.setAttribute("aria-label", `第 ${cell.row + 1} 行第 ${cell.column + 1} 列`);
    fields.set(cell.id, input);
    input.addEventListener("input", () => { values.set(cell.id, input.value); status = ""; error = false; updateState(); });
    input.addEventListener("keydown", (event) => {
      if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
      const step = event.key === "ArrowUp" || (event.key === "Enter" && event.shiftKey) ? -1 :
        event.key === "ArrowDown" || event.key === "Enter" ? 1 : 0;
      if (!step) return;
      const id = positions.get(`${cell.table}/${cell.row + step}/${cell.column}`);
      const next = id === undefined ? undefined : fields.get(id);
      if (next) { event.preventDefault(); next.focus(); next.select(); }
    });
    input.addEventListener("paste", (event) => {
      const clipboard = event.clipboardData?.getData("text/plain") ?? "";
      if (!/[\t\r\n]/.test(clipboard)) return;
      event.preventDefault();
      const pasted = pasteCells(cells, cell, clipboard);
      if (!pasted) { status = "粘贴区域超出待填写单元格，未修改表格"; error = true; updateState(); return; }
      for (const [id, value] of pasted) { values.set(id, value); fields.get(id)!.value = value; }
      status = "";
      error = false;
      updateState();
    });
    target.replaceChildren(input);
  }
}

function render(): void {
  saveButton = undefined;
  compareButton = undefined;
  const toolbar = node("header", "toolbar");
  statusLine = node("div", "status");
  statusLine.setAttribute("role", "status");
  const controls = node("div", "controls");
  const editable = isLatest() || restoredDraft;
  if (report) {
    const versions = node("select", "versions");
    versions.title = "归档历史版本（UTC）";
    versions.setAttribute("aria-label", versions.title);
    for (const [index, version] of report.versions.entries()) {
      const option = node("option", "", `${index === 0 ? "最新版" : `历史 ${report.versions.length - index}`} · ${version.archived_at.slice(0, 16).replace("T", " ")}${parked.has(version.sha256) ? " · 草稿" : ""}`);
      option.value = version.sha256;
      versions.append(option);
    }
    versions.value = report.report.sha256;
    versions.addEventListener("change", () => {
      send("load", { sha256: versions.value });
    });
    controls.append(versions);
    const view = button("渲染", icon(Eye), () => setMode("preview"));
    view.setAttribute("aria-pressed", String(mode === "preview"));
    const source = button("源码", icon(CodeXml), () => setMode("source"));
    source.setAttribute("aria-pressed", String(mode === "source"));
    controls.append(view, source, button("复制已归档的版本给 Agent", icon(ClipboardCopy), () => send("copyForAgent"), true));
    if (editable) {
      const addNote = button("补充说明", icon(Plus), () => {
        mode = "preview";
        noteOpen = true;
        render();
        app.querySelector<HTMLTextAreaElement>("#note")?.focus();
      });
      controls.append(addNote);
      compareButton = button("对照最新版", icon(GitCompare), () => send("compare", { body: body() }), true);
      controls.append(compareButton);
      if (isLatest()) {
        saveButton = button("保存新版", icon(Save), save);
        saveButton.className = "primary";
      }
    }
  }
  reloadButton = button("从归档重载", icon(RefreshCw), () => {
    if (busy) return;
    discardOnLoad = dirty;
    send("load");
  }, true);
  controls.append(reloadButton);
  if (saveButton) controls.append(saveButton);
  toolbar.append(controls, statusLine, browser.view);
  const content = node("article", "content");
  if (report && mode === "source") {
    cells = [];
    const source = node("textarea", "source");
    source.spellcheck = false;
    source.value = draft;
    source.readOnly = !editable;
    source.setAttribute("aria-label", "Markdown 源码");
    const newline = draft.match(/\r\n|\n|\r/)?.[0] ?? "\n";
    source.addEventListener("input", () => { draft = source.value.replace(/\n/g, newline); status = ""; error = false; updateState(); });
    content.append(source);
  } else if (report) {
    const rendered = renderReport(draft);
    cells = editable ? rendered.cells : [];
    const markdown = node("div", "markdown");
    markdown.innerHTML = rendered.html;
    for (const table of markdown.querySelectorAll("table")) {
      const scroll = node("div", "table-scroll");
      table.replaceWith(scroll);
      scroll.append(table);
    }
    if (editable) editableTable(markdown);
    content.append(markdown);
    if (noteOpen && editable) {
      const section = node("section", "note");
      const label = node("label", "", "补充说明");
      label.htmlFor = "note";
      const field = node("textarea");
      field.id = "note";
      field.value = note;
      field.addEventListener("input", () => { note = field.value; status = ""; error = false; updateState(); });
      section.append(label, field);
      content.append(section);
    }
  }
  app.replaceChildren(toolbar, content);
  if (busy) for (const control of app.querySelectorAll<HTMLButtonElement | HTMLSelectElement | HTMLInputElement | HTMLTextAreaElement>("button, select, input, textarea")) {
    if (!browser.view.contains(control)) control.disabled = true;
  }
  updateState();
  hydrateImages();
}

window.addEventListener("message", (event) => {
  const message = event.data;
  if (message.kind === "browseResults") { browser.receive(message); return; }
  if (message.kind === "image") {
    pendingImages.delete(message.relative);
    imageCache.set(message.relative, typeof message.data === "string" && /^[a-zA-Z0-9+/]+=*$/.test(message.data) ? message.data : undefined);
    hydrateImages();
    return;
  }
  busy = false;
  if (message.kind === "report" || message.kind === "saved") {
    if (discardOnLoad) parked.clear();
    else if (message.kind === "report" && report && body() !== report.body) {
      parked.set(report.report.sha256, { draft, note, noteOpen, mode, values: new Map(values) });
    }
    report = message;
    const resume = parked.get(message.report.sha256);
    parked.delete(message.report.sha256);
    restoredDraft = !!resume;
    draft = resume?.draft ?? message.body;
    note = resume?.note ?? "";
    noteOpen = resume?.noteOpen ?? false;
    values.clear();
    if (resume) for (const [id, value] of resume.values) values.set(id, value);
    cells = [];
    if (message.kind === "report") { mode = resume?.mode ?? "preview"; imageCache.clear(); }
    status = message.kind === "saved" ? "新版已归档" : "";
    error = false;
  } else if (message.kind === "error") { status = message.message; error = true; }
  else if (message.kind === "copied") { status = dirty ? "已复制归档版，未包含未保存的编辑" : "已复制归档引用与版本"; error = false; }
  else if (message.kind === "compared") { status = ""; error = false; }
  discardOnLoad = false;
  render();
});

document.addEventListener("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") { event.preventDefault(); save(); }
});
render();
vscode.postMessage({ kind: "load" });