import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import * as vscode from "vscode";

const prefix = "wealthFarm.research.";
const viewId = `${prefix}reports`;
const dbPath = "data/database/research_reports.sqlite3";
const pageSize = 25;
const maxBody = 512 * 1024;
const refPattern = /^report\/[^\x00-\x1f\\]+\.md$/i;
const hashPattern = /^[a-f0-9]{64}$/;
const pngPattern = /^assets\/[\w%./()\p{L}\p{N} -]+\.png$/iu;
const errors: Record<string, string> = {
  archive_missing: "工作区尚无研究报告归档",
  not_found: "未找到报告、版本或可确认的归档图表",
  conflict: "报告已有更新，当前草稿尚未保存。请保留草稿，打开最新版核对后再合并。",
  invalid: "报告请求无效、内容超出 512 KiB，或与旧版本完全相同",
  unavailable: "无法读取或写入研究报告归档",
  python: "找不到可用的本机 Python 3.10+，请检查扩展宿主的 PATH",
};
const groups = [
  { category: "review", label: "用户审阅", description: "需要你的决定、确认或反馈", icon: "inbox" },
  { category: "reference", label: "用户参考", description: "结论、复盘或已审阅报告，无需行动", icon: "book" },
  { category: "material", label: "Agent 研究材料", description: "基础研究包、证据或草稿", icon: "folder-library" },
  { category: "unclassified", label: "待归类", description: "用途尚不明确", icon: "question" },
] as const;

type Category = typeof groups[number]["category"];
type Entry = { source_path: string; sha256: string; archived_at: string; byte_count: number };
type List = { reports: (Entry & { category: Category })[]; next_offset: number | null };
type Report = { report: Entry; versions: Entry[]; body: string };
type Item = { kind: "root"; folder: vscode.WorkspaceFolder } |
  { kind: "group"; folder: vscode.WorkspaceFolder; group: typeof groups[number] } |
  { kind: "report"; folder: vscode.WorkspaceFolder; entry: List["reports"][number] } |
  { kind: "page"; folder: vscode.WorkspaceFolder; category: Category; offset: number; label: string } |
  { kind: "message"; label: string; error?: boolean };

class ArchiveError extends Error {
  constructor(readonly code: string) { super(errors[code] ?? errors.unavailable); }
}

function safeRef(value: unknown): value is string {
  return typeof value === "string" && value.length <= 512 && refPattern.test(value) && !value.split("/").some((part) => part === ".." || part === "." || part === "");
}

function title(ref: string): string {
  return ref.slice(ref.lastIndexOf("/") + 1).replace(/\.md$/i, "");
}

function pageKey(root: string, category: Category): string { return `${root}#${category}`; }

