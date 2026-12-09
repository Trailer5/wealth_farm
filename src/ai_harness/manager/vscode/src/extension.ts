import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { calendarLocator, parseReviewRequest, reportGroup, REPORT_STATUSES, REVIEW_VERSION, reviewFailure, SEARCH_WINDOW, type Evidence, type ReportGroup, type ReportStatus, type ReportSummary, type ReviewRequest } from "../../review_contract/protocol.ts";
import { CALENDAR_TARGET, DEFAULT_TARGET, FORMAL_TARGET, requestWsl, targetKey, validateTarget, type Target } from "./wsl.ts";
import { createOverview } from "./overview.ts";
import { createInspectors } from "./inspectors.ts";
import { registerResearch } from "./research.ts";

const COMMAND = "wealthFarm.manager.open";
const INBOX = "wealthFarm.manager.inbox";
const OPEN_REPORT = "wealthFarm.manager.openReport";
const REFRESH = "wealthFarm.manager.refresh";
const SEARCH = "wealthFarm.manager.search";
const FILTER = "wealthFarm.manager.filter";
const SET_PAGE = "wealthFarm.manager.setPage";
const SELECT_TARGET = "wealthFarm.manager.selectTarget";
const profiles = { formal: "正式 / 工作区绑定", calendar: "本地日历知会", pilot: "历史试点" } as const;
type Profile = keyof typeof profiles;
const PAGE_SIZE = 20;
const AVAILABLE = "wealthFarm.manager.available";
const MARKERS = ["manager.ps1", "src/ai_harness/manager/config.example.json", "agent_loop/package.json"] as const;
const statusLabels: Record<ReportStatus, string> = { "awaiting-review": "待审", "for-info": "知会", reviewed: "已记录审阅", acknowledged: "已处理", closed: "已关闭", discarded: "已弃用" };
const groupLabels: Record<ReportGroup, string> = { active: "进行中", completed: "已完成" };

async function isProject(folder: vscode.WorkspaceFolder): Promise<boolean> {
  if (!["file", "vscode-remote"].includes(folder.uri.scheme)) return false;
  const uris = MARKERS.map((marker) => vscode.Uri.joinPath(folder.uri, marker));
  try {
    const stats = await Promise.all(uris.map((uri) => vscode.workspace.fs.stat(uri)));
    if (stats.some(({ type }) => type !== vscode.FileType.File) || stats[2].size > 64 * 1024) return false;
    const json = JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(uris[2])).toString("utf8"));
    return json?.name === "agent-loop";
  } catch { return false; }
}

