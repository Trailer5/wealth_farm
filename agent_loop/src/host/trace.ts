import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";

export type RunTraceOrigin = "host" | "cli" | "web" | "manager" | "evaluation";

export function runTerminalTrace(line: { readonly kind: "result" | "error"; readonly status: string | number; readonly error?: string }) {
  return { type: "run_terminal", at: new Date().toISOString(), status: line.status, ...(line.error ? { error: line.error.slice(0, 160) } : {}) };
}

export type RunTraceLog = {
  readonly file: string;
  write(record: object): void;
  close(): void;
};

export function openRunTraceLog(dir: string, runId: string, now = new Date()): RunTraceLog | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(runId)) return undefined;
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const day = join(dir, now.toISOString().slice(0, 10));
  const file = join(day, `${stamp}-${runId}.jsonl`);
  let fd: number | undefined;
  try {
    mkdirSync(day, { recursive: true, mode: 0o700 });
    fd = openSync(file, "a", 0o600);
  } catch (error) {
    console.error("[agent-runner] cannot open run trace:", error);
    return undefined;
  }
  return {
    write(record) {
      if (fd === undefined) return;
      try {
        writeSync(fd, `${JSON.stringify(record)}\n`);
      } catch {
        // Diagnostics are best effort.
      }
    },
    file,
    close() {
      if (fd === undefined) return;
      closeSync(fd);
      fd = undefined;
    },
  };
}