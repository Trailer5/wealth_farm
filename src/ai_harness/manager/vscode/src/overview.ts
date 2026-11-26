import * as vscode from "vscode";
import { REVIEW_VERSION, type ControlManager, type ManagerOverview } from "../../review_contract/protocol.ts";
import { DEFAULT_TARGET, requestWsl, type Target } from "./wsl.ts";

const VIEW = "wealthFarm.manager.overview";
const labels: Record<ManagerOverview["state"], string> = {
  running: "运行中", waiting: "等待唤醒", paused: "已暂停", starting: "启动中", stopping: "停止中", stopped: "已停止", failed: "服务失败", unavailable: "状态不可用",
};
const commands = { wake: "立即唤醒", start: "启动 Manager", stop: "停止 Manager" } as const;
type Row = { label: string; icon: string; description?: string; children?: Row[]; folder?: vscode.WorkspaceFolder };
type Dependencies = { roots: () => readonly vscode.WorkspaceFolder[]; target: (folder: vscode.WorkspaceFolder) => Promise<Target | undefined>; canControl: () => boolean };

function date(value: string | null): string {
  return value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : "—";
}

function rowsFor(overview: ManagerOverview): Row[] {
  const { state, running, queued, concurrency, cacheHit, cacheCoverage, sampledRuns, missingUsageRuns, missingCacheMetricRuns, lastCycle, nextWake } = overview;
  const percent = (rate: number | null) => rate === null ? "无数据" : new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 }).format(rate);
  return [
    { label: "宿主审阅协议", description: overview.consoleRevision === 1 ? "当前 · 1" : "旧版 · 不允许控制", icon: "versions" },
    ...(overview.runtime ? [{ label: "部署指纹", description: overview.runtime.sha256, icon: "fingerprint" },
      { label: "同步时 Git HEAD", description: `${overview.runtime.sourceHead} · ${overview.runtime.sourceState === "modified" ? "含工作区改动" : "干净"}`, icon: "git-commit" }] : []),
    { label: labels[state], icon: state === "running" ? "sync~spin" : state === "waiting" ? "clock" : state === "failed" || state === "unavailable" ? "warning" : "circle-outline" },
    { label: "最近一轮", description: date(lastCycle), icon: "history" },
    { label: "下次唤醒", description: date(nextWake), icon: "watch" },
    { label: "Worker", icon: "server-process", description: `${running.length}/${concurrency} 运行 · ${queued} 排队`, children: [
      ...running.map((task) => ({ label: task, icon: "run" })),
      { label: "缓存命中率（已上报）", description: percent(cacheHit), icon: "database" },
      { label: "已知输入覆盖率", description: percent(cacheCoverage), icon: "graph" },
      { label: "近 7 天已结束运行（样本）", description: String(sampledRuns), icon: "history" },
      ...(missingUsageRuns === undefined ? [] : [{ label: "无用量数据的运行", description: String(missingUsageRuns), icon: "graph" }]),
      ...(missingCacheMetricRuns === undefined ? [] : [{ label: "有用量但无缓存数据的运行", description: String(missingCacheMetricRuns), icon: "graph" }]),
    ] },
  ];
}

