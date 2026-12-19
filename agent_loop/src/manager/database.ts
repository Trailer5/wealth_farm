import type { BranchState } from "../repo/branches.ts";
import { isValidBaseRef } from "../repo/git.ts";
import { parseReport, summarizeReport } from "./reports.ts";
import type { ManagerEvent, ManagerState, ReportAudit, ReportStatus, ReportSummary, Task, TaskStatus } from "./types.ts";

type Value = string | number | null;
type Row = Record<string, Value>;
type Statement = {
  get(...values: Value[]): Row | undefined;
  all(...values: Value[]): Row[];
  run(...values: Value[]): { changes: number | bigint };
};
type Connection = {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  close(): void;
};
type SQLite = { DatabaseSync: new (file: string, options?: { readOnly?: boolean }) => Connection };
type ReportRecord = { readonly text: string; readonly audit?: ReportAudit };
type Records = {
  readonly tasks: readonly Task[];
  readonly reports: readonly ReportRecord[];
  readonly events: readonly ManagerEvent[];
  readonly state: ManagerState;
};

export function summarizeTask(task: Task) {
  const run = task.runs.at(-1);
  return {
    id: task.id, title: task.title, agent: task.agent, status: task.status, revision: task.revision, attempt: task.attempt,
    origin: task.origin, ...(task.base ? { base: task.base } : {}), createdAt: task.createdAt, updatedAt: task.updatedAt,
    cost: task.runs.reduce((sum, item) => sum + (item.usage?.cost ?? 0), 0),
    lastRun: run ? { runId: run.runId, outcome: run.outcome ?? null, status: run.status ?? null, startedAt: run.startedAt, finishedAt: run.finishedAt ?? null } : null,
  };
}

export type TaskSummary = ReturnType<typeof summarizeTask>;
type Page<T> = { readonly items: T[]; readonly total: number };
export type ManagerOverviewQuery = {
  readonly reportLimit: number;
  readonly taskLimit: number;
  readonly reportQuery?: string;
  readonly taskQuery?: string;
  readonly reportKind?: "development" | "monitoring";
  readonly recentAfter: string;
};
type Statistics = {
  week: { runs: number; completedRuns: number; workerCost: number; managerCost: number; workerCostRuns: number; managerCostCycles: number; outcomes: Record<string, number>; exploration: number; decisions: Record<string, number> };
  month: { decisions: Record<string, number>; branches: { produced: number; merged: number; open: number; gone: number } };
};
const DAY_MS = 86_400_000;
const BRANCH_NOTE = /Local branch (agent\/[A-Za-z0-9._/-]+)/;
const ACTIVE_TASKS = "('queued', 'running', 'finished', 'interrupted')";
const CLOSED_TASKS = "('accepted', 'abandoned', 'cancelled')";
const ATTENTION = "status IN ('awaiting-review', 'reviewed')";

function placeholders(values: readonly unknown[]): string {
  return values.map(() => "?").join(", ");
}

function decode<T>(value: Value | undefined): T {
  return JSON.parse(String(value)) as T;
}

function search(raw: string | undefined, numberSql: string, index: "task_search" | "report_search") {
  const query = raw?.trim().toLowerCase().slice(0, 100);
  if (!query) return { clause: "1", values: [], rank: "", rankValues: [] };
  const number = /^\d+$/.test(query) ? Number(query) : NaN;
  const numeric = Number.isSafeInteger(number);
  const trigram = [...query].length >= 3;
  if (query.includes("\0")) return { clause: "id = ?", values: [query], rank: "", rankValues: [] };
  const candidates = trigram ? `SELECT rowid FROM ${index} WHERE ${index} MATCH ?`
    : "SELECT record FROM short_search WHERE kind = ? AND gram = ?";
  const values = trigram ? [`"${query.replace(/"/g, '""')}"`] : [index, query];
  return {
    clause: `(rowid IN (${candidates})${numeric ? ` OR ${numberSql} = ?` : ""})`,
    values: numeric ? [...values, number] : values,
    rank: numeric ? `(${numberSql} = ?) DESC, ` : "",
    rankValues: numeric ? [number] : [],
  };
}

