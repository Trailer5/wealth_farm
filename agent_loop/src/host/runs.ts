import { randomUUID } from "node:crypto";
import type { AgentEvent, RunResult } from "../core/loop.ts";

export type RunArtifact = {
  readonly name: string;
  readonly mediaType: string;
  readonly summary: string;
  readonly content: string;
  readonly truncated: boolean;
  readonly storedFile?: string;
  readonly exportError?: string;
};

export type HostedRun = {
  readonly events: AsyncGenerator<AgentEvent, RunResult>;
  readonly inputCommit?: string;
  readonly finishSignal?: AbortSignal;
  // Called once after the events end or are abandoned: returns artifacts and releases run resources.
  finish(signal: AbortSignal): Promise<RunArtifact[]>;
};

// Thrown while starting a run for problems the caller can fix or is not allowed to do; other errors are reported as unavailable.
export class RunRequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "RunRequestError";
    this.status = status;
  }
}

export type RunStreamLine =
  | { readonly kind: "run"; readonly runId: string }
  | { readonly kind: "event"; readonly event: AgentEvent }
  | ({ readonly kind: "artifact" } & RunArtifact)
  | {
      readonly kind: "result";
      readonly status: string;
      readonly finalText: string;
      readonly inputCommit?: string;
      readonly sessionResumed?: boolean;
      readonly usage?: RunResult["usage"];
      readonly observations?: RunResult["observations"];
      readonly turns?: number;
      readonly toolCalls?: number;
      readonly error?: string;
    };

export type RunStreamOptions = {
  readonly finishTimeoutMs?: number;
  onError?(error: unknown, context: string): void;
};

// The wire protocol of a run: its id, every event, artifacts, then one result line. Releases the run even if the consumer stops early.
export async function* runStream(run: HostedRun, runId: string, options: RunStreamOptions = {}): AsyncGenerator<RunStreamLine> {
  const finishTimeoutMs = options.finishTimeoutMs ?? 90_000;
  let finished = false;
  const finish = () => {
    finished = true;
    const timeout = AbortSignal.timeout(finishTimeoutMs);
    return run.finish(run.finishSignal ? AbortSignal.any([run.finishSignal, timeout]) : timeout);
  };
  try {
    yield { kind: "run", runId };
    let result: RunResult;
    try {
      let step = await run.events.next();
      while (!step.done) {
        yield { kind: "event", event: step.value };
        step = await run.events.next();
      }
      result = step.value;
    } catch (error) {
      options.onError?.(error, "run");
      yield { kind: "result", status: "model_error", finalText: "", error: "run failed" };
      return;
    }
    let exportFailed = false;
    const artifacts = await finish().catch((error: unknown) => {
      if (!run.finishSignal?.aborted && result.status !== "cancelled") {
        exportFailed = true;
        options.onError?.(error, "export artifacts");
      }
      return [] as RunArtifact[];
    });
    const exportErrors = artifacts.flatMap((artifact) => artifact.exportError ? [artifact.exportError] : []);
    if (exportFailed) exportErrors.push("artifact export failed");
    const status = run.finishSignal?.aborted ? "cancelled" : exportErrors.length && result.status === "completed" ? "artifact_error" : result.status;
    const error = status === "cancelled" || !exportErrors.length ? result.error : [result.error, ...exportErrors].filter(Boolean).join("; ");
    for (const artifact of artifacts) yield { kind: "artifact", ...artifact };
    yield {
      kind: "result",
      status,
      finalText: result.finalText,
      ...(run.inputCommit ? { inputCommit: run.inputCommit } : {}),
      ...(result.sessionResumed !== undefined ? { sessionResumed: result.sessionResumed } : {}),
      usage: result.usage,
      ...(result.observations ? { observations: result.observations } : {}),
      turns: result.turns,
      toolCalls: result.toolCalls,
      ...(error ? { error } : {}),
    };
  } finally {
    if (!finished) await finish().catch((error: unknown) => options.onError?.(error, "release run"));
  }
}

export type RunTicket = {
  readonly runId: string;
  readonly signal: AbortSignal;
  abort(reason?: unknown): void;
  // Removes the run from the registry once it has fully ended.
  close(): void;
};

export type ActiveRunInfo = { readonly runId: string; readonly startedAt: string };

type Entry = { readonly ownerId: string; readonly controller: AbortController; readonly startedAt: string; readonly done: Promise<void>; resolve(): void };

// Active runs of this process, so a caller can list and cancel only the runs it started.
export class RunRegistry {
  readonly #runs = new Map<string, Entry>();

  get size(): number {
    return this.#runs.size;
  }

  open(ownerId: string): RunTicket {
    const runId = randomUUID();
    const controller = new AbortController();
    let resolve: () => void = () => {};
    const done = new Promise<void>((settle) => {
      resolve = settle;
    });
    this.#runs.set(runId, { ownerId, controller, startedAt: new Date().toISOString(), done, resolve });
    return {
      runId,
      signal: controller.signal,
      abort: (reason) => controller.abort(reason),
      close: () => {
        const entry = this.#runs.get(runId);
        if (!entry) return;
        this.#runs.delete(runId);
        entry.resolve();
      },
    };
  }

  list(ownerId: string): ActiveRunInfo[] {
    return [...this.#runs.entries()].filter(([, entry]) => entry.ownerId === ownerId).map(([runId, entry]) => ({ runId, startedAt: entry.startedAt }));
  }

  // Returns false for unknown runs and for runs of other owners alike.
  cancel(ownerId: string, runId: string): boolean {
    const entry = this.#runs.get(runId);
    if (!entry || entry.ownerId !== ownerId) return false;
    entry.controller.abort(new Error("cancelled by caller"));
    return true;
  }

  async abortAll(reason: string): Promise<void> {
    const entries = [...this.#runs.values()];
    for (const entry of entries) entry.controller.abort(new Error(reason));
    await Promise.all(entries.map((entry) => entry.done));
  }
}
