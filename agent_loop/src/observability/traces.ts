import { createReadStream } from "node:fs";
import { open, readdir } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import type { DiscoverySource } from "../manager/host.ts";
import { UsageObserver, type UsageObservationOptions } from "./usage.ts";

export type ReadUsageOptions = UsageObservationOptions & { readonly directories: readonly string[] };

type FailedRunsOptions = {
  readonly directory: string;
  readonly name?: string;
  readonly now?: () => Date;
  excludedRunIds?(): Promise<ReadonlySet<string>>;
};

function ignoredRequest(first: string, truncated: boolean): boolean {
  if (truncated) {
    return /"origin":"(?:manager|evaluation)"/.test(first) || /"managerTaskId":"T-\d+"/.test(first)
      || (!first.includes('"origin":') && first.includes('"input":"[Manager task '));
  }
  try {
    const request = JSON.parse(first);
    return request?.type === "request" && (request.origin === "manager" || request.origin === "evaluation"
      || (typeof request.managerTaskId === "string" && /^T-\d+$/.test(request.managerTaskId))
      || (request.origin === undefined && typeof request.input === "string" && request.input.startsWith("[Manager task ")));
  } catch {
    return false;
  }
}

async function readTraceWindow(file: string, since: number, runId: string) {
  const handle = await open(file, "r");
  try {
    const info = await handle.stat();
    if (info.mtimeMs < since) return;
    const head = Buffer.alloc(Math.min(info.size, 4 * 1024));
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    const header = head.subarray(0, bytesRead).toString("utf8");
    if (ignoredRequest(header.split("\n", 1)[0], bytesRead < info.size && !header.includes("\n"))) return;
    const tail = Buffer.alloc(Math.min(info.size, 32 * 1024));
    const end = await handle.read(tail, 0, tail.length, info.size - tail.length);
    let status = "unfinished";
    let error = "";
    let protocolStatus = false;
    for (const line of tail.subarray(0, end.bytesRead).toString("utf8").split("\n")) {
      try {
        const record = JSON.parse(line);
        const terminal = record?.type === "run_terminal" ? record : record?.line?.kind === "result" || record?.line?.kind === "error" ? record.line : undefined;
        const legacy = !protocolStatus && record?.type === "run_finished" && record.runId === runId ? record : undefined;
        const outcome = terminal ?? legacy;
        if (typeof outcome?.status !== "string" && typeof outcome?.status !== "number") continue;
        protocolStatus ||= Boolean(terminal);
        status = String(outcome.status);
        error = typeof outcome.error === "string" ? outcome.error : "";
      } catch {
      }
    }
    return { status, error };
  } finally {
    await handle.close();
  }
}

export function failedRunsSource(options: FailedRunsOptions): DiscoverySource {
  return {
    name: options.name ?? "Agent runs in the last 24 hours that did not complete, excluding manager tasks and evaluations",
    async collect(signal) {
      signal.throwIfAborted();
      const since = (options.now?.() ?? new Date()).getTime() - 24 * 3600 * 1000;
      const excluded = await options.excludedRunIds?.();
      const counts = new Map<string, number>();
      const failures: string[] = [];
      for await (const file of traceFiles(options.directory, true)) {
        signal.throwIfAborted();
        const runId = path.basename(file, ".jsonl").replace(/^\d{8}T\d{6}Z-/, "");
        if (excluded?.has(runId)) continue;
        const outcome = await readTraceWindow(file, since, runId).catch(() => undefined);
        if (!outcome) continue;
        const { status, error } = outcome;
        counts.set(status, (counts.get(status) ?? 0) + 1);
        if (status !== "completed" && failures.length < 10) failures.push(`- ${path.relative(options.directory, file)}: ${status}${error ? ` (${error.slice(0, 160)})` : ""}`);
      }
      if (!counts.size) return "No agent runs in the last 24 hours.";
      return [`Runs by final status: ${[...counts].map(([status, count]) => `${status} ${count}`).join(", ")}.`, ...failures].join("\n");
    },
  };
}

async function* traceFiles(directory: string, recentDaysOnly = false): AsyncGenerator<string> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  entries.sort((left, right) => left.name.localeCompare(right.name));
  const recentDates = recentDaysOnly ? new Set(entries.filter((entry) => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(entry.name)).slice(-2).map((entry) => entry.name)) : undefined;
  for (const entry of entries) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory() && (!recentDates || !/^\d{4}-\d{2}-\d{2}$/.test(entry.name) || recentDates.has(entry.name))) yield* traceFiles(file, recentDaysOnly);
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) yield file;
  }
}

export async function readUsageObservations(options: ReadUsageOptions) {
  const observer = new UsageObserver(options);
  const seen = new Set<string>();
  let files = 0;
  let invalidLines = 0;
  for (const directory of options.directories) {
    for await (const file of traceFiles(directory)) {
      const absolute = path.resolve(file);
      if (seen.has(absolute)) continue;
      seen.add(absolute);
      files += 1;
      const input = createReadStream(file, { encoding: "utf8" });
      const lines = createInterface({ input, crlfDelay: Infinity });
      try {
        for await (const line of lines) {
          if (!line.trim()) continue;
          let record: unknown;
          try {
            record = JSON.parse(line);
          } catch {
            invalidLines += 1;
            continue;
          }
          observer.observe(record);
        }
      } finally {
        lines.close();
        input.destroy();
      }
    }
  }
  return { ...observer.snapshot(), files, invalidLines };
}