export class ManagerDatabase {
  readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  private open<T>(readOnly: boolean, action: (db: Connection) => T): T {
    const sqlite = process.getBuiltinModule("node:sqlite") as SQLite | undefined;
    if (!sqlite) throw new Error("SQLite Manager storage requires Node.js with node:sqlite enabled");
    const db = new sqlite.DatabaseSync(this.file, { readOnly });
    try {
      db.exec("PRAGMA busy_timeout = 1000");
      return action(db);
    } finally {
      db.close();
    }
  }

  initialize(): void {
    this.open(false, (db) => db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        number INTEGER GENERATED ALWAYS AS (CAST(substr(id, 3) AS INTEGER)) STORED,
        body TEXT NOT NULL,
        summary TEXT NOT NULL,
        title_search TEXT NOT NULL,
        status TEXT GENERATED ALWAYS AS (json_extract(body, '$.status')) STORED NOT NULL,
        updated TEXT GENERATED ALWAYS AS (json_extract(body, '$.updatedAt')) STORED NOT NULL,
        incident TEXT GENERATED ALWAYS AS (json_extract(body, '$.origin.incidentId')) STORED,
        base TEXT GENERATED ALWAYS AS (json_extract(body, '$.base')) STORED
      );
      CREATE UNIQUE INDEX IF NOT EXISTS tasks_number ON tasks(number);
      CREATE INDEX IF NOT EXISTS tasks_status_number ON tasks(status, number);
      CREATE INDEX IF NOT EXISTS tasks_incident ON tasks(incident) WHERE incident IS NOT NULL;
      CREATE INDEX IF NOT EXISTS tasks_status_updated ON tasks(status, updated DESC, id DESC);
      CREATE INDEX IF NOT EXISTS tasks_closed_updated ON tasks(updated DESC, id DESC) WHERE status IN ${CLOSED_TASKS};
      CREATE INDEX IF NOT EXISTS tasks_closed_number ON tasks(number DESC) WHERE status IN ${CLOSED_TASKS};
      CREATE INDEX IF NOT EXISTS tasks_base_status ON tasks(base, status) WHERE base IS NOT NULL;
      CREATE TABLE IF NOT EXISTS reports (
        id TEXT PRIMARY KEY,
        number INTEGER GENERATED ALWAYS AS (CAST(substr(id, -3) AS INTEGER)) STORED,
        text TEXT NOT NULL,
        audit TEXT,
        summary TEXT NOT NULL,
        title_search TEXT NOT NULL,
        status TEXT GENERATED ALWAYS AS (json_extract(summary, '$.status')) STORED NOT NULL,
        created TEXT GENERATED ALWAYS AS (json_extract(summary, '$.created')) STORED NOT NULL,
        incident TEXT GENERATED ALWAYS AS (json_extract(summary, '$.incidentId')) STORED
      );
      CREATE INDEX IF NOT EXISTS reports_status_created ON reports(status, created DESC, id DESC);
      CREATE INDEX IF NOT EXISTS reports_status_id ON reports(status, id DESC);
      CREATE INDEX IF NOT EXISTS reports_number ON reports(number);
      CREATE INDEX IF NOT EXISTS reports_history_id ON reports(id DESC) WHERE status NOT IN ('awaiting-review', 'reviewed');
      CREATE TABLE IF NOT EXISTS record_counts (
        kind TEXT NOT NULL, status TEXT NOT NULL, monitoring INTEGER NOT NULL, total INTEGER NOT NULL,
        PRIMARY KEY (kind, status, monitoring)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS short_search (
        kind TEXT NOT NULL, gram TEXT NOT NULL, record INTEGER NOT NULL,
        PRIMARY KEY (kind, gram, record)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS short_search_record ON short_search(kind, record);
      ${this.recordTriggers("tasks", "task_search", "0")}
      ${this.recordTriggers("reports", "report_search", "new.incident IS NOT NULL")}
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY,
        event TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS manager_state (id INTEGER PRIMARY KEY CHECK(id = 1), body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS statistics (
        source TEXT NOT NULL,
        kind TEXT NOT NULL,
        key TEXT NOT NULL,
        at INTEGER NOT NULL,
        value REAL NOT NULL,
        PRIMARY KEY (source, kind, key, at)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS statistics_kind_time ON statistics(kind, at);
      CREATE INDEX IF NOT EXISTS statistics_revision_requests ON statistics(source) WHERE kind = 'reviewed' AND key IN ('pending', 'revise');
      CREATE TABLE IF NOT EXISTS statistics_daily (
        kind TEXT NOT NULL, day INTEGER NOT NULL, key TEXT NOT NULL, total REAL NOT NULL, entries INTEGER NOT NULL,
        PRIMARY KEY (kind, day, key)
      ) WITHOUT ROWID;
      CREATE TRIGGER IF NOT EXISTS statistics_insert AFTER INSERT ON statistics WHEN new.kind != 'branch' BEGIN
        INSERT INTO statistics_daily VALUES (new.kind, new.at - ((new.at % ${DAY_MS}) + ${DAY_MS}) % ${DAY_MS}, new.key, new.value, 1)
          ON CONFLICT(kind, day, key) DO UPDATE SET total = total + new.value, entries = entries + 1;
      END;
      CREATE TRIGGER IF NOT EXISTS statistics_update AFTER UPDATE OF value ON statistics WHEN new.kind != 'branch' BEGIN
        UPDATE statistics_daily SET total = total + new.value - old.value
          WHERE kind = new.kind AND day = new.at - ((new.at % ${DAY_MS}) + ${DAY_MS}) % ${DAY_MS} AND key = new.key;
      END;
      CREATE TRIGGER IF NOT EXISTS statistics_delete AFTER DELETE ON statistics WHEN old.kind != 'branch' BEGIN
        UPDATE statistics_daily SET total = total - old.value, entries = entries - 1
          WHERE kind = old.kind AND day = old.at - ((old.at % ${DAY_MS}) + ${DAY_MS}) % ${DAY_MS} AND key = old.key;
        DELETE FROM statistics_daily WHERE kind = old.kind AND day = old.at - ((old.at % ${DAY_MS}) + ${DAY_MS}) % ${DAY_MS} AND key = old.key AND entries = 0;
      END;
      CREATE TABLE IF NOT EXISTS merged_branches (name TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS branch_states (name TEXT PRIMARY KEY, state TEXT NOT NULL CHECK(state IN ('open', 'merged', 'gone'))) WITHOUT ROWID;
    `));
  }

  private recordTriggers(table: "tasks" | "reports", index: "task_search" | "report_search", monitoring: string): string {
    return `
      CREATE VIRTUAL TABLE IF NOT EXISTS ${index} USING fts5(id, title_search, content='${table}', tokenize='trigram case_sensitive 1');
      CREATE TRIGGER IF NOT EXISTS ${table}_insert AFTER INSERT ON ${table} BEGIN
        INSERT INTO ${index}(rowid, id, title_search) VALUES (new.rowid, lower(new.id), new.title_search);
        INSERT INTO record_counts VALUES ('${table}', new.status, ${monitoring}, 1)
          ON CONFLICT(kind, status, monitoring) DO UPDATE SET total = total + 1;
      END;
      CREATE TRIGGER IF NOT EXISTS ${table}_title AFTER UPDATE OF title_search ON ${table} WHEN old.title_search != new.title_search BEGIN
        INSERT INTO ${index}(${index}, rowid, id, title_search) VALUES ('delete', old.rowid, lower(old.id), old.title_search);
        INSERT INTO ${index}(rowid, id, title_search) VALUES (new.rowid, lower(new.id), new.title_search);
      END;
      CREATE TRIGGER IF NOT EXISTS ${table}_status AFTER UPDATE ON ${table} WHEN old.status != new.status BEGIN
        UPDATE record_counts SET total = total - 1 WHERE kind = '${table}' AND status = old.status AND monitoring = (${monitoring});
        INSERT INTO record_counts VALUES ('${table}', new.status, ${monitoring}, 1)
          ON CONFLICT(kind, status, monitoring) DO UPDATE SET total = total + 1;
      END;`;
  }

  private transaction<T>(action: (db: Connection) => T): T {
    return this.open(false, (db) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = action(db);
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    });
  }

  importRecords(records: Records): void {
    this.transaction((db) => {
      for (const item of records.tasks) this.saveTask(db, item);
      for (const item of records.reports) this.saveReport(db, item.text, item.audit);
      for (const item of records.events) this.recordEvent(db, item);
      db.prepare("INSERT INTO manager_state(id, body) VALUES (1, ?)").run(JSON.stringify(records.state));
      if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw new Error("Manager database integrity check failed");
    });
    this.open(false, (db) => db.exec("PRAGMA wal_checkpoint(TRUNCATE)"));
  }

  private statistic(db: Connection, source: string) {
    db.prepare("DELETE FROM statistics WHERE source = ?").run(source);
    const insert = db.prepare(`INSERT INTO statistics(source, kind, key, at, value) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(source, kind, key, at) DO UPDATE SET value = value + excluded.value`);
    return (kind: string, key: string, time: string, value: number) => {
      const at = Date.parse(time);
      if (Number.isFinite(at) && Number.isFinite(value)) insert.run(source, kind, key, at, value);
    };
  }

  private saveTask(db: Connection, task: Task): void {
    const previous = db.prepare("SELECT title_search FROM tasks WHERE id = ?").get(task.id)?.title_search;
    const title = task.title.toLowerCase();
    db.prepare(`INSERT INTO tasks(id, body, summary, title_search) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET body = excluded.body, summary = excluded.summary, title_search = excluded.title_search`)
      .run(task.id, JSON.stringify(task), JSON.stringify(summarizeTask(task)), title);
    if (previous !== title) this.indexShortTitle(db, "task_search", "tasks", task.id, title);
    const put = this.statistic(db, task.id);
    if (task.origin.kind === "exploration") put("exploration", "", task.createdAt, 1);
    const branches = new Set<string>();
    for (const run of task.runs) {
      put("runs", run.outcome === "failed" && run.status ? run.status : (run.outcome ?? "running"), run.startedAt, 1);
      if (run.outcome === "completed") put("completed", "", run.startedAt, 1);
      if (run.usage?.cost !== undefined) put("workerCost", "", run.startedAt, run.usage.cost);
      for (const artifact of run.artifacts ?? []) {
        const branch = BRANCH_NOTE.exec(artifact.summary)?.[1];
        if (branch && isValidBaseRef(branch)) branches.add(branch);
      }
    }
    for (const branch of branches) {
      put("branch", branch, task.createdAt, 1);
      db.prepare("INSERT OR IGNORE INTO branch_states(name, state) VALUES (?, 'open')").run(branch);
    }
  }

  private saveReport(db: Connection, text: string, audit?: ReportAudit): void {
    const summary = summarizeReport(text);
    const title = summary.title.toLowerCase();
    const previous = db.prepare("SELECT title_search FROM reports WHERE id = ?").get(summary.id)?.title_search;
    db.prepare(`INSERT INTO reports(id, text, summary, audit, title_search) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET text = excluded.text, summary = excluded.summary, title_search = excluded.title_search`)
      .run(summary.id, text, JSON.stringify(summary), audit ? JSON.stringify(audit) : null, title);
    if (previous !== title) this.indexShortTitle(db, "report_search", "reports", summary.id, title);
    const put = this.statistic(db, summary.id);
    for (const decision of parseReport(text).decisions) {
      put("decisions", decision.decision, summary.created, 1);
      if (["reviewed", "acknowledged", "closed", "discarded"].includes(summary.status)) put("reviewed", decision.decision, summary.created, 1);
    }
  }

  private indexShortTitle(db: Connection, index: "task_search" | "report_search", table: "tasks" | "reports", id: string, title: string): void {
    const row = db.prepare(`SELECT rowid FROM ${table} WHERE id = ?`).get(id);
    const record = Number(row?.rowid);
    db.prepare("DELETE FROM short_search WHERE kind = ? AND record = ?").run(index, record);
    const grams = new Set<string>();
    for (const text of [id.toLowerCase(), title]) {
      const points = [...text];
      for (let offset = 0; offset < points.length; offset += 1) {
        grams.add(points[offset]!);
        if (offset + 1 < points.length) grams.add(points[offset]! + points[offset + 1]!);
      }
    }
    const insert = db.prepare("INSERT INTO short_search(kind, gram, record) VALUES (?, ?, ?)");
    for (const gram of grams) insert.run(index, gram, record);
  }

  private recordEvent(db: Connection, event: ManagerEvent): void {
    const result = db.prepare("INSERT INTO events(event) VALUES (?) RETURNING seq").get(JSON.stringify(event));
    if ((event.type === "branch_merged" || event.type === "merge_confirmed") && typeof event.branch === "string") {
      db.prepare("INSERT OR IGNORE INTO merged_branches(name) VALUES (?)").run(event.branch);
      this.putBranchState(db, event.branch, "merged");
    }
    if (event.type === "cycle_finished") {
      const cost = (event.usage as { cost?: number } | undefined)?.cost;
      if (cost !== undefined) this.statistic(db, `event:${result?.seq}`)("managerCost", "", event.at, cost);
    }
  }

  statistics(now: number): Statistics {
    return this.open(true, (db) => {
      db.exec("BEGIN");
      const range = db.prepare(`SELECT key, sum(total) AS total, sum(entries) AS entries FROM (
        SELECT key, total, entries FROM statistics_daily WHERE kind = ? AND day >= ?
        UNION ALL SELECT key, value AS total, 1 AS entries FROM statistics WHERE kind = ? AND at >= ? AND at < ?
      ) GROUP BY key`);
      const rows = (kind: string, days: number) => {
        const from = now - days * DAY_MS;
        const firstFullDay = Math.ceil(from / DAY_MS) * DAY_MS;
        return range.all(kind, firstFullDay, kind, from, firstFullDay);
      };
      const grouped = (kind: string, days: number) => Object.fromEntries(rows(kind, days).map(row => [String(row.key), Number(row.total)]));
      const workerCosts = rows("workerCost", 7)[0];
      const managerCosts = rows("managerCost", 7)[0];
      const scalar = (kind: string) => grouped(kind, 7)[""] ?? 0;
      const outcomes = grouped("runs", 7);
      const branches = { produced: 0, merged: 0, open: 0, gone: 0 };
      for (const row of db.prepare(`SELECT states.state, count(*) AS total FROM branch_states AS states JOIN (
        SELECT DISTINCT key FROM statistics WHERE kind = 'branch' AND at >= ?
      ) AS recent ON recent.key = states.name GROUP BY states.state`).all(now - 30 * DAY_MS)) {
        const total = Number(row.total);
        branches[row.state as BranchState] = total;
        branches.produced += total;
      }
      return {
        week: {
          runs: Object.values(outcomes).reduce((sum, count) => sum + count, 0), completedRuns: scalar("completed"),
          workerCost: Number(workerCosts?.total ?? 0), workerCostRuns: Number(workerCosts?.entries ?? 0),
          managerCost: Number(managerCosts?.total ?? 0), managerCostCycles: Number(managerCosts?.entries ?? 0),
          outcomes, exploration: scalar("exploration"), decisions: grouped("reviewed", 7),
        },
        month: { decisions: { approve: 0, reject: 0, revise: 0, pending: 0, ...grouped("decisions", 30) }, branches },
      };
    });
  }

  weeklyUsageSamples(now: number) {
    const from = now - 7 * DAY_MS;
    return this.open(true, (db) => {
      db.exec("BEGIN");
      const start = new Date(from).toISOString();
      const end = new Date(now).toISOString();
      const readUsage = (rows: Row[]) => rows.map((row) => row.usage === null ? undefined : decode<unknown>(row.usage));
      const manager = db.prepare(`SELECT event -> '$.usage' AS usage FROM events
        WHERE json_extract(event, '$.type') = 'cycle_finished'
          AND coalesce(json_extract(event, '$.skipped'), '') = ''
          AND julianday(json_extract(event, '$.at')) BETWEEN julianday(?) AND julianday(?)`).all(start, end);
      const workers = db.prepare(`SELECT run.value -> '$.usage' AS usage FROM tasks, json_each(tasks.body, '$.runs') AS run
        WHERE tasks.id IN (SELECT source FROM statistics WHERE kind = 'runs' AND at BETWEEN ? AND ?)
          AND json_extract(run.value, '$.finishedAt') IS NOT NULL
          AND julianday(json_extract(run.value, '$.startedAt')) BETWEEN julianday(?) AND julianday(?)`).all(from, now, start, end);
      return { manager: readUsage(manager), workers: readUsage(workers) };
    });
  }

  branchNames(): string[] {
    return this.open(true, (db) => db.prepare("SELECT name FROM branch_states ORDER BY name").all().map((row) => String(row.name)));
  }

  private putBranchState(db: Connection, name: string, state: BranchState): void {
    const effective = state === "gone" && db.prepare("SELECT 1 FROM merged_branches WHERE name = ?").get(name) ? "merged" : state;
    db.prepare("INSERT INTO branch_states(name, state) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET state = excluded.state").run(name, effective);
  }

  writeBranchStates(states: ReadonlyMap<string, BranchState>): void {
    this.transaction((db) => { for (const [name, state] of states) this.putBranchState(db, name, state); });
  }

  readTask(id: string): Task | undefined {
    return this.open(true, (db) => {
      const row = db.prepare("SELECT body FROM tasks WHERE id = ?").get(id);
      return row && decode<Task>(row.body);
    });
  }

  writeTask(task: Task): void {
    this.transaction((db) => this.saveTask(db, task));
  }

  listTasks(statuses?: readonly TaskStatus[], limit?: number): Task[] {
    if (statuses?.length === 0) return [];
    const where = statuses ? `WHERE status IN (${placeholders(statuses)})` : "";
    return this.open(true, (db) => {
      const values = [...statuses ?? []];
      const rows = limit === undefined
        ? db.prepare(`SELECT body FROM tasks ${where} ORDER BY number`).all(...values)
        : db.prepare(`SELECT body FROM tasks ${where} ORDER BY number DESC LIMIT ?`).all(...values, limit).reverse();
      return rows.map((row) => decode<Task>(row.body));
    });
  }

  acceptedReviews(base: string): Task[] {
    return this.open(true, (db) => db.prepare("SELECT body FROM tasks WHERE base = ? AND status = 'accepted' ORDER BY number").all(base).map((row) => decode<Task>(row.body)));
  }

  toolTasks(status?: TaskStatus): { tasks: TaskSummary[]; omitted: number } {
    return this.open(true, (db) => {
      if (status) return { tasks: db.prepare("SELECT summary FROM tasks WHERE status = ? ORDER BY number").all(status).map((row) => decode<TaskSummary>(row.summary)), omitted: 0 };
      const active = db.prepare(`SELECT summary FROM tasks WHERE status IN ${ACTIVE_TASKS} ORDER BY number`).all();
      const recent = db.prepare(`SELECT summary FROM tasks WHERE status IN ${CLOSED_TASKS} ORDER BY number DESC LIMIT 20`).all().reverse();
      const total = Number(db.prepare(`SELECT sum(total) AS total FROM record_counts WHERE kind = 'tasks' AND status IN ${CLOSED_TASKS}`).get()?.total ?? 0);
      return { tasks: [...active, ...recent].map((row) => decode<TaskSummary>(row.summary)), omitted: total - recent.length };
    });
  }

  toolTaskPage(status: TaskStatus | undefined, before: number | undefined, limit: number): TaskSummary[] {
    return this.open(true, (db) => db.prepare("SELECT summary FROM tasks WHERE (? IS NULL OR status = ?) AND (? IS NULL OR number < ?) ORDER BY number DESC LIMIT ?")
      .all(status ?? null, status ?? null, before ?? null, before ?? null, limit).map((row) => decode<TaskSummary>(row.summary)));
  }

  findIncidentTask(incident: string): Task | undefined {
    return this.open(true, (db) => {
      const row = db.prepare("SELECT body FROM tasks WHERE incident = ? ORDER BY number LIMIT 1").get(incident);
      return row && decode<Task>(row.body);
    });
  }

  nextTaskId(): string {
    const highest = this.open(true, (db) => Number(db.prepare("SELECT max(number) AS highest FROM tasks").get()?.highest ?? 0));
    return `T-${String(highest + 1).padStart(4, "0")}`;
  }

  overview(options: ManagerOverviewQuery) {
    return this.open(true, (db) => {
      db.exec("BEGIN");
      const taskSearch = search(options.taskQuery, "number", "task_search");
      const reportSearch = search(options.reportQuery, "number", "report_search");
      const monitoringKind = options.reportKind === "monitoring" ? 1 : options.reportKind === "development" ? 0 : undefined;
      const reportKind = monitoringKind === 1 ? "incident IS NOT NULL" : monitoringKind === 0 ? "incident IS NULL" : "1";
      const recent = "status = 'for-info' AND created > ?";
      const taskFilter = `status IN ${CLOSED_TASKS} AND ${taskSearch.clause}`;
      const reportFilter = `NOT (${ATTENTION}) AND NOT (${recent}) AND ${reportKind} AND ${reportSearch.clause}`;
      const reports = (sql: string, ...values: Value[]) => db.prepare(sql).all(...values).map((row) => decode<ReportSummary>(row.summary));
      const tasks = (sql: string, ...values: Value[]) => db.prepare(sql).all(...values).map((row) => decode<TaskSummary>(row.summary));
      const pending = db.prepare("SELECT monitoring, total FROM record_counts WHERE kind = 'reports' AND status = 'awaiting-review'").all();
      const awaitingReview = { development: 0, monitoring: 0 };
      for (const row of pending) awaitingReview[row.monitoring ? "monitoring" : "development"] = Number(row.total);
      const recentReports = reports(`SELECT summary FROM reports WHERE ${recent} AND ${reportKind} ORDER BY id DESC`, options.recentAfter);
      const reportHistory: Page<ReportSummary> = {
        items: options.reportLimit ? reports(`SELECT summary FROM reports WHERE ${reportFilter} ORDER BY ${reportSearch.rank}id DESC LIMIT ?`, options.recentAfter, ...reportSearch.values, ...reportSearch.rankValues, options.reportLimit) : [],
        total: reportSearch.values.length
          ? Number(db.prepare(`SELECT count(*) AS total FROM reports WHERE ${reportFilter}`).get(options.recentAfter, ...reportSearch.values)?.total ?? 0)
          : Number(db.prepare(`SELECT sum(total) AS total FROM record_counts WHERE kind = 'reports' AND NOT (${ATTENTION}) AND (? IS NULL OR monitoring = ?)`).get(monitoringKind ?? null, monitoringKind ?? null)?.total ?? 0) - recentReports.length,
      };
      const taskHistory: Page<TaskSummary> = {
        items: options.taskLimit ? tasks(`SELECT summary FROM tasks WHERE ${taskFilter} ORDER BY ${taskSearch.rank}updated DESC, id DESC LIMIT ?`, ...taskSearch.values, ...taskSearch.rankValues, options.taskLimit) : [],
        total: Number((taskSearch.values.length
          ? db.prepare(`SELECT count(*) AS total FROM tasks WHERE ${taskFilter}`).get(...taskSearch.values)
          : db.prepare(`SELECT sum(total) AS total FROM record_counts WHERE kind = 'tasks' AND status IN ${CLOSED_TASKS}`).get())?.total ?? 0),
      };
      return {
        reports: {
          awaitingReview,
          attention: reports(`SELECT summary FROM reports WHERE ${ATTENTION} AND ${reportKind} ORDER BY id DESC`),
          recent: recentReports,
          history: reportHistory.items,
          historyTotal: reportHistory.total,
        },
        tasks: {
          active: tasks(`SELECT summary FROM tasks WHERE status IN ${ACTIVE_TASKS} AND ${taskSearch.clause} ORDER BY updated DESC, id DESC`, ...taskSearch.values),
          closed: taskHistory.items,
          closedTotal: taskHistory.total,
        },
      };
    });
  }

  cycleRecords() {
    return this.open(true, (db) => {
      db.exec("BEGIN");
      const active = db.prepare(`SELECT body FROM tasks WHERE status IN ${ACTIVE_TASKS} ORDER BY number`).all();
      const recent = db.prepare(`SELECT body FROM tasks WHERE status IN ${CLOSED_TASKS} ORDER BY number DESC LIMIT 10`).all().reverse();
      const reports = db.prepare(`SELECT summary FROM (
        SELECT id, summary FROM reports WHERE ${ATTENTION}
        UNION ALL
        SELECT id, summary FROM reports WHERE status = 'acknowledged' AND id IN (SELECT source FROM statistics WHERE kind = 'reviewed' AND key IN ('pending', 'revise'))
      ) ORDER BY id DESC`).all();
      return { tasks: [...active, ...recent].map((row) => decode<Task>(row.body)), reports: reports.map((row) => decode<ReportSummary>(row.summary)), errors: [] };
    });
  }

  listReports(statuses?: readonly ReportStatus[], limit?: number, before?: string): ReportSummary[] {
    if (statuses?.length === 0) return [];
    const filters = [...(statuses ? [`status IN (${placeholders(statuses)})`] : []), ...(before === undefined ? [] : ["id < ?"])];
    const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
    const values = [...statuses ?? [], ...(before === undefined ? [] : [before]), ...(limit === undefined ? [] : [limit])];
    return this.open(true, (db) => db.prepare(`SELECT summary FROM reports ${where} ORDER BY id DESC${limit === undefined ? "" : " LIMIT ?"}`).all(...values).map((row) => decode<ReportSummary>(row.summary)));
  }

  readReport(id: string): string | undefined {
    return this.open(true, (db) => db.prepare("SELECT text FROM reports WHERE id = ?").get(id)?.text as string | undefined);
  }

  readAudit(id: string): ReportAudit | undefined {
    return this.open(true, (db) => {
      const audit = db.prepare("SELECT audit FROM reports WHERE id = ?").get(id)?.audit;
      return audit == null ? undefined : decode<ReportAudit>(audit);
    });
  }

  createReport<T>(day: string, build: (next: number) => { text: string; audit: ReportAudit; result: T }): T {
    return this.transaction((db) => {
      const last = db.prepare("SELECT id FROM reports WHERE id > ? AND id <= ? ORDER BY id DESC LIMIT 1").get(`R-${day}-`, `R-${day}-999`)?.id as string | undefined;
      const { text, audit, result } = build(last ? Number(last.slice(-3)) + 1 : 1);
      this.saveReport(db, text, audit);
      return result;
    });
  }

  updateReport<T>(id: string, transform: (current: string | undefined) => { text: string; result: T }): T {
    return this.transaction((db) => {
      const { text, result } = transform(db.prepare("SELECT text FROM reports WHERE id = ?").get(id)?.text as string | undefined);
      this.saveReport(db, text);
      return result;
    });
  }

  readState(): ManagerState {
    return this.open(true, (db) => {
      const row = db.prepare("SELECT body FROM manager_state WHERE id = 1").get();
      return row ? decode<ManagerState>(row.body) : { notifications: [] };
    });
  }

  writeState(state: ManagerState): void {
    this.open(false, (db) => db.prepare("INSERT INTO manager_state(id, body) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body").run(JSON.stringify(state)));
  }

  appendEvent(event: ManagerEvent): void {
    this.transaction((db) => this.recordEvent(db, event));
  }

  recentEvents(limit: number): ManagerEvent[] {
    return this.open(true, (db) => db.prepare("SELECT event FROM events ORDER BY seq DESC LIMIT ?").all(limit).reverse().map((row) => decode<ManagerEvent>(row.event)));
  }
}