function targetFor(folder: vscode.WorkspaceFolder, multiple: boolean, profile: Profile): Target | undefined {
  const setting = profile === "calendar" ? "calendarTargets" : "workspaceTargets";
  const entries = vscode.workspace.getConfiguration("wealthFarm.manager").inspect<Record<string, unknown>>(setting)?.globalValue ?? {};
  const selected = Object.entries(entries).find(([root]) => root.replace(/\//g, "\\").replace(/\\$/, "").toLowerCase() ===
    folder.uri.fsPath.replace(/\\$/, "").toLowerCase());
  if (profile === "pilot") return multiple ? undefined : DEFAULT_TARGET;
  return selected ? validateTarget(selected[1]) : multiple ? undefined : profile === "calendar" ? CALENDAR_TARGET : FORMAL_TARGET;
}

function html(webview: vscode.Webview, extension: vscode.Uri, report: string, task = "", run = "", writable = false, calendar = false): string {
  const script = webview.asWebviewUri(vscode.Uri.joinPath(extension, "dist", "webview.js"));
  const styles = webview.asWebviewUri(vscode.Uri.joinPath(extension, "media", "review.css"));
  const nonce = randomBytes(18).toString("base64");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'">
    <link rel="stylesheet" href="${styles}"><title>Manager 审阅</title></head>
    <body><main id="app" data-report="${report}" data-task="${task}" data-run="${run}" data-writable="${writable}" data-calendar="${calendar}"></main><script nonce="${nonce}" src="${script}"></script></body></html>`;
}

type ReviewPanel = { panel: vscode.WebviewPanel; root: string; rootCount: number; report: string; binding: string; abort: AbortController };
type InboxItem = { kind: "root"; folder: vscode.WorkspaceFolder } | { kind: "report"; root: string; binding: string; report: ReportSummary } |
  { kind: "group"; folder: vscode.WorkspaceFolder; group: ReportGroup } | { kind: "message"; label: string; error?: boolean } |
  { kind: "page"; label: string; root: string; binding: string; group: ReportGroup; offset: number };

export function activate(context: vscode.ExtensionContext): void {
  registerResearch(context, isProject);
  let roots: vscode.WorkspaceFolder[] = [];
  let profile: Profile = "formal";
  const resolveTarget = (folder: vscode.WorkspaceFolder, matches: readonly vscode.WorkspaceFolder[]): Target | undefined => {
    const target = targetFor(folder, matches.length > 1, profile);
    if (target && !matches.some((match) => match.uri.toString() !== folder.uri.toString() && targetFor(match, true, profile)?.config === target.config)) return target;
  };
  const panels = new Map<string, ReviewPanel>();
  const offsets = new Map<string, number>();
  const inspectors = createInspectors(context, (webview, report, task, run) => html(webview, context.extensionUri, report, task, run));
  let status: ReportStatus | undefined;
  let query = "";
  const closePanels = () => {
    for (const { panel } of panels.values()) panel.dispose();
  };
  let generation = 0;
  const changed = new vscode.EventEmitter<InboxItem | undefined>();
  const supported = () => vscode.workspace.isTrusted && process.platform === "win32";
  const matchingRoots = async () => {
    const folders = supported() ? vscode.workspace.workspaceFolders ?? [] : [];
    const matches = await Promise.all(folders.map(isProject));
    return folders.filter((_folder, index) => matches[index]);
  };
  const refreshOverview = createOverview(context, { roots: () => supported() ? roots : [], canControl: () => profile !== "calendar", target: async (folder) => {
    const matches = await matchingRoots();
    return matches.some((choice) => choice.uri.toString() === folder.uri.toString()) ? resolveTarget(folder, matches) : undefined;
  } });
  const refresh = async (): Promise<void> => {
    const current = ++generation;
    const matches = await matchingRoots();
    if (current !== generation) return;
    roots = matches;
    for (const state of panels.values()) {
      if (!roots.some((folder) => folder.uri.toString() === state.root) || roots.length !== state.rootCount) state.panel.dispose();
    }
    await vscode.commands.executeCommand("setContext", AVAILABLE, roots.length > 0);
    changed.fire(undefined);
    refreshOverview();
  };

  const openReport = async (root: unknown, id: unknown, binding: unknown) => {
    if (!supported()) {
      void vscode.window.showWarningMessage("Manager 审阅需要受信任的 Windows 扩展宿主及本机 WSL。");
      return;
    }
    let initial: ReviewRequest;
    try { initial = parseReviewRequest({ version: REVIEW_VERSION, op: "getReport", id }); }
    catch { return; }
    if (initial.op !== "getReport" || typeof root !== "string") return;
    const choices = await matchingRoots();
    const folder = choices.find((folder) => folder.uri.toString() === root);
    if (!folder || !supported()) return;
    const selected = resolveTarget(folder, choices);
    if (!selected || targetKey(selected) !== binding) return;
    const key = JSON.stringify([root, binding, initial.id]);
    const existing = panels.get(key);
    if (existing) { existing.panel.reveal(); return; }
    const panel = vscode.window.createWebviewPanel("wealthFarm.manager.review", `Manager · ${initial.id}`, vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [
        vscode.Uri.joinPath(context.extensionUri, "dist"), vscode.Uri.joinPath(context.extensionUri, "media"),
      ] });
    const state: ReviewPanel = { panel, root, rootCount: choices.length, report: initial.id, binding: targetKey(selected), abort: new AbortController() };
    panels.set(key, state);
    const isOpen = () => panels.get(key) === state && supported();
    let saving = false;
    let inFlight = 0;
    let evidence: Evidence[] = [];
    let locator: ReturnType<typeof calendarLocator>;
    const receiver = panel.webview.onDidReceiveMessage(async (message: unknown) => {
      if (!isOpen() || !message || typeof message !== "object") return;
      const data = message as Record<string, unknown>;
      if (data.kind === "copyCalendar") {
        if (profile !== "calendar" || !locator) return;
        try {
          await vscode.env.clipboard.writeText(`请仅在 Windows 本地通过 manager.ps1 calendar-resolve 定位原执行计划节点。使用生成知会时的本地数据库、用户及密钥文件，不把定位结果发给 Manager；只读，不修改计划。\n-CalendarLocator ${locator.id} -CalendarAt ${locator.at}`);
          vscode.window.setStatusBarMessage("已复制本地日历定位参数。", 3000);
        } catch { void vscode.window.showWarningMessage("未能复制日历定位参数。"); }
        return;
      }
      if (data.kind === "openTask" || data.kind === "openFile" || data.kind === "openDiff") {
        if (inFlight >= 3) return;
        inFlight += 1;
        try {
          const matches = await matchingRoots();
          if (!isOpen() || matches.length !== state.rootCount || !matches.some((match) => match.uri.toString() === state.root)) return;
          const target = resolveTarget(folder, matches);
          if (!target || targetKey(target) !== state.binding) return;
          const scope = { folder, target, report: state.report, signal: state.abort.signal, valid: isOpen };
          if (data.kind === "openTask") {
            const task = parseReviewRequest({ version: REVIEW_VERSION, op: "getTask", id: state.report, task: data.task, run: data.run });
            if (task.op === "getTask") await inspectors.openTask(task, scope, panel.viewColumn ?? vscode.ViewColumn.Active);
          } else await inspectors.fileAction(data, scope, evidence);
        } catch { void vscode.window.showWarningMessage("无法打开工作区文件或任务详情。"); }
        finally { inFlight -= 1; }
        return;
      }
      if (Object.keys(data).some((key) => !["requestId", "request"].includes(key)) ||
          typeof data.requestId !== "number" || !Number.isSafeInteger(data.requestId) || data.requestId < 1) return;
      const requestId = data.requestId;
      const reply = (response: unknown) => {
        if (isOpen()) void panel.webview.postMessage({ requestId, response });
      };
      let request: ReviewRequest;
      try { request = parseReviewRequest(data.request); }
      catch { return reply(reviewFailure("invalid_request", "审阅请求无效。")); }
      if ((request.op !== "getReport" && request.op !== "saveReview") || request.id !== state.report) return reply(reviewFailure("invalid_request", "此编辑页只允许操作当前报告。"));
      if (saving || inFlight >= 3) return reply(reviewFailure("unavailable", "已有请求正在处理。"));
      inFlight += 1;
      if (request.op === "saveReview") saving = true;
      try {
        const matches = await matchingRoots();
        if (!isOpen()) return;
        if (matches.length !== state.rootCount || !matches.some((match) => match.uri.toString() === state.root)) {
          panel.dispose();
          void refresh();
          return;
        }
        const target = resolveTarget(folder, matches);
        if (!target || targetKey(target) !== state.binding) return reply(reviewFailure("config_unavailable", "Manager 实例已改变，请从列表重新打开报告。"));
        if (request.op === "saveReview") {
          if (profile !== "formal" || target.config === DEFAULT_TARGET.config) return reply(reviewFailure("unavailable", "历史试点和日历知会只读。"));
          const current = await requestWsl(target, { version: REVIEW_VERSION, op: "getOverview" }, state.abort.signal);
          if (!isOpen()) return;
          if (!current.ok || current.data.consoleRevision !== 1) return reply(reviewFailure("unavailable", "旧运行时只读。同步运行时后再提交审阅。"));
          if (!current.data.reviewHandoff && !request.decisions.length && !request.comment) {
            return reply(reviewFailure("unavailable", "当前运行时不支持空审阅。请在 Manager 停机后同步运行时。"));
          }
        }
        const response = await requestWsl(target, request, state.abort.signal);
        if (response.ok && response.op === "getReport" && "title" in response.data && isOpen()) {
          panel.title = response.data.title;
          evidence = response.data.evidence;
          locator = calendarLocator(response.data);
        }
        if (response.ok && response.op === "saveReview" && "report" in response.data) evidence = response.data.report.evidence;
        reply(response);
        if (request.op === "saveReview" && response.ok) changed.fire(undefined);
      } catch { reply(reviewFailure("unavailable", "无法完成本地审阅请求。")); }
      finally {
        if (request.op === "saveReview") saving = false;
        inFlight -= 1;
      }
    });
    panel.onDidDispose(() => {
      state.abort.abort();
      if (panels.get(key) === state) panels.delete(key);
      receiver.dispose();
    });
    panel.webview.html = html(panel.webview, context.extensionUri, initial.id, "", "", profile === "formal" && selected.config !== DEFAULT_TARGET.config, profile === "calendar");
  };

  const groups = (folder: vscode.WorkspaceFolder): InboxItem[] => (status ? [reportGroup(status)] : ["active", "completed"] as const)
    .map((group) => ({ kind: "group", folder, group }));
  const pageKey = (root: string, group: ReportGroup) => `${root}/${group}`;
  const loadReports = async (folder: vscode.WorkspaceFolder, group: ReportGroup): Promise<InboxItem[]> => {
    const matches = await matchingRoots();
    const root = folder.uri.toString();
    if (!supported() || !matches.some((match) => match.uri.toString() === root)) return [];
    const target = resolveTarget(folder, matches);
    if (!target) return [{ kind: "message", label: "缺少独立的审阅配置。检查机器级目标设置。", error: true }];
    const binding = targetKey(target);
    const offset = offsets.get(pageKey(root, group)) ?? 0;
    const response = await requestWsl(target, { version: REVIEW_VERSION, op: "listReports", group, status, query, limit: PAGE_SIZE, offset }, new AbortController().signal);
    if (binding !== targetKey(resolveTarget(folder, matches))) return [];
    if (!response.ok && response.error.code === "invalid_request") return [{ kind: "message", label: "WSL 运行时尚不支持报告分组，请更新运行时。", error: true }];
    if (!response.ok) return [{ kind: "message", label: response.error.code === "config_unavailable" ?
      "WSL 审阅配置缺失或不可读。请检查 Manager 配置。" : response.error.message, error: true }];
    const { reports, nextOffset, windowLimited } = response.data;
    const items: InboxItem[] = reports.map((report) => ({ kind: "report", root, binding, report }));
    if (!reports.length) items.push({ kind: "message", label: "没有匹配的报告" });
    if (offset > 0) items.push({ kind: "page", label: "上一页", root, binding, group, offset: Math.max(0, offset - PAGE_SIZE) });
    if (nextOffset !== null) items.push({ kind: "page", label: "下一页", root, binding, group, offset: nextOffset });
    if (windowLimited) items.push({ kind: "message", label: `仅查询最近 ${SEARCH_WINDOW} 份报告` });
    return items;
  };

  const syncRoots = () => { void refresh(); };
  const inbox = vscode.window.createTreeView<InboxItem>(INBOX, { treeDataProvider: {
    onDidChangeTreeData: changed.event,
    async getChildren(item) {
      if (item?.kind === "root") return groups(item.folder);
      if (item?.kind === "group") return loadReports(item.folder, item.group);
      if (item || !supported()) return [];
      if (roots.length === 1) return groups(roots[0]);
      return roots.map((folder) => ({ kind: "root", folder }));
    },
    getTreeItem(item) {
      if (item.kind === "root") {
        const node = new vscode.TreeItem(item.folder.name, vscode.TreeItemCollapsibleState.Collapsed);
        node.id = item.folder.uri.toString();
        node.tooltip = item.folder.uri.fsPath;
        node.iconPath = new vscode.ThemeIcon("folder");
        return node;
      }
      if (item.kind === "message") {
        const node = new vscode.TreeItem(item.label);
        node.tooltip = item.label;
        node.iconPath = new vscode.ThemeIcon(item.error ? "warning" : "inbox");
        return node;
      }
      if (item.kind === "group") {
        const expanded = item.group === "active" || Boolean(status || query);
        const node = new vscode.TreeItem(groupLabels[item.group], expanded ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
        node.id = `${pageKey(item.folder.uri.toString(), item.group)}/${expanded ? "open" : "closed"}`;
        node.iconPath = new vscode.ThemeIcon(item.group === "active" ? "inbox" : "archive");
        return node;
      }
      if (item.kind === "page") {
        const node = new vscode.TreeItem(item.label);
        node.iconPath = new vscode.ThemeIcon(item.label === "下一页" ? "chevron-down" : "chevron-up");
        node.command = { command: SET_PAGE, title: item.label, arguments: [item.root, item.group, item.offset, item.binding] };
        return node;
      }
      const { report } = item;
      const node = new vscode.TreeItem(report.title);
      node.id = JSON.stringify([item.root, item.binding, report.id]);
      node.description = reportGroup(report.status) === "active" && report.pendingDecisions ? `${report.pendingDecisions} 项待决定` : statusLabels[report.status];
      node.tooltip = `${report.title}\n${report.id} · ${report.updated.slice(0, 10)}`;
      node.iconPath = new vscode.ThemeIcon("file-text");
      node.command = { command: OPEN_REPORT, title: "打开报告", arguments: [item.root, report.id, item.binding] };
      return node;
    },
  } });
  const resetQuery = () => {
    offsets.clear();
    inbox.description = [profiles[profile], status ? statusLabels[status] : "全部状态", query].filter(Boolean).join(" · ");
    changed.fire(undefined);
  };
  context.subscriptions.push(
    inbox, changed,
    vscode.commands.registerCommand(COMMAND, () => vscode.commands.executeCommand(`${INBOX}.focus`)),
    vscode.commands.registerCommand(OPEN_REPORT, openReport),
    vscode.commands.registerCommand(REFRESH, syncRoots),
    vscode.commands.registerCommand(SELECT_TARGET, async () => {
      if (!supported() || !roots.length) return;
      const selected = await vscode.window.showQuickPick((Object.keys(profiles) as Profile[]).filter((value) => value !== "pilot" || roots.length === 1)
        .map((value) => ({ label: profiles[value], value, description: value === profile ? "当前" : undefined })), { placeHolder: "选择 Manager 实例" });
      if (!selected || selected.value === profile) return;
      closePanels();
      profile = selected.value;
      resetQuery();
      refreshOverview();
    }),
    vscode.commands.registerCommand(SET_PAGE, (root: unknown, group: unknown, offset: unknown, binding: unknown) => {
      const folder = roots.find((folder) => folder.uri.toString() === root);
      if (!supported() || typeof root !== "string" || !folder || !binding || binding !== targetKey(resolveTarget(folder, roots)) ||
            (group !== "active" && group !== "completed") || typeof offset !== "number" || !Number.isInteger(offset) || offset < 0 || offset >= SEARCH_WINDOW) return;
          offsets.set(pageKey(root, group), offset);
      changed.fire(undefined);
    }),
    vscode.commands.registerCommand(SEARCH, async () => {
      if (!supported() || !roots.length) return;
      const value = await vscode.window.showInputBox({ prompt: "搜索标题、正文或决定，留空清除搜索", value: query,
        validateInput: (value) => value.length > 120 ? "最多 120 个字符" : undefined });
      if (value !== undefined) { query = value.trim(); resetQuery(); }
    }),
    vscode.commands.registerCommand(FILTER, async () => {
      if (!supported() || !roots.length) return;
      const choice = await vscode.window.showQuickPick([{ label: "全部状态", value: undefined },
        ...REPORT_STATUSES.map((value) => ({ label: statusLabels[value], value }))], { placeHolder: "筛选报告状态" });
      if (choice) { status = choice.value; resetQuery(); }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => { closePanels(); offsets.clear(); syncRoots(); }),
    vscode.workspace.onDidGrantWorkspaceTrust(syncRoots),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration("wealthFarm.manager.workspaceTargets") && !event.affectsConfiguration("wealthFarm.manager.calendarTargets")) return;
      closePanels();
      resetQuery();
      refreshOverview();
    }),
    { dispose: () => { closePanels(); void vscode.commands.executeCommand("setContext", AVAILABLE, false); } },
  );
  for (const marker of MARKERS) {
    const watcher = vscode.workspace.createFileSystemWatcher(`**/${marker}`);
    context.subscriptions.push(watcher, watcher.onDidCreate(syncRoots), watcher.onDidDelete(syncRoots), watcher.onDidChange(syncRoots));
  }
  resetQuery();
  syncRoots();
}