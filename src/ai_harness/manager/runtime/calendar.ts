import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { stdin } from "node:process";
import { checkDataDirectory } from "../../../../agent_loop/node/platform.ts";
import { withFileLock, writeFileAtomic, type CycleRunner } from "../../../../agent_loop/src/index.ts";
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

function parseSnapshot(bytes: Uint8Array, work = false) {
  if (bytes.byteLength > MAX_SNAPSHOT_BYTES) throw new TypeError("calendar snapshot too large");
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new TypeError("calendar snapshot must be UTF-8 JSON"); }
  const snapshot = fields(value, ["createdAt", "gapCount", "rows"]);
  if (typeof snapshot.gapCount !== "number" || !Number.isSafeInteger(snapshot.gapCount) || snapshot.gapCount < 0 ||
    !Array.isArray(snapshot.rows) || snapshot.rows.length > 500) throw new TypeError("invalid calendar snapshot limits");
  const nodes = new Set<string>();
  const rows = snapshot.rows.map((item: unknown) => {
    const row = fields(item, work && item && typeof item === "object" && Object.hasOwn(item, "review") ?
      ["node", "deadline", "status", "review"] : ["node", "deadline", "status"]);
    if (typeof row.node !== "string" || !/^[a-f0-9]{64}$/.test(row.node) || nodes.has(row.node) ||
      typeof row.status !== "string" || !Object.hasOwn(STATUS_LABELS, row.status)) throw new TypeError("invalid calendar reminder node or status");
    nodes.add(row.node);
    const review = row.review === undefined ? undefined : fields(row.review, ["objective", "acceptance", "expiresAt"]);
    if (review && (typeof review.objective !== "string" || !review.objective.trim() || review.objective.length > 600 ||
      typeof review.acceptance !== "string" || !review.acceptance.trim() || review.acceptance.length > 400)) {
      throw new TypeError("invalid calendar review requirements");
    }
    return { node: row.node, deadline: utcInstant(row.deadline), status: row.status as CalendarStatus,
      ...(review && { review: { objective: review.objective as string, acceptance: review.acceptance as string, expiresAt: utcInstant(review.expiresAt) } }) };
  });
  return { createdAt: utcInstant(snapshot.createdAt), gapCount: snapshot.gapCount, rows };
}

async function readSnapshot(work = false) {
  if (stdin.isTTY) throw new TypeError("calendar ingestion requires JSON on stdin");
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of stdin) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > MAX_SNAPSHOT_BYTES) throw new TypeError("calendar snapshot too large");
    chunks.push(buffer);
  }
  return parseSnapshot(Buffer.concat(chunks), work);
}

type Snapshot = ReturnType<typeof parseSnapshot>;
const calendarFile = (root: string) => path.join(root, "calendar-work.json");

function freshness(snapshot: Snapshot, now: number): "stale_snapshot" | "partial_snapshot" | "current" {
  const stamp = Date.parse(snapshot.createdAt);
  if (now >= stamp + MAX_AGE_MS || stamp - now > 30_000) return "stale_snapshot";
  return snapshot.gapCount ? "partial_snapshot" : "current";
}

async function readPublished(root: string): Promise<Snapshot | undefined> {
  const file = calendarFile(root);
  const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info) return undefined;
  if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o600 || info.size > MAX_SNAPSHOT_BYTES) {
    throw new TypeError("invalid calendar work file");
  }
  return parseSnapshot(await readFile(file), true);
}

export async function publishCalendarWork(root: string, out: (text: string) => void): Promise<number> {
  if (process.getuid?.() !== 0) throw new Error("calendar publication requires the trusted Linux host");
  const snapshot = await readSnapshot(true);
  await checkDataDirectory(root);
  const status = await withFileLock(`${calendarFile(root)}.lock`, async () => {
    const condition = freshness(snapshot, Date.now());
    if (condition === "stale_snapshot") return condition;
    const prior = await readPublished(root);
    if (prior && Date.parse(prior.createdAt) >= Date.parse(snapshot.createdAt)) return "older_snapshot";
    await writeFileAtomic(calendarFile(root), JSON.stringify(snapshot), 0o600);
    return condition === "current" ? "published" : condition;
  });
  out(`${JSON.stringify({ status, createdAt: snapshot.createdAt, nodes: snapshot.rows.length })}\n`);
  return status === "published" ? 0 : 2;
}

export function withCalendarWork(cycle: CycleRunner, root: string, now: () => number = Date.now): CycleRunner {
  return async (input) => {
    const work = await (async () => {
      try {
        const snapshot = await readPublished(root);
        if (!snapshot) return { status: "missing_snapshot" };
        const status = freshness(snapshot, now());
        if (status !== "current") return { status, createdAt: snapshot.createdAt, gapCount: snapshot.gapCount };
        const nodes = snapshot.rows.map(({ node, deadline, status, review }) => ({
          node: `CAL-${node.slice(0, 16)}`, deadline, status,
          ...(review && Date.parse(review.expiresAt) > now() && (status === "due" || status === "overdue") && { review }),
        }));
        const counts = Object.fromEntries(Object.keys(STATUS_LABELS).map((status) => [status, nodes.filter((row) => row.status === status).length]));
        const actionable = nodes.filter(({ review }) => review).slice(0, 4);
        const priorityNodes = [...actionable, ...nodes.filter((node) => !actionable.includes(node)).map(({ node, deadline, status }) => ({ node, deadline, status }))].slice(0, 20);
        return { status: nodes.length ? "current" : "no_due_nodes", createdAt: snapshot.createdAt, counts, total: nodes.length, priorityNodes };
      } catch { return { status: "invalid_snapshot" }; }
    })();
    const guidance = `## Wealth Farm calendar work (read only)\n${JSON.stringify(work)}\n` +
      "For current nodes, check the most important due or overdue item first unless owner work takes priority. " +
      "Use its CAL reference when comparing existing tasks and recording the next check. An unexpired review is an owner-approved read-only objective and acceptance condition, not authorization for new access. " +
      "A node is not trading authorization. If a node requires plan details not provided here, identify the exact local evidence to request; do not invent facts or dispatch a worker without verifiable inputs. " +
      "Only no_due_nodes means the complete calendar has no due nodes. For missing, invalid, stale or partial snapshots, record the input blocker and continue with other standing duties.";
    return cycle({ ...input, situation: `${input.situation}\n\n${guidance}`,
      ...(input.sections && { sections: [...input.sections, guidance] }) });
  };
}

export async function calendarReport(store: WealthFarmManagerStore, out: (text: string) => void): Promise<number> {
  if (process.getuid?.() !== 0) throw new Error("calendar-report must run as the trusted Linux host");
  const snapshot = await readSnapshot();
  const stamp = Date.parse(snapshot.createdAt);
  const expiresAt = stamp + MAX_AGE_MS;
  const finish = (result: { status: string; reportId?: string }, code: number) => {
    out(`${JSON.stringify(result)}\n`);
    return code;
  };
  const condition = freshness(snapshot, Date.now());
  if (condition !== "current") return finish({ status: condition }, 2);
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