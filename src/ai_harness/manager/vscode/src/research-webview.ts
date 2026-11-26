import { ClipboardCopy, ClipboardPenLine, CodeXml, Eye, GitCompare, Plus, RefreshCw, Save, createElement as icon } from "lucide";
import { appendNote, pasteCells, renderReport, updateCells, type Cell } from "./research-markdown.ts";

declare function acquireVsCodeApi(): { postMessage(message: unknown): void };
const vscode = acquireVsCodeApi();
const app = document.querySelector<HTMLElement>("#app")!;
type Entry = { source_path: string; sha256: string; archived_at: string };
type Report = { report: Entry; versions: Entry[]; body: string };
type Mode = "preview" | "fill" | "source";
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
let cells: Cell[] = [];
const imageCache = new Map<string, string | undefined>();
const pendingImages = new Set<string>();
let saveButton: HTMLButtonElement | undefined;
let compareButton: HTMLButtonElement | undefined;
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

function isLatest(): boolean { return !!report && report.report.sha256 === report.versions[0]?.sha256; }
function body(): string { return appendNote(updateCells(draft, cells, values), note); }
function maxSize(value: string): boolean { return new TextEncoder().encode(value).length <= 512 * 1024; }

function updateState(): void {
  const content = body();
  const hasChanges = !!report && content !== report.body;
  if (hasChanges !== dirty) {
    dirty = hasChanges;
    vscode.postMessage({ kind: "dirty", dirty });
  }
  const withinLimit = !hasChanges || maxSize(content);
  if (saveButton) saveButton.disabled = busy || !hasChanges || !withinLimit || !isLatest();
  if (compareButton) compareButton.disabled = busy || !withinLimit;
  if (statusLine) {
    statusLine.classList.toggle("error", error || !withinLimit);
    statusLine.textContent = !withinLimit ? "正文超出 512 KiB" : status || (dirty ? "未保存" : isLatest() ? "" : "历史版本 · 只读");
  }
}

function send(kind: string, data: Record<string, unknown> = {}): void {
  if (busy) return;
  busy = true;
  status = kind === "save" ? "正在保存…" : kind === "compare" ? "正在读取最新版…" : "正在读取归档…";
  error = false;
  for (const control of app.querySelectorAll<HTMLButtonElement | HTMLSelectElement | HTMLInputElement | HTMLTextAreaElement>("button, select, input, textarea")) control.disabled = true;
  updateState();
  vscode.postMessage({ kind, ...data });
}

function save(): void {
  if (report && dirty && !busy && isLatest() && maxSize(body())) send("save", { sha256: report.report.sha256, body: body() });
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
  for (const target of content.querySelectorAll<HTMLTableCellElement>("td[data-cell]")) {
    const cell = cells[Number(target.dataset.cell)];
    const input = node("input", "cell-input");
    input.type = "text";
    input.placeholder = cell.placeholder || "待填";
    input.value = values.get(cell.id) ?? "";
    input.setAttribute("aria-label", `第 ${cell.row + 1} 行第 ${cell.column + 1} 列`);
    fields.set(cell.id, input);
    input.addEventListener("input", () => { values.set(cell.id, input.value); status = ""; error = false; updateState(); });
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
  if (report) {
    const versions = node("select", "versions");
    versions.title = "归档历史版本（UTC）";
    versions.setAttribute("aria-label", versions.title);
    for (const [index, version] of report.versions.entries()) {
      const option = node("option", "", `${index === 0 ? "最新版" : `历史 ${report.versions.length - index}`} · ${version.archived_at.slice(0, 16).replace("T", " ")}`);
      option.value = version.sha256;
      versions.append(option);
    }
    versions.value = report.report.sha256;
    versions.addEventListener("change", () => send(dirty ? "discard" : "load", { sha256: versions.value }));
    controls.append(versions);
    const view = button("渲染", icon(Eye), () => setMode("preview"));
    view.setAttribute("aria-pressed", String(mode === "preview"));
    const source = button("源码", icon(CodeXml), () => setMode("source"));
    source.setAttribute("aria-pressed", String(mode === "source"));
    controls.append(view, source, button("复制已归档的版本给 Agent", icon(ClipboardCopy), () => send("copyForAgent"), true));
    if (isLatest()) {
      const fill = button("填写表格", icon(ClipboardPenLine), () => setMode(mode === "fill" ? "preview" : "fill"));
      fill.setAttribute("aria-pressed", String(mode === "fill"));
      const addNote = button("补充说明", icon(Plus), () => {
        mode = "fill";
        noteOpen = true;
        render();
        app.querySelector<HTMLTextAreaElement>("#note")?.focus();
      });
      controls.append(fill, addNote);
      compareButton = button("对照最新版", icon(GitCompare), () => send("compare", { body: body() }), true);
      controls.append(compareButton);
      saveButton = button("保存新版", icon(Save), save);
      saveButton.className = "primary";
    }
  }
  controls.append(button("从归档重载", icon(RefreshCw), () => send(dirty ? "discard" : "load"), true));
  if (saveButton) controls.append(saveButton);
  toolbar.append(controls, statusLine);
  const content = node("article", "content");
  if (report && mode === "source") {
    cells = [];
    const source = node("textarea", "source");
    source.spellcheck = false;
    source.value = draft;
    source.readOnly = !isLatest();
    source.setAttribute("aria-label", "Markdown 源码");
    const newline = draft.match(/\r\n|\n|\r/)?.[0] ?? "\n";
    source.addEventListener("input", () => { draft = source.value.replace(/\n/g, newline); status = ""; error = false; updateState(); });
    content.append(source);
  } else if (report) {
    const original = mode === "fill" ? draft : body();
    const rendered = renderReport(original);
    cells = original === draft || mode === "fill" ? rendered.cells : renderReport(draft).cells;
    const markdown = node("div", "markdown");
    markdown.innerHTML = rendered.html;
    for (const table of markdown.querySelectorAll("table")) {
      const scroll = node("div", "table-scroll");
      table.replaceWith(scroll);
      scroll.append(table);
    }
    if (mode === "fill") {
      editableTable(markdown);
      if (!cells.length && !noteOpen && !status) status = "没有可直接填写的单元格";
    }
    content.append(markdown);
    if (noteOpen && mode === "fill") {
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
  if (busy) for (const control of app.querySelectorAll<HTMLButtonElement>("button")) control.disabled = true;
  updateState();
  hydrateImages();
}

window.addEventListener("message", (event) => {
  const message = event.data;
  if (message.kind === "image") {
    pendingImages.delete(message.relative);
    imageCache.set(message.relative, typeof message.data === "string" && /^[a-zA-Z0-9+/]+=*$/.test(message.data) ? message.data : undefined);
    hydrateImages();
    return;
  }
  busy = false;
  if (message.kind === "report" || message.kind === "saved") {
    report = message;
    draft = message.body;
    note = "";
    noteOpen = false;
    values.clear();
    cells = [];
    if (message.kind === "report") { mode = "preview"; imageCache.clear(); }
    else if (mode === "fill") mode = "preview";
    status = message.kind === "saved" ? "新版已归档" : "";
    error = false;
  } else if (message.kind === "error") { status = message.message; error = true; }
  else if (message.kind === "copied") { status = dirty ? "已复制归档版，未包含未保存的编辑" : "已复制归档引用与版本"; error = false; }
  else if (message.kind === "cancelled") { status = ""; error = false; }
  render();
});

document.addEventListener("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") { event.preventDefault(); save(); }
});
render();
vscode.postMessage({ kind: "load" });