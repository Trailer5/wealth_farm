import { stdin } from "node:process";
import { checkDataDirectory } from "../../../../agent_loop/node/platform.ts";
import type { WealthFarmManagerStore } from "./calendar-store.ts";

const MAX_SNAPSHOT_BYTES = 100_000;
const MAX_AGE_MS = 45 * 60_000;
const STATUS_LABELS = { due: "到期", overdue: "逾期", blocked: "阻塞", delayed: "延期" } as const;
type CalendarStatus = keyof typeof STATUS_LABELS;

function fields(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
    Object.keys(value).length !== allowed.length || allowed.some((key) => !Object.hasOwn(value, key))) {
    throw new TypeError("invalid calendar snapshot shape");
  }
  return value as Record<string, unknown>;
}

function utcInstant(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/.test(value)) throw new TypeError("expected a UTC calendar timestamp");
  const timestamp = new Date(value);
  if (!Number.isFinite(timestamp.getTime()) || timestamp.toISOString().slice(0, 19) !== value.slice(0, 19)) throw new TypeError("invalid calendar timestamp");
  return value;
}

async function readSnapshot() {
  if (stdin.isTTY) throw new TypeError("calendar-report requires JSON on stdin");
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of stdin) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > MAX_SNAPSHOT_BYTES) throw new TypeError("calendar snapshot too large");
    chunks.push(buffer);
  }
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { throw new TypeError("calendar snapshot must be UTF-8 JSON"); }
  const snapshot = fields(value, ["createdAt", "gapCount", "rows"]);
  if (typeof snapshot.gapCount !== "number" || !Number.isSafeInteger(snapshot.gapCount) || snapshot.gapCount < 0 ||
    !Array.isArray(snapshot.rows) || snapshot.rows.length > 500) throw new TypeError("invalid calendar snapshot limits");
  const nodes = new Set<string>();
  const rows = snapshot.rows.map((item: unknown) => {
    const row = fields(item, ["node", "deadline", "status"]);
    if (typeof row.node !== "string" || !/^[a-f0-9]{64}$/.test(row.node) || nodes.has(row.node) ||
      typeof row.status !== "string" || !Object.hasOwn(STATUS_LABELS, row.status)) throw new TypeError("invalid calendar reminder node or status");
    nodes.add(row.node);
    return { node: row.node, deadline: utcInstant(row.deadline), status: row.status as CalendarStatus };
  });
  return { createdAt: utcInstant(snapshot.createdAt), gapCount: snapshot.gapCount, rows };
}

export async function calendarReport(store: WealthFarmManagerStore, out: (text: string) => void): Promise<number> {
  if (process.getuid?.() !== 0) throw new Error("calendar-report must run as the trusted Linux host");
  const snapshot = await readSnapshot();
  const stamp = Date.parse(snapshot.createdAt);
  const expiresAt = stamp + MAX_AGE_MS;
  const now = Date.now();
  const finish = (result: { status: string; reportId?: string }, code: number) => {
    out(`${JSON.stringify(result)}\n`);
    return code;
  };
  if (now >= expiresAt || stamp - now > 30_000) return finish({ status: "stale_snapshot" }, 2);
  if (snapshot.gapCount) return finish({ status: "partial_snapshot" }, 2);
  if (!snapshot.rows.length) return finish({ status: "no_due_nodes" }, 0);
  await checkDataDirectory(store.root);
  let prior: { status: "already_delivered"; reportId: string } | undefined;
  for (const row of snapshot.rows) {
    const status = STATUS_LABELS[row.status];
    const delivery = await store.deliverCalendarReport({
      key: `${row.node}:${row.status}`, expiresAt, title: `执行日历提醒：${status}`,
      summary: `匿名节点 CAL-${row.node.slice(0, 16)}：${status}。期限（UTC）：${row.deadline}。日历快照：${snapshot.createdAt}。请通过本地执行日历核对；本报告不执行或修改计划。`,
    });
    if (delivery.status !== "already_delivered") return finish(delivery, delivery.status === "stale_snapshot" ? 2 : 0);
    prior ??= { status: delivery.status, reportId: delivery.reportId };
  }
  return finish(prior!, 0);
}