export function createOverview(context: vscode.ExtensionContext, dependencies: Dependencies): () => void {
  const changed = new vscode.EventEmitter<Row | undefined>();
  const lifecycle = new AbortController();
  let busy = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const refresh = () => changed.fire(undefined);
  async function getRows(folder: vscode.WorkspaceFolder): Promise<Row[]> {
    const target = await dependencies.target(folder);
    if (!target) return [{ label: "缺少可用的 Manager 配置", icon: "warning" }];
    const result = await requestWsl(target, { version: REVIEW_VERSION, op: "getOverview" }, lifecycle.signal);
    if (!result.ok) return [{ label: result.error.code === "invalid_request" ? "运行时尚不支持概览，请更新运行时" : result.error.message, icon: "warning" }];
    return [{ label: "目标配置", description: target.config, icon: "server-environment" },
      { label: "部署目录", description: target.runtimeRoot, icon: "folder" }, ...rowsFor(result.data)];
  }
  const view = vscode.window.createTreeView<Row>(VIEW, { treeDataProvider: {
    onDidChangeTreeData: changed.event,
    async getChildren(item) {
      if (item?.folder) return getRows(item.folder);
      if (item) return item.children ?? [];
      const roots = dependencies.roots();
      if (roots.length === 1) return getRows(roots[0]);
      return roots.map((folder) => ({ label: folder.name, icon: "folder", folder }));
    },
    getTreeItem(row) {
      const state = row.folder ? vscode.TreeItemCollapsibleState.Collapsed : row.children ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None;
      const item = new vscode.TreeItem(row.label, state);
      item.iconPath = new vscode.ThemeIcon(row.icon);
      item.description = row.description;
      item.tooltip = row.folder?.uri.fsPath ?? [row.label, row.description].filter(Boolean).join(" · ");
      if (row.folder) item.id = row.folder.uri.toString();
      return item;
    },
  } });
  async function control(action: ControlManager["action"]): Promise<void> {
    if (busy) return;
    if (!dependencies.canControl()) return void vscode.window.showWarningMessage("日历知会不运行 Manager 服务。");
    busy = true;
    try {
      const roots = dependencies.roots();
      const folder = roots.length < 2 ? roots[0] : (await vscode.window.showQuickPick(roots.map((root) => ({ label: root.name, description: root.uri.fsPath, root })),
        { placeHolder: "选择 Manager 工作区" }))?.root;
      if (!folder) return;
      const target = await dependencies.target(folder);
      if (!target) return void vscode.window.showWarningMessage("当前工作区没有可用的 Manager 配置。");
      if (action === "start" || (action === "wake" && target.config === DEFAULT_TARGET.config)) {
        return void vscode.window.showWarningMessage("侧栏不启动 Manager 或唤醒历史试点。正式启动需显式指定配置和服务。");
      }
      const current = await requestWsl(target, { version: REVIEW_VERSION, op: "getOverview" }, lifecycle.signal);
      if (!current.ok) return void vscode.window.showWarningMessage(current.error.message);
      if (current.data.consoleRevision !== 1) return void vscode.window.showWarningMessage("旧运行时不能从侧栏执行控制，请先同步运行时。");
      if (!(action === "wake" ? current.data.canWake : current.data.canStop)) {
        return void vscode.window.showWarningMessage(`当前状态不允许${commands[action]}。`);
      }
      const confirm = action === "stop" ? await vscode.window.showWarningMessage("停止 Manager 会结束本轮调度，并可能中断仍在运行的 Worker。", { modal: true }, "停止") : "继续";
      if (!confirm) return;
      const latest = await dependencies.target(folder);
      if (!dependencies.canControl() || latest?.config !== target.config || latest.runtimeRoot !== target.runtimeRoot) return;
      const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: commands[action] }, () =>
        requestWsl(target, { version: REVIEW_VERSION, op: "controlManager", action }, lifecycle.signal));
      if (!result.ok) void vscode.window.showWarningMessage(result.error.message);
      else void vscode.window.showInformationMessage(`已请求${commands[action]}。`);
    } finally {
      busy = false;
      refresh();
      if (timer) clearTimeout(timer);
      if (!lifecycle.signal.aborted) timer = setTimeout(refresh, 2_000);
    }
  }
  const poll = setInterval(() => { if (view.visible && !busy) refresh(); }, 20_000);
  context.subscriptions.push(view, changed, view.onDidChangeVisibility(({ visible }) => { if (visible) refresh(); }),
    vscode.commands.registerCommand(`${VIEW}.refresh`, refresh),
    ...(["wake", "stop"] as const).map((action) => vscode.commands.registerCommand(`${VIEW}.${action}`, () => control(action))),
    { dispose: () => { lifecycle.abort(); clearInterval(poll); if (timer) clearTimeout(timer); } });
  return refresh;
}