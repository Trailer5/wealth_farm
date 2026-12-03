import { spawn } from "node:child_process";
import path from "node:path";
import { parseReviewResponse, REQUEST_BYTES, RESPONSE_BYTES, reviewFailure, type ReviewRequest, type ReviewResponse } from "../../review_contract/protocol.ts";

export type Target = { config: string; runtimeRoot: string };
export const DEFAULT_TARGET: Target = { config: "/etc/wealth-farm/manager.json", runtimeRoot: "/opt/wealth-farm/agent_loop" };
export const FORMAL_TARGET: Target = { ...DEFAULT_TARGET, config: "/etc/wealth-farm/manager-formal/manager.json" };
export const CALENDAR_TARGET: Target = { ...DEFAULT_TARGET, config: "/etc/wealth-farm/manager-calendar/manager.json" };
export function targetKey(target: Target | undefined): string {
  return target ? JSON.stringify([target.config, target.runtimeRoot]) : "";
}

export function validateTarget(value: unknown): Target | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { config, runtimeRoot = DEFAULT_TARGET.runtimeRoot } = value as Record<string, unknown>;
  const absolute = (value: unknown): value is string => typeof value === "string" && /^\/[\w./-]+$/.test(value) &&
    value.trim() === value && path.posix.normalize(value) === value && !value.startsWith("/mnt/");
  if (!absolute(config) || !absolute(runtimeRoot) || !runtimeRoot.endsWith("/agent_loop")) return undefined;
  return { config, runtimeRoot };
}

export async function requestWsl<Op extends ReviewRequest["op"]>(target: Target, request: ReviewRequest & { op: Op }, signal: AbortSignal): Promise<ReviewResponse<Op>> {
  if (process.platform !== "win32" || !process.env.SystemRoot || signal.aborted) return reviewFailure("unavailable", "当前宿主不能调用 Windows WSL。");
  const input = Buffer.from(JSON.stringify(request), "utf8");
  if (input.length > REQUEST_BYTES) return reviewFailure("invalid_request", "本次审阅内容超过提交上限。");
  return new Promise((resolve) => {
    const executable = path.win32.join(process.env.SystemRoot!, "System32", "wsl.exe");
    const entry = path.posix.join(path.posix.dirname(target.runtimeRoot), "src/ai_harness/manager/runtime/main.ts");
    const subprocess = spawn(executable, ["--distribution", "Ubuntu-24.04", "--user", "root", "--cd", "/", "--exec",
      "/usr/local/bin/node", "--experimental-strip-types", "--disable-warning=ExperimentalWarning", entry,
      "manager", "owner-review", "--config", target.config], { shell: false, windowsHide: true, stdio: ["pipe", "pipe", "ignore"], signal });
    const chunks: Buffer[] = [];
    let bytes = 0;
    const finish = (reply: ReviewResponse<Op>) => { clearTimeout(timer); resolve(reply); };
    const timer = setTimeout(() => {
      subprocess.kill();
      finish(reviewFailure("timeout", request.op === "controlManager" ? "Manager 控制请求超时，请刷新运行状态确认。" :
        request.op === "saveReview" ? "WSL 调用超时。提交状态未确认，先刷新报告。" : "WSL 读取超时，请刷新后重试。"));
    }, request.op === "controlManager" ? 25_000 : 12_000);
    subprocess.on("error", (error: NodeJS.ErrnoException) => finish(reviewFailure("unavailable", error.code === "ENOENT" ?
      "Windows 扩展宿主找不到 wsl.exe。" : "Windows 扩展宿主无法启动 wsl.exe。")));
    subprocess.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") finish(reviewFailure("unavailable", "无法向 WSL 审阅入口发送请求。"));
    });
    subprocess.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > RESPONSE_BYTES) {
        subprocess.kill();
        finish(reviewFailure("unavailable", "报告响应超过审阅上限。"));
      } else chunks.push(chunk);
    });
    subprocess.on("close", (code) => {
      let value: unknown;
      try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
      catch { value = undefined; }
      if (code !== 0) {
        const legacy = value as { kind?: unknown; error?: unknown } | undefined;
        if (legacy?.kind === "error" && legacy.error === "unknown manager command; use manager --help") {
          return finish(reviewFailure("unavailable", "WSL 运行时缺少 owner-review。请在 Manager 停止时运行 .\\manager.ps1 sync-runtime，再刷新报告。"));
        }
        return finish(reviewFailure("unavailable", code === 127 ? "WSL 无法启动部署使用的 Node。请检查 /usr/local/bin/node。" :
          `WSL 审阅命令未成功退出（${code ?? "已终止"}）。请确认 Ubuntu-24.04 和已部署运行时。`));
      }
      try { finish(parseReviewResponse(value, request.op)); }
      catch { finish(reviewFailure("unavailable", "WSL 审阅入口返回了不兼容的数据，请同步运行时。")); }
    });
    subprocess.stdin.end(input);
  });
}