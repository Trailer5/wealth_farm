import { randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { appendFile, link, mkdir, mkdtemp, open, readdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { isProcessAlive } from "../core/ownership.ts";
import { ManagerDatabase, type ManagerOverviewQuery } from "./database.ts";
import { readJsonFile, withFileLock, writeFileAtomic } from "./files.ts";
import { composeReportAudit, composeReportBody, parseReport, renderReport, REPORT_ID_PATTERN, reportTag, summarizeReport, type ParsedReport, type ReportDraft } from "./reports.ts";
import type { ManagerDuty, ManagerEvent, ManagerState, ReportAudit, ReportMeta, ReportStatus, ReportSummary, Task, TaskStatus } from "./types.ts";

export const TASK_ID_PATTERN = /^T-\d{4,}$/;
const OBJECTIVES_TEMPLATE = "# 目标\n\n由项目负责人维护。manager 每一轮都会读取本文件，但不会修改它。\n";
const EVENTS_TAIL_BYTES = 256 * 1024;
const DATABASE_FILE = "manager.sqlite";
const REPORT_FILE = /^R-\d{8}-\d{3}\.md$/;

export class ReportConflictError extends Error {
  constructor(id: string) {
    super(`report ${id} was changed by someone else; reload it and apply your edits again`);
    this.name = "ReportConflictError";
  }
}

export class ManagerNotFoundError extends Error {
  constructor(what: string) {
    super(`${what} not found`);
    this.name = "ManagerNotFoundError";
  }
}

export type StoredReport = { readonly text: string; readonly tag: string; readonly report: ParsedReport };

export class ManagerStore {
  readonly root: string;
  readonly paths: {
    readonly tasks: string;
    readonly reports: string;
    readonly cycles: string;
    readonly run: string;
    readonly logs: string;
    readonly objectives: string;
    readonly duties: string;
    readonly notes: string;
    readonly ideas: string;
    readonly lessons: string;
    readonly state: string;
    readonly events: string;
    readonly socket: string;
    readonly hostPid: string;
  };

  constructor(root: string) {
    this.root = path.resolve(root);
    const run = path.join(this.root, "run");
    this.paths = {
      tasks: path.join(this.root, "tasks"),
      reports: path.join(this.root, "reports"),
      cycles: path.join(this.root, "cycles"),
      run,
      logs: path.join(this.root, "logs"),
      objectives: path.join(this.root, "objectives.md"),
      duties: path.join(this.root, "duties.json"),
      notes: path.join(this.root, "notes.md"),
      ideas: path.join(this.root, "ideas.md"),
      lessons: path.join(this.root, "lessons.md"),
      state: path.join(this.root, "state.json"),
      events: path.join(this.root, "events.jsonl"),
      socket: path.join(run, "host.sock"),
      hostPid: path.join(run, "host.pid"),
    };
  }

  private get database(): ManagerDatabase | undefined {
    const file = path.join(this.root, DATABASE_FILE);
    return existsSync(file) ? new ManagerDatabase(file) : undefined;
  }

  readOverview(options: ManagerOverviewQuery) {
    return this.database?.overview(options);
  }

  readStatistics(now: number = Date.now()) {
    return this.database?.statistics(now);
  }

  readWeeklyUsageSamples(now: number = Date.now()) {
    return this.database?.weeklyUsageSamples(now);
  }

  async cycleRecords() {
    const indexed = this.database?.cycleRecords();
    if (indexed) return indexed;
    const [tasks, result] = await Promise.all([this.listTasks(), this.listReports()]);
    return { tasks, ...result };
  }

  toolTasks(status?: TaskStatus) {
    return this.database?.toolTasks(status);
  }

  toolTaskPage(status: TaskStatus | undefined, before: number | undefined, limit: number) {
    return this.database?.toolTaskPage(status, before, limit);
  }

  async init(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    for (const directory of [this.paths.tasks, this.paths.reports, this.paths.cycles, this.paths.run, this.paths.logs]) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
    }
    await writeFile(this.paths.objectives, OBJECTIVES_TEMPLATE, { flag: "wx", mode: 0o600 }).catch((error: { code?: string }) => {
      if (error.code !== "EEXIST") throw error;
    });
  }

  async reconcileBranches(projectRoot: string): Promise<void> {
    const db = this.database;
    if (!db) throw new Error("Manager storage is not using SQLite");
    const { readBranchStates } = await import("../repo/branches.ts");
    db.writeBranchStates(await readBranchStates(projectRoot, db.branchNames()));
  }

  async migrateToSQLite(projectRoot?: string): Promise<{ tasks: number; reports: number; events: number }> {
    if (this.database) throw new Error("Manager storage is already using SQLite");
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    return withFileLock(path.join(this.root, ".sqlite-migration.lock"), async () => {
      if (this.database) throw new Error("Manager storage is already using SQLite");
      await this.requireStopped();
      const taskNames = (await this.legacyNames(this.paths.tasks)).filter((name) => TASK_ID_PATTERN.test(path.basename(name, ".json")) && name.endsWith(".json"));
      const reportNames = (await this.legacyNames(this.paths.reports)).filter((name) => REPORT_FILE.test(name));
      const tasks = await Promise.all(taskNames.map(async (name) => {
        const task = JSON.parse(await readFile(path.join(this.paths.tasks, name), "utf8")) as Task;
        if (`${task.id}.json` !== name) throw new Error(`Task ID does not match ${name}`);
        return task;
      }));
      const reports = await Promise.all(reportNames.map(async (name) => {
        const text = await readFile(path.join(this.paths.reports, name), "utf8");
        const { id } = parseReport(text).meta;
        if (`${id}.md` !== name) throw new Error(`Report ID does not match ${name}`);
        const audit = await this.readAudit(id);
        if (audit && audit.report !== id) throw new Error(`Audit ID does not match ${name}`);
        return { text, audit };
      }));
      const events = (await this.readText(this.paths.events)).split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line) as ManagerEvent);
      const state = await this.readState();
      const temporaryDir = await mkdtemp(path.join(this.root, ".sqlite-import-"));
      try {
        const file = path.join(temporaryDir, DATABASE_FILE);
        await writeFile(file, "", { flag: "wx", mode: 0o600 });
        const db = new ManagerDatabase(file);
        db.initialize();
        db.importRecords({ tasks, reports, events, state });
        if (projectRoot) {
          const { readBranchStates } = await import("../repo/branches.ts");
          db.writeBranchStates(await readBranchStates(projectRoot, db.branchNames()));
        }
        await this.requireStopped();
        await link(file, path.join(this.root, DATABASE_FILE));
      } finally {
        await rm(temporaryDir, { recursive: true, force: true });
      }
      return { tasks: tasks.length, reports: reports.length, events: events.length };
    }, { staleMs: Infinity });
  }

  private async requireStopped(): Promise<void> {
    const pid = Number((await this.readText(this.paths.hostPid)).trim());
    if (Number.isSafeInteger(pid) && pid > 0 && isProcessAlive(pid)) throw new Error(`Stop Manager host ${pid} before migrating`);
  }

  private legacyNames(directory: string): Promise<string[]> {
    return readdir(directory).catch((error: { code?: string }) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
  }

  private taskFile(id: string): string {
    if (!TASK_ID_PATTERN.test(id)) throw new ManagerNotFoundError(`task ${JSON.stringify(id)}`);
    return path.join(this.paths.tasks, `${id}.json`);
  }

  private reportFile(id: string): string {
    if (!REPORT_ID_PATTERN.test(id)) throw new ManagerNotFoundError(`report ${JSON.stringify(id)}`);
    return path.join(this.paths.reports, `${id}.md`);
  }

  private auditFile(id: string): string {
    return this.reportFile(id).replace(/\.md$/, ".audit.json");
  }

  // The manager's own record of a report: tasks, origins and exact deliverables; absent for older reports.
  async readAudit(id: string): Promise<ReportAudit | undefined> {
    const file = this.auditFile(id);
    const db = this.database;
    return db ? db.readAudit(id) : readJsonFile<ReportAudit | undefined>(file, undefined);
  }

  async listTasks(statuses?: readonly TaskStatus[], limit?: number): Promise<Task[]> {
    const db = this.database;
    if (db) return db.listTasks(statuses, limit);
    const names = (await readdir(this.paths.tasks).catch(() => [] as string[])).filter((name) => /^T-\d{4,}\.json$/.test(name)).sort();
    const tasks: Task[] = [];
    for (const name of names) {
      const task = await readJsonFile<Task | undefined>(path.join(this.paths.tasks, name), undefined);
      if (task && (!statuses || statuses.includes(task.status))) tasks.push(task);
    }
    return limit === undefined ? tasks : limit === 0 ? [] : tasks.slice(-limit);
  }

  async acceptedReviews(base: string): Promise<Task[]> {
    const db = this.database;
    return db ? db.acceptedReviews(base) : (await this.listTasks(["accepted"])).filter((task) => task.base === base);
  }

  async readTask(id: string): Promise<Task | undefined> {
    const file = this.taskFile(id);
    const db = this.database;
    return db ? db.readTask(id) : readJsonFile<Task | undefined>(file, undefined);
  }

  async writeTask(task: Task): Promise<void> {
    const file = this.taskFile(task.id);
    const db = this.database;
    if (db) db.writeTask(task);
    else await writeFileAtomic(file, `${JSON.stringify(task, null, 2)}\n`);
  }

  async findIncidentTask(incident: string): Promise<Task | undefined> {
    const db = this.database;
    return db ? db.findIncidentTask(incident) : (await this.listTasks()).find((task) => task.origin.incidentId === incident);
  }

  async nextTaskId(): Promise<string> {
    const db = this.database;
    if (db) return db.nextTaskId();
    const names = await readdir(this.paths.tasks).catch(() => [] as string[]);
    const highest = names.reduce((max, name) => Math.max(max, Number(/^T-(\d+)\.json$/.exec(name)?.[1] ?? 0)), 0);
    return `T-${String(highest + 1).padStart(4, "0")}`;
  }

  async listReports(statuses?: readonly ReportStatus[], limit?: number, before?: string): Promise<{ reports: ReportSummary[]; errors: { file: string; error: string }[] }> {
    const db = this.database;
    if (db) return { reports: db.listReports(statuses, limit, before), errors: [] };
    const names = (await this.legacyNames(this.paths.reports)).filter((name) => REPORT_FILE.test(name) && (before === undefined || name.slice(0, -3) < before)).sort().reverse();
    const reports: ReportSummary[] = [];
    const errors: { file: string; error: string }[] = [];
    for (const name of names) {
      try {
        const report = summarizeReport(await readFile(path.join(this.paths.reports, name), "utf8"));
        if (!statuses || statuses.includes(report.status)) reports.push(report);
      } catch (error) {
        errors.push({ file: name, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return { reports: limit === undefined ? reports : reports.slice(0, limit), errors };
  }

  async readReport(id: string): Promise<StoredReport | undefined> {
    const file = this.reportFile(id);
    const db = this.database;
    if (db) {
      const text = db.readReport(id);
      return text === undefined ? undefined : { text, tag: reportTag(text), report: parseReport(text) };
    }
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return undefined;
      throw error;
    }
    return { text, tag: reportTag(text), report: parseReport(text) };
  }

  private lock<T>(action: () => Promise<T>): Promise<T> {
    return withFileLock(path.join(this.paths.reports, ".lock"), action);
  }

  // Only for new reports: prepare both files before publishing audit then body without replacing either target.
  // Rollback handles reported I/O failures, not process termination between the two links.
  private async createReportFiles(id: string, audit: string, body: string): Promise<void> {
    const files = [{ file: this.auditFile(id), content: audit }, { file: this.reportFile(id), content: body }];
    const temporaryFiles: string[] = [];
    const createdFiles: string[] = [];
    const cleanupErrors: Error[] = [];
    try {
      for (const { file, content } of files) {
        const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
        const handle = await open(temporary, "wx", 0o600);
        temporaryFiles.push(temporary);
        try {
          await handle.writeFile(content);
        } catch (error) {
          await handle.close().catch((closeError) => {
            cleanupErrors.push(new Error(`could not close ${temporary}`, { cause: closeError }));
          });
          throw error;
        }
        await handle.close();
      }
      for (let index = 0; index < files.length; index += 1) {
        const file = files[index]!.file;
        await link(temporaryFiles[index]!, file);
        createdFiles.push(file);
      }
      while (temporaryFiles.length) {
        await unlink(temporaryFiles[temporaryFiles.length - 1]!);
        temporaryFiles.pop();
      }
    } catch (error) {
      // Only unlink names whose exclusive creation succeeded here; EEXIST never grants ownership.
      for (const file of [...createdFiles].reverse().concat([...temporaryFiles].reverse())) {
        try {
          await unlink(file);
        } catch (cleanupError) {
          if ((cleanupError as { code?: string }).code !== "ENOENT") {
            cleanupErrors.push(new Error(`could not remove ${file}`, { cause: cleanupError }));
          }
        }
      }
      if (cleanupErrors.length) {
        throw new AggregateError([error, ...cleanupErrors], `creating report ${id} failed; rollback or temporary cleanup also failed`, { cause: error });
      }
      throw error;
    }
  }

  async createReport(input: { title: string; draft: ReportDraft; tasks: readonly string[]; now: Date; replaces?: readonly string[]; incidentId?: string }): Promise<ReportMeta> {
    const day = input.now.toISOString().slice(0, 10).replace(/-/g, "");
    const build = (next: number) => {
      if (next > 999) throw new Error("too many reports today");
      const at = input.now.toISOString();
      const decisions = input.draft.decisions?.length ?? 0;
      const meta: ReportMeta = {
        id: `R-${day}-${String(next).padStart(3, "0")}`,
        ...(input.incidentId ? { incidentId: input.incidentId } : {}),
        title: input.title,
        status: decisions > 0 ? "awaiting-review" : "for-info",
        revision: 1,
        created: at,
        updated: at,
        tasks: [...input.tasks],
      };
      return { result: meta, audit: composeReportAudit(meta, input.draft, input.replaces), text: renderReport(meta, composeReportBody(input.draft)) };
    };
    const db = this.database;
    if (db) return db.createReport(day, build);
    return this.lock(async () => {
      const names = await readdir(this.paths.reports);
      const used = names.map((name) => new RegExp(`^R-${day}-(\\d{3})\\.md$`).exec(name)?.[1]).filter(Boolean).map(Number);
      const { result, audit, text } = build((used.length ? Math.max(...used) : 0) + 1);
      await this.createReportFiles(result.id, `${JSON.stringify(audit, null, 2)}\n`, text);
      return result;
    });
  }

  // Read-modify-write under the reports lock; expectedTag rejects the write when the file changed since it was read.
  async updateReport(id: string, expectedTag: string | undefined, transform: (text: string) => string): Promise<StoredReport> {
    const file = this.reportFile(id);
    const update = (current: string | undefined) => {
      if (current === undefined) throw new ManagerNotFoundError(`report ${id}`);
      if (expectedTag !== undefined && expectedTag !== reportTag(current)) throw new ReportConflictError(id);
      const text = transform(current);
      const report = parseReport(text);
      if (report.meta.id !== id) throw new Error("a report cannot change its id");
      if (report.meta.incidentId !== parseReport(current).meta.incidentId) throw new Error("a report cannot change its incident");
      return { text, result: { text, tag: reportTag(text), report } };
    };
    const db = this.database;
    if (db) return db.updateReport(id, update);
    return this.lock(async () => {
      const { text, result } = update((await this.readReport(id))?.text);
      await writeFileAtomic(file, text);
      return result;
    });
  }

  async readText(file: string): Promise<string> {
    return readFile(file, "utf8").catch((error: { code?: string }) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
  }

  readObjectives(): Promise<string> {
    return this.readText(this.paths.objectives);
  }

  async readDuties(): Promise<ManagerDuty[]> {
    const text = (await this.readText(this.paths.duties)).trim();
    if (!text) return [];
    const input: unknown = JSON.parse(text);
    if (!Array.isArray(input)) throw new Error("duties.json must be an array of { id, instructions }");
    const seen = new Set<string>();
    return input.map((item: unknown) => {
      if (!item || typeof item !== "object" || !("id" in item) || !("instructions" in item) ||
          typeof item.id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(item.id) ||
          typeof item.instructions !== "string" || !item.instructions.trim()) {
        throw new Error("duties.json entries need an id and non-empty instructions");
      }
      if (seen.has(item.id)) throw new Error(`duplicate duty id in duties.json: ${item.id}`);
      seen.add(item.id);
      return { id: item.id, instructions: item.instructions.trim() };
    });
  }

  readNotes(): Promise<string> {
    return this.readText(this.paths.notes);
  }

  writeNotes(text: string): Promise<void> {
    return this.writeText(this.paths.notes, text);
  }

  writeText(file: string, text: string): Promise<void> {
    return writeFileAtomic(file, text.endsWith("\n") ? text : `${text}\n`);
  }

  // A saved task output, read from its offset; undefined when the task has no such file.
  async readArtifact(taskId: string, relativeFile: string, offset: number, length: number): Promise<{ text: string; total: number } | undefined> {
    const taskDirectory = path.resolve(this.paths.tasks, path.basename(this.taskFile(taskId), ".json"));
    const file = path.resolve(this.root, relativeFile);
    if (!file.startsWith(`${taskDirectory}${path.sep}`)) return undefined;
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
    if (!handle) return undefined;
    try {
      if (!(await handle.stat()).isFile()) return undefined;
      const stream = handle.createReadStream({ autoClose: false, encoding: "utf8" });
      let total = 0;
      let text = "";
      for await (const chunk of stream as AsyncIterable<string>) {
        const start = Math.max(0, offset - total);
        let end = Math.min(chunk.length, offset + length - total);
        const boundary = chunk.charCodeAt(end - 1);
        if (boundary >= 0xd800 && boundary <= 0xdbff) end += 1;
        if (start < end) text += chunk.slice(start, end);
        total += chunk.length;
      }
      return { text, total };
    } finally {
      await handle.close();
    }
  }

  async readState(): Promise<ManagerState> {
    const db = this.database;
    return db ? db.readState() : readJsonFile<ManagerState>(this.paths.state, { notifications: [] });
  }

  async writeState(state: ManagerState): Promise<void> {
    const db = this.database;
    if (db) db.writeState(state);
    else await writeFileAtomic(this.paths.state, `${JSON.stringify(state, null, 2)}\n`);
  }

  async appendEvent(event: ManagerEvent): Promise<void> {
    const db = this.database;
    if (db) db.appendEvent(event);
    else await appendFile(this.paths.events, `${JSON.stringify(event)}\n`, { mode: 0o600 });
  }

  async fileCycleCostsSince(since: number) {
    let managerCost = 0;
    let managerCostCycles = 0;
    const file = await open(this.paths.events, "r").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (file) {
      try {
        for await (const line of file.readLines()) {
          let event: ManagerEvent;
          try {
            event = JSON.parse(line) as ManagerEvent;
          } catch {
            continue;
          }
          if (event?.type !== "cycle_finished" || !(Date.parse(event.at) >= since)) continue;
          const cost = (event.usage as { cost?: number } | undefined)?.cost;
          if (typeof cost !== "number" || !Number.isFinite(cost)) continue;
          managerCost += cost;
          managerCostCycles++;
        }
      } finally {
        await file.close();
      }
    }
    return { managerCost, managerCostCycles };
  }

  async recentEvents(limit: number): Promise<ManagerEvent[]> {
    const db = this.database;
    if (db) return db.recentEvents(limit);
    const info = await stat(this.paths.events).catch(() => undefined);
    if (!info) return [];
    const text = await readFile(this.paths.events, "utf8");
    const lines = text.slice(Math.max(0, text.length - EVENTS_TAIL_BYTES)).split("\n").filter(Boolean);
    const events: ManagerEvent[] = [];
    for (const line of lines.slice(-limit)) {
      try {
        events.push(JSON.parse(line) as ManagerEvent);
      } catch {
        // A partial first line of the tail.
      }
    }
    return events;
  }
}
