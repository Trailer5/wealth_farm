import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { createInterface } from "node:readline";
import { cleanupOnExit } from "../core/ownership.ts";
import type { Usage } from "../core/types.ts";
import type { Task, ToolFailure } from "./types.ts";

// attachments: what attachment ids this worker accepts and what it receives for them; base: what starting points it accepts. Absent means none.
export type WorkerAgentInfo = { readonly name: string; readonly description: string; readonly attachments?: string; readonly base?: string; readonly continuation?: boolean };

export type WorkerRequest = { readonly task: Task; readonly runId: string; readonly input: string; readonly title?: string; readonly artifactDirectory?: string };

export type WorkerArtifact = { readonly name: string; readonly mediaType: string; readonly summary: string; readonly content: string; readonly truncated: boolean; readonly storedFile?: string };

export const WORKER_ARTIFACT_DIRECTORY_ENV = "AGENT_LOOP_WORKER_ARTIFACT_DIRECTORY";

export type WorkerOutcome = {
  readonly sessionResumed?: boolean;
  // The worker's final status (completed, max_tool_calls, model_error, ...); undefined when it produced no result.
  readonly status?: string;
  readonly answer: string;
  readonly inputCommit?: string;
  readonly error?: string;
  readonly turns?: number;
  readonly toolCalls?: number;
  readonly usage?: Usage;
  readonly artifacts: readonly WorkerArtifact[];
  readonly toolFailures: readonly ToolFailure[];
  // The worker refused the request before starting, e.g. {status: 409} while its session is busy.
  readonly rejected?: { readonly status: number; readonly error: string };
  readonly exitCode: number | null;
  readonly signal: string | null;
};

export type WorkerHandle = {
  readonly pid?: number;
  readonly done: Promise<WorkerOutcome>;
  // Asks the worker to stop, then kills its whole process tree after graceMs.
  stop(graceMs: number): void;
};

export type WorkerLauncher = {
  readonly agents: readonly WorkerAgentInfo[];
  start(request: WorkerRequest): WorkerHandle;
};

const MAX_ARTIFACT_CHARS = 2_000_000;
const MAX_TOOL_FAILURES = 20;

export function killProcessTree(pid: number, signal: NodeJS.Signals): void {
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => undefined);
    } else {
      process.kill(-pid, signal);
    }
  } catch {
    // Already gone.
  }
}

type RunLine = { kind?: unknown; [key: string]: unknown };

function recordFailure(failures: ToolFailure[], event: Record<string, unknown> | undefined): void {
  if (!event || failures.length >= MAX_TOOL_FAILURES) return;
  if (event.type === "subagent_event") return recordFailure(failures, event.event as Record<string, unknown> | undefined);
  if (event.type !== "tool_finished" || event.status === "succeeded") return;
  failures.push({ name: String(event.name), status: String(event.status), ...(typeof event.error === "string" ? { error: event.error.slice(0, 300) } : {}) });
}

export type ProcessWorkerOptions = {
  readonly cleanupRunner?: (pid: number) => Promise<unknown>;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly agents: readonly WorkerAgentInfo[];
  // The JSON request written to the worker's stdin.
  buildRequest(request: WorkerRequest): object;
  // Where the worker's stderr goes; omitted discards it.
  stderrFile?(request: WorkerRequest): string;
};

// Runs each task in its own process that speaks the run stream protocol: one JSON request on stdin,
// NDJSON lines (run, event, artifact, result, or a single error line) on stdout.
export class ProcessWorkerLauncher implements WorkerLauncher {
  readonly agents: readonly WorkerAgentInfo[];
  readonly #options: ProcessWorkerOptions;

  constructor(options: ProcessWorkerOptions) {
    this.#options = options;
    this.agents = options.agents;
  }

