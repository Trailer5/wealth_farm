import { spawn } from "node:child_process";
import path from "node:path";
import { WorkspacePathError, type Workspace } from "../workspace/workspace.ts";

export type CommandRequest = {
  readonly argv: readonly string[];
  // Absolute host path inside the workspace.
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly stdoutFd?: number;
  readonly env?: Readonly<Record<string, string>>;
};

export type CommandResult = {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly outputTruncated: boolean;
  readonly durationMs: number;
};

export type CommandExecutor = {
  readonly name: string;
  readonly environmentNotes?: readonly string[];
  // Must terminate everything it started when the signal aborts or the timeout passes.
  run(workspace: Workspace, request: CommandRequest, signal: AbortSignal): Promise<CommandResult>;
  withWorkspaceFiles?<Result>(workspace: Workspace, access: () => Promise<Result>): Promise<Result>;
  release?(workspace: Workspace): Promise<void>;
  // Removes sandboxes left behind by host processes that no longer exist; returns their names.
  cleanupOrphans?(): Promise<string[]>;
};

export class BoundedOutput {
  readonly #chunks: Buffer[] = [];
  readonly #limit: number;
  #stored = 0;
  truncated = false;

  constructor(limit: number) {
    this.#limit = limit;
  }

  push(chunk: Buffer): void {
    const room = this.#limit - this.#stored;
    if (room <= 0) {
      this.truncated = true;
      return;
    }
    const kept = chunk.length > room ? chunk.subarray(0, room) : chunk;
    if (kept.length < chunk.length) this.truncated = true;
    this.#chunks.push(kept);
    this.#stored += kept.length;
  }

  text(): string {
    return Buffer.concat(this.#chunks).toString("utf8");
  }
}

export const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function validateEnv(env: Readonly<Record<string, string>> | undefined): [string, string][] {
  const entries = Object.entries(env ?? {});
  for (const [key] of entries) {
    if (!ENV_NAME_PATTERN.test(key)) throw new TypeError(`invalid environment variable name: ${key}`);
  }
  return entries;
}

export function sandboxWorkdir(workspace: Workspace, cwd: string): string {
  const relative = path.relative(workspace.root, cwd);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new WorkspacePathError("cwd is outside the workspace");
  return path.posix.join(workspace.mountPath, relative.split(path.sep).join("/"));
}

export const HOME_DIRECTORY = ".home";

// User-level installs and caches live in the workspace home, so they persist with the workspace and never touch the system.
export function workspaceHomeEnv(workspace: Workspace, basePath: string): Record<string, string> {
  const home = path.posix.join(workspace.mountPath, HOME_DIRECTORY);
  return {
    HOME: home,
    PATH: `${home}/.local/bin:${home}/.npm-global/bin:${basePath}`,
    XDG_CACHE_HOME: `${home}/.cache`,
    PIP_USER: "1",
    PIP_BREAK_SYSTEM_PACKAGES: "1",
    NPM_CONFIG_PREFIX: `${home}/.npm-global`,
  };
}

export async function ensureWorkspaceHome(workspace: Workspace): Promise<void> {
  await workspace.ensureDirectory(path.join(workspace.root, HOME_DIRECTORY));
}

export function runProcess(binary: string, args: readonly string[]): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn(binary, args, { stdio: ["ignore", "pipe", "ignore"] });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.on("error", () => resolve({ code: null, stdout }));
    child.on("close", (code) => resolve({ code, stdout }));
  });
}

const KILL_GRACE_MS = 10_000;

export type SupervisedProcess = {
  readonly binary: string;
  readonly args: readonly string[];
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly stdoutFd?: number;
  // Terminates the whole sandbox, not just the client process.
  stop(): Promise<unknown>;
  readonly unavailableMessage: string;
};

export function runSupervised(spec: SupervisedProcess, signal: AbortSignal): Promise<CommandResult> {
  const startedAt = performance.now();
  return new Promise<CommandResult>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const stdout = new BoundedOutput(spec.maxOutputBytes);
    const stderr = new BoundedOutput(spec.maxOutputBytes);
    const child = spawn(spec.binary, spec.args, { stdio: ["ignore", spec.stdoutFd ?? "pipe", "pipe"] });
    let timedOut = false;
    let stopping: Promise<unknown> | undefined;
    let graceTimer: NodeJS.Timeout | undefined;

    const stop = () => {
      stopping ??= spec
        .stop()
        .catch(() => undefined)
        .then(() => {
          if (child.exitCode === null && child.signalCode === null) {
            graceTimer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
          }
        });
      return stopping;
    };
    const timer = setTimeout(() => {
      timedOut = true;
      void stop();
    }, spec.timeoutMs);
    const onAbort = () => void stop();
    signal.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(new Error(`${spec.unavailableMessage}: ${error.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      signal.removeEventListener("abort", onAbort);
      const finish = () => {
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        resolve({
          exitCode: timedOut ? null : code,
          stdout: stdout.text(),
          stderr: stderr.text(),
          timedOut,
          outputTruncated: stdout.truncated || stderr.truncated,
          durationMs: Math.round(performance.now() - startedAt),
        });
      };
      // Report only after the sandbox is gone, even if only the client exited.
      if (stopping) void stopping.then(finish);
      else finish();
    });
  });
}
