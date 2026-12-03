import { lstat } from "node:fs/promises";
import path from "node:path";
import { ManagerStore } from "../../../../agent_loop/src/index.ts";
import { composeReportAudit, composeReportBody, parseReport, renderReport, summarizeReport } from "../../../../agent_loop/src/manager/reports.ts";
import type { ReportMeta } from "../../../../agent_loop/src/manager/types.ts";

type Delivery = { status: "delivered" | "already_delivered"; reportId: string } |
  { status: "stale_snapshot" | "daily_limit" };
type DeliveryInput = { key: string; expiresAt: number; title: string; summary: string };
type SqliteValue = string | number | bigint | null;
type CalendarConnection = {
  close(): void;
  exec(sql: string): void;
  prepare(sql: string): {
    get(...values: SqliteValue[]): Record<string, SqliteValue> | undefined;
    run(...values: SqliteValue[]): { lastInsertRowid: number | bigint };
  };
};

export function openCalendarDatabase(file: string): CalendarConnection {
  const sqlite = process.getBuiltinModule("node:sqlite") as { DatabaseSync: new (file: string) => CalendarConnection } | undefined;
  if (!sqlite) throw new Error("calendar delivery requires Node.js with built-in SQLite");
  return new sqlite.DatabaseSync(file);
}

export class WealthFarmManagerStore extends ManagerStore {
  async deliverCalendarReport(input: DeliveryInput, clock = () => new Date()): Promise<Delivery> {
    if (!/^[a-f0-9]{64}:(?:due|overdue|blocked|delayed)$/.test(input.key) || !Number.isFinite(input.expiresAt)) {
      throw new TypeError("invalid calendar delivery identity or expiry");
    }
    const file = path.join(this.root, "manager.sqlite");
    if (!(await lstat(file)).isFile()) throw new Error("calendar delivery requires initialized SQLite Manager storage");
    const db = openCalendarDatabase(file);
    try {
      db.exec("PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE;");
      try {
        const result = writeDelivery(db, input, clock);
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } finally {
      db.close();
    }
  }
}

function writeDelivery(db: CalendarConnection, input: DeliveryInput, clock: () => Date): Delivery {
  db.exec(`CREATE TABLE IF NOT EXISTS calendar_deliveries (
    key TEXT PRIMARY KEY, day TEXT NOT NULL UNIQUE,
    report_id TEXT NOT NULL UNIQUE REFERENCES reports(id)
  ) WITHOUT ROWID`);
  const existing = db.prepare(`SELECT delivery.report_id, reports.text, reports.audit FROM calendar_deliveries delivery
    LEFT JOIN reports ON reports.id = delivery.report_id WHERE delivery.key = ?`).get(input.key);
  if (existing) {
    if (typeof existing.report_id !== "string" || typeof existing.text !== "string" ||
        parseReport(existing.text).meta.id !== existing.report_id || typeof existing.audit !== "string" ||
        JSON.parse(existing.audit)?.report !== existing.report_id) {
      throw new Error("cannot verify the archived calendar report; delivery stopped");
    }
    return { status: "already_delivered", reportId: existing.report_id };
  }
  const now = clock();
  if (now.getTime() >= input.expiresAt) return { status: "stale_snapshot" };
  const at = now.toISOString();
  const day = at.slice(0, 10).replace(/-/g, "");
  if (db.prepare("SELECT 1 FROM calendar_deliveries WHERE day = ?").get(day)) return { status: "daily_limit" };
  const last = db.prepare("SELECT id FROM reports WHERE id > ? AND id <= ? ORDER BY id DESC LIMIT 1").get(`R-${day}-`, `R-${day}-999`);
  const next = last ? Number(String(last.id).slice(-3)) + 1 : 1;
  if (next > 999) throw new Error("too many reports today");
  const id = `R-${day}-${String(next).padStart(3, "0")}`;
  const meta: ReportMeta = { id, title: input.title, status: "for-info", revision: 1, created: at, updated: at, tasks: [] };
  const draft = { summary: input.summary };
  const text = renderReport(meta, composeReportBody(draft));
  const audit = composeReportAudit(meta, draft);
  const title = input.title.toLowerCase();
  const { lastInsertRowid } = db.prepare("INSERT INTO reports(id, text, summary, audit, title_search) VALUES (?, ?, ?, ?, ?)")
    .run(id, text, JSON.stringify(summarizeReport(text)), JSON.stringify(audit), title);
  const grams = new Set<string>();
  for (const value of [id.toLowerCase(), title]) {
    const points = [...value];
    for (let offset = 0; offset < points.length; offset += 1) {
      grams.add(points[offset]!);
      if (offset + 1 < points.length) grams.add(points[offset]! + points[offset + 1]!);
    }
  }
  const index = db.prepare("INSERT INTO short_search(kind, gram, record) VALUES ('report_search', ?, ?)");
  for (const gram of grams) index.run(gram, lastInsertRowid);
  db.prepare("INSERT INTO calendar_deliveries (key, day, report_id) VALUES (?, ?, ?)").run(input.key, day, id);
  return { status: "delivered", reportId: id };
}