  start(request: WorkerRequest): WorkerHandle {
    const options = this.#options;
    const env: Record<string, string | undefined> = { ...options.env };
    if (request.artifactDirectory) env[WORKER_ARTIFACT_DIRECTORY_ENV] = request.artifactDirectory;
    else delete env[WORKER_ARTIFACT_DIRECTORY_ENV];
    const stderrPath = options.stderrFile?.(request);
    const stderrFd = stderrPath ? openSync(stderrPath, "a", 0o600) : undefined;
    let child: ChildProcess;
    try {
      child = spawn(options.command, [...options.args], {
        cwd: options.cwd,
        env: env as NodeJS.ProcessEnv,
        // Own process group, so the whole tree can be killed.
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", stderrFd ?? "ignore"],
        windowsHide: true,
      });
    } finally {
      if (stderrFd !== undefined) closeSync(stderrFd);
    }
    const pid = child.pid;
    const cleanup = cleanupOnExit(child, options.cleanupRunner);
    let exited = false;
    let stopRequested = false;
    let killTimer: NodeJS.Timeout | undefined;

    const done = new Promise<WorkerOutcome>((resolve) => {
      let status: string | undefined;
      let answer = "";
      let inputCommit: string | undefined;
      let sessionResumed: boolean | undefined;
      let error: string | undefined;
      let turns: number | undefined;
      let toolCalls: number | undefined;
      let usage: Usage | undefined;
      let rejected: { status: number; error: string } | undefined;
      let spawnError: string | undefined;
      const artifacts: WorkerArtifact[] = [];
      const toolFailures: ToolFailure[] = [];
      const lines = createInterface({ input: child.stdout! });
      lines.on("line", (text) => {
        let line: RunLine;
        try {
          line = JSON.parse(text) as RunLine;
        } catch {
          return;
        }
        if (line.kind === "event") recordFailure(toolFailures, line.event as Record<string, unknown>);
        else if (line.kind === "artifact") {
          const content = String(line.content ?? "");
          artifacts.push({
            name: String(line.name),
            mediaType: String(line.mediaType ?? "text/plain"),
            summary: String(line.summary ?? ""),
            content: content.slice(0, MAX_ARTIFACT_CHARS),
            truncated: Boolean(line.truncated) || content.length > MAX_ARTIFACT_CHARS,
            ...(request.artifactDirectory && typeof line.storedFile === "string" ? { storedFile: line.storedFile } : {}),
          });
        } else if (line.kind === "result") {
          status = String(line.status);
          sessionResumed = typeof line.sessionResumed === "boolean" ? line.sessionResumed : undefined;
          answer = String(line.finalText ?? "");
          inputCommit = typeof line.inputCommit === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(line.inputCommit) ? line.inputCommit : undefined;
          error = typeof line.error === "string" ? line.error : undefined;
          turns = typeof line.turns === "number" ? line.turns : undefined;
          toolCalls = typeof line.toolCalls === "number" ? line.toolCalls : undefined;
          usage = (line.usage as Usage | undefined) ?? undefined;
        } else if (line.kind === "error") {
          rejected = { status: Number(line.status), error: String(line.error ?? "") };
        }
      });
      child.stdin!.on("error", () => undefined);
      let closed = false;
      const finish = (exitCode: number | null, signal: string | null) => {
        if (closed) return;
        closed = true;
        exited = true;
        clearTimeout(killTimer);
        // Sandboxes the worker started may outlive it after a forced stop.
        if (stopRequested && pid !== undefined) killProcessTree(pid, "SIGKILL");
        const outcome: WorkerOutcome = {
          status,
          answer,
          ...(inputCommit ? { inputCommit } : {}),
          ...(sessionResumed !== undefined ? { sessionResumed } : {}),
          ...(error || spawnError ? { error: error ?? spawnError } : {}),
          turns,
          toolCalls,
          usage,
          artifacts,
          toolFailures,
          ...(rejected ? { rejected } : {}),
          exitCode,
          signal,
        };
        resolve(cleanup.then(() => outcome));
      };
      child.on("error", (cause) => {
        spawnError = cause.message;
        if (child.pid === undefined) finish(null, null);
      });
      child.on("close", (exitCode, signal) => finish(exitCode, signal));
    });

    child.stdin!.end(`${JSON.stringify(options.buildRequest(request))}\n`);
    return {
      ...(pid !== undefined ? { pid } : {}),
      done,
      stop(graceMs) {
        if (exited || pid === undefined) return;
        stopRequested = true;
        try {
          // The worker itself first, so it can cancel its run and release what it holds.
          process.kill(pid, "SIGTERM");
        } catch {
          // Already gone.
        }
        clearTimeout(killTimer);
        killTimer = setTimeout(() => {
          if (!exited) killProcessTree(pid, "SIGKILL");
        }, graceMs);
      },
    };
  }
}
