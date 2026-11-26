import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import * as vscode from "vscode";
import { isReviewFile, parseReviewRequest, REVIEW_VERSION, type Evidence, type GetTask } from "../../review_contract/protocol.ts";
import { requestWsl, type Target } from "./wsl.ts";

const SNAPSHOT_SCHEME = "wealth-farm-review";
type Scope = { folder: vscode.WorkspaceFolder; target: Target; report: string; signal: AbortSignal; valid: () => boolean };
type InspectorHtml = (webview: vscode.Webview, report: string, task: string, run?: string) => string;

function warn(text: string): void { void vscode.window.showWarningMessage(text); }

async function openWorkspaceFile(scope: Scope, file: string): Promise<void> {
  if (file.split("/").some((part) => /[<>"|?*]|[. ]$|^(?:con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(?:\.|$)/i.test(part))) {
    return warn("此路径不能在 Windows 工作区打开，请查看审阅快照。");
  }
  try {
    const root = await realpath(scope.folder.uri.fsPath);
    const resolved = await realpath(path.join(root, ...file.split("/")));
    const relative = path.relative(root, resolved);
    if (path.isAbsolute(relative) || !isReviewFile(relative.split(path.sep).join("/")) || !(await stat(resolved)).isFile()) throw new Error("Unavailable file");
    if (scope.valid()) await vscode.window.showTextDocument(vscode.Uri.file(resolved), { preview: true });
  } catch { warn("工作区中没有此文件，或路径超出了当前工作区。可查看已锁定的 diff。"); }
}

export function createInspectors(context: vscode.ExtensionContext, html: InspectorHtml) {
  const snapshots = new Map<string, string>();
  const tasks = new Map<string, { panel: vscode.WebviewPanel; group: string }>();
  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(SNAPSHOT_SCHEME, {
    provideTextDocumentContent: (uri) => snapshots.get(uri.toString()),
  }), vscode.workspace.onDidCloseTextDocument((document) => snapshots.delete(document.uri.toString())));

  async function fileAction(ui: Record<string, unknown>, scope: Scope, evidence: readonly Evidence[]): Promise<void> {
    const { file } = ui;
    if (!isReviewFile(file) || !scope.valid()) return;
    const match = evidence.find((item) => item.decisionId === ui.decision && item.reference === ui.reference && item.commit === ui.commit && item.files.includes(file));
    if (!match) return;
    if (ui.kind === "openFile") return openWorkspaceFile(scope, file);
    if (ui.kind !== "openDiff" || !match.commit) return;
    const request = parseReviewRequest({ version: REVIEW_VERSION, op: "getDiff", id: scope.report, decision: match.decisionId,
      reference: match.reference, commit: match.commit, file });
    if (request.op !== "getDiff") return;
    const response = await requestWsl(scope.target, request, scope.signal);
    if (!scope.valid()) return;
    if (!response.ok) return warn(response.error.message);
    const key = randomUUID();
    const before = vscode.Uri.from({ scheme: SNAPSHOT_SCHEME, authority: "base", path: `/${key}/${file}` });
    const after = before.with({ authority: "review" });
    snapshots.set(before.toString(), response.data.before ?? "");
    snapshots.set(after.toString(), response.data.after ?? "");
    try { await vscode.commands.executeCommand("vscode.diff", before, after, `${file}（锁定提交 ${match.commit.slice(0, 12)}）`, { preview: true }); }
    catch (error) { snapshots.delete(before.toString()); snapshots.delete(after.toString()); throw error; }
  }

  async function openTask(request: GetTask, direction: "right" | "down", scope: Scope, focusReport: () => void): Promise<void> {
    const group = JSON.stringify([scope.folder.uri.toString(), request.id, direction]);
    const key = JSON.stringify([group, request.task, request.run ?? null]);
    const existing = tasks.get(key);
    if (existing) { existing.panel.reveal(); return; }
    const result = await requestWsl(scope.target, request, scope.signal);
    if (!scope.valid()) return;
    if (!result.ok) return warn(result.error.message);
    const active = tasks.get(key);
    if (active) { active.panel.reveal(); return; }
    let column = [...tasks.values()].find((item) => item.group === group && item.panel.viewColumn !== undefined)?.panel.viewColumn;
    if (column === undefined) {
      focusReport();
      await vscode.commands.executeCommand(direction === "down" ? "workbench.action.newGroupBelow" : "workbench.action.newGroupRight");
      column = vscode.ViewColumn.Active;
    }
    if (!scope.valid()) return;
    const panel = vscode.window.createWebviewPanel("wealthFarm.manager.worker", `${request.task} · ${result.data.title}`, column,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [
        vscode.Uri.joinPath(context.extensionUri, "dist"), vscode.Uri.joinPath(context.extensionUri, "media"),
      ] });
    tasks.set(key, { panel, group });
    let resultForPanel = result;
    let useInitial = true;
    let busy = false;
    const abort = new AbortController();
    const close = () => panel.dispose();
    scope.signal.addEventListener("abort", close, { once: true });
    const childScope = { ...scope, signal: abort.signal, valid: () => scope.valid() && !abort.signal.aborted };
    const subscription = panel.webview.onDidReceiveMessage(async (message: unknown) => {
      if (!childScope.valid() || !message || typeof message !== "object") return;
      const data = message as Record<string, unknown>;
      if (data.kind === "closeTask") { close(); return; }
      if (busy) return;
      busy = true;
      try {
        if (data.kind === "openFile" || data.kind === "openDiff") return await fileAction(data, childScope, resultForPanel.data.evidence);
        if (typeof data.requestId !== "number" || !Number.isSafeInteger(data.requestId) || data.requestId < 1) return;
        const parsed = parseReviewRequest(data.request);
        if (parsed.op !== "getTask" || parsed.id !== request.id || parsed.task !== request.task || parsed.run !== request.run) return;
        const response = useInitial ? resultForPanel : await requestWsl(scope.target, request, abort.signal);
        useInitial = false;
        if (response.ok) resultForPanel = response;
        if (childScope.valid()) await panel.webview.postMessage({ requestId: data.requestId, response });
      } catch { warn("无法打开任务详情或文件。"); }
      finally { busy = false; }
    });
    panel.onDidDispose(() => { abort.abort(); scope.signal.removeEventListener("abort", close); subscription.dispose(); tasks.delete(key); });
    panel.webview.html = html(panel.webview, request.id, request.task, request.run);
  }

  return { openTask, fileAction };
}