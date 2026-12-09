import { constants } from "node:fs";
import { open, readdir } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import type { TraceRecord } from "../core/loop.ts";
import { EVIDENCE_RESULT_CHARS } from "../tools/evidence.ts";

const CYCLE_ID = /^C-\d{8}T\d{6}Z-[a-f0-9]{4}$/;

function project(line: string) {
  let record: (TraceRecord & { at?: string }) | null;
  try {
    record = JSON.parse(line);
  } catch {
    return;
  }
  if (!record) return;
  const { type, at, runId } = record;
  const base = { type, at, runId };
  switch (record.type) {
    case "run_started": return { ...base, agentId: record.agentId, limits: record.limits };
    case "model_call": return { ...base, turn: record.turn, purpose: record.purpose, durationMs: record.durationMs, charsSent: record.charsSent, finishReason: record.finishReason, usage: record.usage, failed: Boolean(record.error) };
    case "tool_call": return { ...base, turn: record.turn, name: record.name, toolCallId: record.toolCallId, status: record.status, durationMs: record.durationMs, truncated: record.truncated };
    case "run_finished": return { ...base, status: record.status, turns: record.turns, toolCalls: record.toolCalls, usage: record.usage, failed: Boolean(record.error) };
  }
}

export async function readCycleTracePage(directory: string, cycleId: string | undefined, offset: number, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError("invalid trace offset");
  if (cycleId === undefined) {
    const entries = await readdir(directory, { withFileTypes: true });
    const ids = entries.filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
      .map((entry) => entry.name.slice(0, -6)).filter((id) => CYCLE_ID.test(id)).sort().reverse();
    const page = ids.slice(offset, offset + 50);
    return JSON.stringify({ cycles: page, nextOffset: offset + page.length < ids.length ? offset + page.length : null });
  }
  if (!CYCLE_ID.test(cycleId)) throw new Error("cycleId must be an ID from the cycle trace list");
  const handle = await open(path.join(directory, `${cycleId}.jsonl`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => { throw new Error("no saved trace for this cycle"); });
  try {
    if (!(await handle.stat()).isFile()) throw new Error("no saved trace for this cycle");
    const stream = handle.createReadStream({ autoClose: false, signal });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      const records: NonNullable<ReturnType<typeof project>>[] = [];
      let seen = 0;
      let output = JSON.stringify({ cycleId, records, nextOffset: null });
      for await (const line of lines) {
        signal.throwIfAborted();
        const record = project(line);
        if (!record || seen++ < offset) continue;
        if (records.length === 50) return output;
        records.push(record);
        const page = JSON.stringify({ cycleId, records, nextOffset: seen });
        if (page.length > EVIDENCE_RESULT_CHARS) {
          if (records.length === 1) throw new Error("trace record metadata exceeds the result budget");
          return output;
        }
        output = page;
      }
      return JSON.stringify({ cycleId, records, nextOffset: null });
    } finally {
      lines.close();
      stream.destroy();
    }
  } finally {
    await handle.close();
  }
}