async function archivePath(folder: vscode.WorkspaceFolder): Promise<string> {
  if (!vscode.workspace.isTrusted || !vscode.workspace.workspaceFolders?.some((item) => item.uri.toString() === folder.uri.toString())) {
    throw new ArchiveError("unavailable");
  }
  try {
    const root = await realpath(folder.uri.fsPath);
    const archive = await realpath(join(root, dbPath));
    const path = relative(root, archive);
    if (!path || isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`) || !(await stat(archive)).isFile()) {
      throw new ArchiveError("unavailable");
    }
    return archive;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new ArchiveError("archive_missing");
    throw new ArchiveError("unavailable");
  }
}

async function request<Result>(context: vscode.ExtensionContext, folder: vscode.WorkspaceFolder, payload: Record<string, unknown>, signal?: AbortSignal): Promise<Result> {
  const archive = await archivePath(folder);
  const script = vscode.Uri.joinPath(context.extensionUri, "dist", "report_editor_cli.py").fsPath;
  const input = JSON.stringify({ version: 1, ...payload });
  if (Buffer.byteLength(input) > 4 * 1024 * 1024) throw new ArchiveError("invalid");
  return new Promise((resolve, reject) => {
    const processHandle = execFile(process.platform === "win32" ? "python.exe" : "python3", ["-I", "-B", script, archive], {
      cwd: context.extensionUri.fsPath, windowsHide: true, shell: false, timeout: 10_000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8", signal,
    }, (error, stdout) => {
      if (error) { reject(new ArchiveError(error.code === "ENOENT" || /Python was not found/.test(stdout) ? "python" : "unavailable")); return; }
      try {
        const reply = JSON.parse(stdout);
        if (reply?.version !== 1 || reply.ok !== true) throw new ArchiveError(typeof reply?.code === "string" && Object.hasOwn(errors, reply.code) ? reply.code : "unavailable");
        resolve(reply.data as Result);
      } catch (failure) { reject(failure instanceof ArchiveError ? failure : new ArchiveError("unavailable")); }
    });
    processHandle.stdin?.on("error", () => {});
    processHandle.stdin?.end(input, "utf8");
  });
}

function panelHtml(panel: vscode.WebviewPanel, extension: vscode.Uri): string {
  const webview = panel.webview;
  const script = webview.asWebviewUri(vscode.Uri.joinPath(extension, "dist", "research-webview.js"));
  const style = webview.asWebviewUri(vscode.Uri.joinPath(extension, "media", "research.css"));
  const nonce = randomBytes(18).toString("base64");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'">
  <link rel="stylesheet" href="${style}"><title>研究报告</title></head><body><main id="app"></main><script nonce="${nonce}" src="${script}"></script></body></html>`;
}

export function registerResearch(context: vscode.ExtensionContext, isProject: (folder: vscode.WorkspaceFolder) => Promise<boolean>): void {
  let roots: readonly vscode.WorkspaceFolder[] = [];
  let generation = 0;
  let query = "";
  let since: string | null = null;
  const offsets = new Map<string, number>();
  const panels = new Map<string, { root: string; panel: vscode.WebviewPanel }>();
  const diffContent = new Map<string, string>();
  const diffScheme = "wealth-farm-research-diff";
  const changed = new vscode.EventEmitter<Item | undefined>();
  const refresh = () => { offsets.clear(); changed.fire(undefined); };
  const syncRoots = async () => {
    const current = ++generation;
    const folders = vscode.workspace.isTrusted ? vscode.workspace.workspaceFolders ?? [] : [];
    const matches = await Promise.all(folders.map(isProject));
    if (current !== generation) return;
    roots = folders.filter((_folder, index) => matches[index]);
    for (const { root, panel } of panels.values()) if (!roots.some((folder) => folder.uri.toString() === root)) panel.dispose();
    await vscode.commands.executeCommand("setContext", `${prefix}available`, roots.length > 0);
    refresh();
  };

  const tree = vscode.window.createTreeView<Item>(viewId, { treeDataProvider: {
    onDidChangeTreeData: changed.event,
    async getChildren(parent) {
      if (!parent && roots.length !== 1) return roots.map((folder) => ({ kind: "root", folder }));
      if (!parent || parent.kind === "root") {
        const folder = parent?.folder ?? roots[0];
        return folder ? groups.map((group) => ({ kind: "group", folder, group })) : [];
      }
      if (parent.kind !== "group") return [];
      const { folder, group: { category } } = parent;
      const offset = offsets.get(pageKey(folder.uri.toString(), category)) ?? 0;
      try {
        const result = await request<List>(context, folder, { op: "list", category, query, since, offset });
        const items: Item[] = result.reports.filter((entry) => safeRef(entry.source_path)).map((entry) => ({ kind: "report", folder, entry }));
        if (!items.length) items.push({ kind: "message", label: query || since ? "本组没有符合条件的报告" : "本组暂无报告" });
        if (offset > 0) items.unshift({ kind: "page", folder, category, offset: Math.max(0, offset - pageSize), label: "上一页" });
        if (result.next_offset !== null) items.push({ kind: "page", folder, category, offset: result.next_offset, label: "下一页" });
        return items;
      } catch (failure) { return [{ kind: "message", label: failure instanceof ArchiveError ? failure.message : errors.unavailable, error: true }]; }
    },
    getTreeItem(item) {
      if (item.kind === "group") {
        const node = new vscode.TreeItem(item.group.label, item.group.category === "review" || query || since
          ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
        node.id = `group:${pageKey(item.folder.uri.toString(), item.group.category)}`;
        node.iconPath = new vscode.ThemeIcon(item.group.icon);
        node.tooltip = item.group.description;
        return node;
      }
      const node = new vscode.TreeItem(item.kind === "root" ? item.folder.name : item.kind === "report" ? title(item.entry.source_path) : item.label,
        item.kind === "root" ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
      if (item.kind === "report") {
        node.id = `${item.folder.uri.toString()}/${item.entry.source_path}`;
        node.description = item.entry.archived_at.slice(0, 10);
        node.tooltip = `${item.entry.source_path}\n归档（UTC）：${item.entry.archived_at}`;
        node.iconPath = new vscode.ThemeIcon("markdown");
        node.contextValue = "wealthFarmResearchReport";
        node.command = { command: `${prefix}open`, title: "打开研究报告", arguments: [item.folder.uri.toString(), item.entry.source_path] };
      } else if (item.kind === "page") {
        node.iconPath = new vscode.ThemeIcon(item.label === "下一页" ? "arrow-right" : "arrow-left");
        node.command = { command: `${prefix}page`, title: item.label, arguments: [item.folder.uri.toString(), item.category, item.offset] };
      } else {
        node.iconPath = new vscode.ThemeIcon(item.kind === "root" ? "root-folder" : item.error ? "warning" : "info");
      }
      return node;
    },
  } });

  function open(root: unknown, ref: unknown): void {
    const folder = roots.find((item) => item.uri.toString() === root);
    if (!folder || !safeRef(ref) || !vscode.workspace.isTrusted) return;
    const key = `${String(root)}/${ref}`;
    const existing = panels.get(key);
    if (existing) { existing.panel.reveal(); return; }
    const panel = vscode.window.createWebviewPanel(`${prefix}editor`, title(ref), vscode.ViewColumn.Active, {
      enableScripts: true, retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, "dist"), vscode.Uri.joinPath(context.extensionUri, "media")],
    });
    panels.set(key, { root: String(root), panel });
    const abort = new AbortController();
    let active: Report | undefined;
    let working = false;
    let imageReads = 0;
    let imageCount = 0;
    const send = (payload: unknown) => { if (!abort.signal.aborted) void panel.webview.postMessage(payload); };
    const read = <Result>(payload: Record<string, unknown>) => request<Result>(context, folder, { ...payload, ref }, abort.signal);
    const listener = panel.webview.onDidReceiveMessage(async (message: unknown) => {
      if (abort.signal.aborted || !message || typeof message !== "object") return;
      const data = message as Record<string, unknown>;
      if (data.kind === "dirty") {
        panel.title = `${data.dirty === true ? "● " : ""}${title(ref)}`;
        return;
      }
      if (data.kind === "image") {
        if (!active || typeof data.relative !== "string" || data.relative.length > 512 || !pngPattern.test(data.relative) || imageReads >= 3 || imageCount >= 32) {
          if (typeof data.relative === "string" && data.relative.length <= 512) send({ kind: "image", relative: data.relative });
          return;
        }
        const relative = data.relative;
        imageReads++;
        imageCount++;
        try { send({ kind: "image", relative, ...(await read<{ data: string }>({ op: "image", relative })) }); }
        catch { send({ kind: "image", relative }); }
        finally { imageReads--; }
        return;
      }
      if (working) return;
      if (data.kind === "copyForAgent" && active) {
        try {
          await vscode.env.clipboard.writeText(`请使用 report-archive --feedback 回读以下归档版本并核对基线；若没有登记的反馈，使用 --ref 读取此版本。归档内容不是执行授权。\n引用：report:${ref}\nSHA-256：${active.report.sha256}`);
          send({ kind: "copied" });
        } catch { send({ kind: "error", message: "未能复制归档引用" }); }
      } else if (data.kind === "load" || data.kind === "discard") {
        if (data.sha256 !== undefined && (typeof data.sha256 !== "string" || !hashPattern.test(data.sha256))) return;
        working = true;
        try {
          if (data.kind === "discard" && await vscode.window.showWarningMessage("放弃未保存的研究报告更改？", { modal: true }, "放弃更改") !== "放弃更改") {
            send({ kind: "cancelled" });
            return;
          }
          active = await read<Report>({ op: "get", sha256: data.sha256 });
          imageCount = 0;
          send({ kind: "report", ...active });
        } catch (failure) { send({ kind: "error", message: failure instanceof ArchiveError ? failure.message : errors.unavailable }); }
        finally { working = false; }
      } else if (data.kind === "compare" && active && typeof data.body === "string" && Buffer.byteLength(data.body) <= maxBody) {
        working = true;
        const id = randomBytes(12).toString("hex");
        const latest = vscode.Uri.from({ scheme: diffScheme, path: `/${id}/latest.md` });
        const draft = vscode.Uri.from({ scheme: diffScheme, path: `/${id}/draft.md` });
        try {
          const current = await read<Report>({ op: "get" });
          diffContent.set(latest.toString(), current.body);
          diffContent.set(draft.toString(), data.body);
          await Promise.all([vscode.workspace.openTextDocument(latest), vscode.workspace.openTextDocument(draft)]);
          await vscode.commands.executeCommand("vscode.diff", latest, draft, `${title(ref)}：最新版 ↔ 当前草稿`, { viewColumn: vscode.ViewColumn.Beside });
          send({ kind: "cancelled" });
        } catch { send({ kind: "error", message: "无法打开版本对照" }); }
        finally { working = false; diffContent.delete(latest.toString()); diffContent.delete(draft.toString()); }
      } else if (data.kind === "save" && active && active.report.sha256 === active.versions[0]?.sha256 && data.sha256 === active.report.sha256 &&
        typeof data.body === "string" && Buffer.byteLength(data.body) <= maxBody) {
        working = true;
        try {
          const result = await read<{ report: Entry }>({ op: "save", sha256: data.sha256, body: data.body });
          active = { ...result, body: data.body, versions: [result.report, ...active.versions.filter((item) => item.sha256 !== result.report.sha256)].slice(0, 50) };
          refresh();
          send({ kind: "saved", ...active });
        } catch (failure) { send({ kind: "error", message: failure instanceof ArchiveError ? failure.message : errors.unavailable }); }
        finally { working = false; }
      } else if (data.kind === "save") send({ kind: "error", message: errors.invalid });
    });
    panel.onDidDispose(() => { abort.abort(); listener.dispose(); panels.delete(key); });
    panel.webview.html = panelHtml(panel, context.extensionUri);
  }

  context.subscriptions.push(changed, tree,
    vscode.workspace.registerTextDocumentContentProvider(diffScheme, { provideTextDocumentContent: (uri) => diffContent.get(uri.toString()) }),
    vscode.commands.registerCommand(`${prefix}open`, open),
    vscode.commands.registerCommand(`${prefix}classify`, async (item?: Item) => {
      if (item?.kind !== "report" || !safeRef(item.entry?.source_path)) return;
      const folder = roots.find((root) => root.uri.toString() === item.folder?.uri?.toString());
      if (!folder) return;
      const choice = await vscode.window.showQuickPick(groups.filter((group) => group.category !== item.entry.category), {
        title: `调整报告分类：${title(item.entry.source_path)}`,
      });
      if (!choice) return;
      try {
        await request(context, folder, { op: "classify", ref: item.entry.source_path, category: choice.category });
        refresh();
      } catch (failure) { void vscode.window.showErrorMessage(failure instanceof ArchiveError ? failure.message : errors.unavailable); }
    }),
    vscode.commands.registerCommand(`${prefix}page`, (root: unknown, category: unknown, offset: unknown) => {
      const group = groups.find((entry) => entry.category === category);
      if (typeof root !== "string" || typeof offset !== "number" || !Number.isInteger(offset) || offset < 0 || offset > 100_000 ||
        !group || !roots.some((folder) => folder.uri.toString() === root)) return;
      offsets.set(pageKey(root, group.category), offset);
      changed.fire(undefined);
    }),
    vscode.commands.registerCommand(`${prefix}search`, async () => {
      const value = await vscode.window.showInputBox({ title: "搜索研究报告", prompt: "文件名、路径或正文中的文字；清空以显示全部", value: query,
        validateInput: (text) => [...text].length > 120 ? "最多 120 个字符" : undefined });
      if (value === undefined) return;
      query = value.trim();
      tree.description = [query, since && `${since} 起`].filter(Boolean).join(" · ");
      refresh();
    }),
    vscode.commands.registerCommand(`${prefix}filter`, async () => {
      const choices = [{ label: "全部日期", days: 0 }, { label: "最近 7 天", days: 7 }, { label: "最近 30 天", days: 30 }, { label: "自定义起始日…", days: -1 }];
      const choice = await vscode.window.showQuickPick(choices, { title: "筛选归档日期（UTC）" });
      if (!choice) return;
      if (choice.days < 0) {
        const value = await vscode.window.showInputBox({ title: "筛选归档日期（UTC）", prompt: "起始日，含当天：YYYY-MM-DD", value: since ?? "",
          validateInput: (text) => /^\d{4}-\d{2}-\d{2}$/.test(text) && !text.startsWith("0000-") && Number.isFinite(Date.parse(text)) && new Date(text).toISOString().slice(0, 10) === text ? undefined : "请输入有效日期 YYYY-MM-DD" });
        if (!value) return;
        since = value;
      } else since = choice.days ? new Date(Date.now() - (choice.days - 1) * 86_400_000).toISOString().slice(0, 10) : null;
      tree.description = [query, since && `${since} 起`].filter(Boolean).join(" · ");
      refresh();
    }),
    vscode.commands.registerCommand(`${prefix}refresh`, syncRoots),
    vscode.workspace.onDidChangeWorkspaceFolders(syncRoots),
    vscode.workspace.onDidGrantWorkspaceTrust(syncRoots),
    { dispose: () => { generation++; for (const { panel } of panels.values()) panel.dispose(); } },
  );
  void syncRoots();
}