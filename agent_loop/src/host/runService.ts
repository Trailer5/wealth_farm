import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { cleanupOnExit } from "../core/ownership.ts";
import type { RunRegistry, RunTicket } from "./runs.ts";
import { RunRequestError } from "./runs.ts";
import { jsonResponse, ndjsonResponse, readJsonRequest, RequestBodyError } from "./web.ts";

export type RunnerLine = { readonly kind: string; readonly [key: string]: unknown };
export type RunnerLauncher = (request: Record<string, unknown>, signal: AbortSignal) => AsyncGenerator<RunnerLine>;
export type RunnerCommand = {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly cleanupRunner?: (pid: number) => Promise<unknown>;
};

const KILL_GRACE_MS = 15_000;
const STDERR_TAIL_BYTES = 4_096;

export function createProcessLauncher(command: RunnerCommand): RunnerLauncher {
  return async function* launch(request, signal) {
    const child = spawn(command.command, command.args, { cwd: command.cwd, stdio: ["pipe", "pipe", "pipe"], env: command.env });
    const cleanup = cleanupOnExit(child, command.cleanupRunner);
    let stderrTail = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_BYTES);
    });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.on("close", (code, exitSignal) => resolve({ code, signal: exitSignal }));
      child.on("error", () => resolve({ code: null, signal: null }));
    });
    const terminate = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, KILL_GRACE_MS).unref();
    };
    if (signal.aborted) terminate();
    signal.addEventListener("abort", terminate, { once: true });
    child.stdin.on("error", () => undefined);
    child.stdin.end(JSON.stringify(request));

    let ended = false;
    try {
      for await (const text of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
        if (!text.trim()) continue;
        let line: RunnerLine;
        try {
          line = JSON.parse(text) as RunnerLine;
        } catch {
          console.error("[agent] runner wrote a non-protocol line:", text.slice(0, 200));
          continue;
        }
        if (line.kind === "result" || line.kind === "error") ended = true;
        yield line;
      }
      const exit = await exited;
      await cleanup;
      if (!ended) {
        console.error(`[agent] runner exited without a result (code ${exit.code}, signal ${exit.signal}):`, stderrTail.slice(-1_000));
        yield { kind: "result", status: signal.aborted ? "cancelled" : "model_error", finalText: "", error: "agent runner stopped unexpectedly" };
      }
    } finally {
      signal.removeEventListener("abort", terminate);
      terminate();
    }
  };
}

export type CreateRunOptions = {
  readonly launcher: RunnerLauncher;
  readonly registry: RunRegistry;
  readonly maxBodyBytes?: number;
  readonly parseExtensions?: (body: Readonly<Record<string, unknown>>) => Record<string, unknown>;
  readonly onLine?: (line: RunnerLine) => void;
};

const PUBLIC_RUN_FIELDS = ["agent", "input", "history", "conversationId", "maxTokens"] as const;

async function* relay(lines: AsyncGenerator<RunnerLine>, first: IteratorResult<RunnerLine>, cleanup: () => Promise<void>, onLine?: CreateRunOptions["onLine"]): AsyncGenerator<RunnerLine> {
  try {
    for (let step = first; !step.done; step = await lines.next()) {
      onLine?.(step.value);
      yield step.value;
    }
  } finally {
    await cleanup();
  }
}

export async function handleCreateRun(request: Request, userId: string, options: CreateRunOptions): Promise<Response> {
  let publicRequest: Record<string, unknown>;
  try {
    const body = await readJsonRequest(request, options.maxBodyBytes);
    if (typeof body !== "object" || body === null || Array.isArray(body)) return jsonResponse(400, { error: "Body must be a JSON object." });
    const record = body as Record<string, unknown>;
    publicRequest = { ...options.parseExtensions?.(record) };
    for (const field of PUBLIC_RUN_FIELDS) {
      if (Object.hasOwn(record, field)) publicRequest[field] = record[field];
    }
  } catch (error) {
    if (error instanceof RequestBodyError || error instanceof RunRequestError) return jsonResponse(error.status, { error: error.message });
    throw error;
  }
  const ticket: RunTicket = options.registry.open(userId);
  const onDisconnect = () => ticket.abort(new Error("client disconnected"));
  if (request.signal.aborted) onDisconnect();
  request.signal.addEventListener("abort", onDisconnect, { once: true });
  const runnerRequest = { ...publicRequest, userId, runId: ticket.runId };
  let lines: AsyncGenerator<RunnerLine> | undefined;
  const cleanup = async () => {
    try {
      await lines?.return(undefined);
    } finally {
      ticket.close();
      request.signal.removeEventListener("abort", onDisconnect);
    }
  };
  try {
    lines = options.launcher(runnerRequest, ticket.signal);
    const first = await lines.next();
    if (first.done || first.value.kind === "error") {
      await cleanup();
      const status = !first.done && typeof first.value.status === "number" ? first.value.status : 503;
      const error = !first.done && typeof first.value.error === "string" ? first.value.error : "Agent is unavailable.";
      return jsonResponse(status, { error });
    }
    return ndjsonResponse(relay(lines, first, cleanup, options.onLine), onDisconnect);
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export function handleListRuns(userId: string, registry: RunRegistry): Response {
  return jsonResponse(200, { runs: registry.list(userId) });
}

export function handleCancelRun(userId: string, runId: string, registry: RunRegistry): Response {
  if (!registry.cancel(userId, runId)) return jsonResponse(404, { error: "run not found" });
  return jsonResponse(202, { cancelled: true });
}