import assert from "node:assert/strict";
import fs, { access, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it, type TestContext } from "node:test";
import { composeReportAudit, composeReportBody, renderReport } from "../src/manager/reports.ts";
import { ManagerStore } from "../src/manager/store.ts";
import type { ReportMeta } from "../src/manager/types.ts";

const now = new Date("2030-01-08T00:00:00.000Z");
const reportId = (number: string) => `R-20300108-${number}`;
const input = {
  title: "report",
  draft: {
    summary: "summary",
    decisions: [{ title: "decision", proposal: "proposal", audit: { tasks: ["T-0108"], source: "decision source" } }],
    findings: [{ title: "finding", detail: "evidence", audit: { tasks: ["T-0106"], source: "finding source" } }],
  },
  tasks: ["T-0108", "T-0106"],
  replaces: ["R-20300107-003"],
  now,
};

// Existing-file fixtures use the production formats; all allocation and listing go through the real Store.
async function seedReport(store: ManagerStore, id: string, parts: readonly ("md" | "audit.json")[]): Promise<void> {
  const meta: ReportMeta = { id, title: id, status: "for-info", revision: 1, created: now.toISOString(), updated: now.toISOString(), tasks: [] };
  const draft = { summary: "existing report" };
  for (const part of parts) {
    const content = part === "md" ? renderReport(meta, composeReportBody(draft)) : `${JSON.stringify(composeReportAudit(meta, draft), null, 2)}\n`;
    await writeFile(path.join(store.paths.reports, `${id}.${part}`), content);
  }
}

// fs/promises named imports must be refreshed after installing and after restoring these narrow fault injections.
function syncFsMocks(t: TestContext): void {
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

describe("manager report creation", { concurrency: false }, () => {
  let root: string;
  let store: ManagerStore;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "manager-report-incomplete-"));
    store = new ManagerStore(root);
    await store.init();
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("returns only after both complete files exist and lists info and pending-decision reports", async (t) => {
    const info = await store.createReport({ title: "info", draft: { summary: "s" }, tasks: [], now });
    const pending = await store.createReport(input);
    assert.equal(info.id, reportId("001"));
    assert.equal(info.status, "for-info");
    assert.equal(pending.id, reportId("002"));
    assert.equal(pending.status, "awaiting-review");
    const body = await readFile(path.join(store.paths.reports, `${pending.id}.md`), "utf8");
    const audit = await readFile(path.join(store.paths.reports, `${pending.id}.audit.json`), "utf8");
    assert.equal(body, renderReport(pending, composeReportBody(input.draft)));
    assert.equal(audit, `${JSON.stringify(composeReportAudit(pending, input.draft, input.replaces), null, 2)}\n`);
    assert.equal((await store.readAudit(info.id))!.report, info.id);
    assert.deepEqual((await store.readReport(pending.id))!.report.decisions.map((item) => [item.id, item.decision]), [["D1", "pending"]]);
    assert.deepEqual(await store.listReports(), {
      reports: [{ ...pending, decisions: 1, pendingDecisions: 1 }, { ...info, decisions: 0, pendingDecisions: 0 }],
      errors: [],
    });
    const files = (await readdir(store.paths.reports)).sort();
    assert.deepEqual(files, [`${info.id}.audit.json`, `${info.id}.md`, `${pending.id}.audit.json`, `${pending.id}.md`]);
    t.diagnostic(JSON.stringify({ normalReturn: true, files, bodyComplete: true, auditComplete: true }));
  });

  it("rolls back the audit when body publication fails, then reuses the id without changing an existing pair", async (t) => {
    const oldId = reportId("001");
    await seedReport(store, oldId, ["md", "audit.json"]);
    const oldBody = await readFile(path.join(store.paths.reports, `${oldId}.md`));
    const oldAudit = await readFile(path.join(store.paths.reports, `${oldId}.audit.json`));
    const id = reportId("002");
    const auditFile = path.join(store.paths.reports, `${id}.audit.json`);
    const bodyFile = path.join(store.paths.reports, `${id}.md`);
    const failure = Object.assign(new Error("injected body link failure"), { code: "EIO" });
    const publications: string[] = [];
    let preparedAudit = "";
    let preparedBody = "";
    const originalLink = fs.link;
    const link = t.mock.method(fs, "link", async (...args: Parameters<typeof fs.link>) => {
      const [source, destination] = args;
      assert.ok(typeof source === "string" && source.startsWith(`${destination}.`) && source.endsWith(".tmp"));
      await access(path.join(store.paths.reports, ".lock"));
      if (destination === auditFile) {
        const names = await readdir(store.paths.reports);
        assert.equal(names.filter((name) => name.endsWith(".tmp")).length, 2, "both temporary files are prepared before any publication");
        preparedAudit = await readFile(source, "utf8");
        preparedBody = await readFile(path.join(store.paths.reports, names.find((name) => name.startsWith(`${id}.md.`) && name.endsWith(".tmp"))!), "utf8");
        await assert.rejects(access(bodyFile), { code: "ENOENT" });
      }
      publications.push(path.basename(String(destination)));
      if (destination === bodyFile) {
        assert.equal(publications.length, 2);
        assert.equal((await store.readAudit(id))!.report, id, "the audit is complete before the body is published");
        throw failure;
      }
      return originalLink(...args);
    });
    syncFsMocks(t);
    await assert.rejects(store.createReport(input), (error) => error === failure);
    link.mock.restore();
    syncBuiltinESMExports();
    assert.deepEqual(publications, [`${id}.audit.json`, `${id}.md`]);
    const filesAfterFailure = (await readdir(store.paths.reports)).sort();
    assert.deepEqual(filesAfterFailure, [`${oldId}.audit.json`, `${oldId}.md`], "no new final file, lock or temporary file remains");
    assert.equal(await store.readReport(id), undefined);
    assert.equal(await store.readAudit(id), undefined);
    const next = await store.createReport(input);
    assert.equal(next.id, id);
    assert.equal(preparedAudit, `${JSON.stringify(composeReportAudit(next, input.draft, input.replaces), null, 2)}\n`, "the audit temporary was complete before the first link");
    assert.equal(preparedBody, renderReport(next, composeReportBody(input.draft)), "the body temporary was complete before the first link");
    assert.equal((await store.readReport(id))!.text, renderReport(next, composeReportBody(input.draft)));
    assert.deepEqual(await store.readAudit(id), composeReportAudit(next, input.draft, input.replaces));
    assert.deepEqual(await readFile(path.join(store.paths.reports, `${oldId}.md`)), oldBody);
    assert.deepEqual(await readFile(path.join(store.paths.reports, `${oldId}.audit.json`)), oldAudit);
    t.diagnostic(JSON.stringify({ rejectedCode: failure.code, publications, filesAfterFailure, nextId: next.id, existingPairUnchanged: true, filesAfterRetry: (await readdir(store.paths.reports)).sort() }));
  });
  for (const stage of ["audit", "body"] as const) {
    it(`does not create temporary or final files when ${stage} generation fails`, async (t) => {
      const failure = new Error(`injected ${stage} generation failure`);
      const draft = stage === "body"
        ? { get summary(): string { throw failure; } }
        : { summary: "s", decisions: [{ title: "q", proposal: "p", get audit(): never { throw failure; } }] };
      let temporaryOpens = 0;
      const originalOpen = fs.open;
      t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
        if (String(args[0]).endsWith(".tmp")) temporaryOpens += 1;
        return originalOpen(...args);
      });
      syncFsMocks(t);
      await assert.rejects(store.createReport({ ...input, draft }), (error) => error === failure);
      assert.equal(temporaryOpens, 0);
      assert.deepEqual(await readdir(store.paths.reports), []);
      assert.equal((await store.createReport(input)).id, reportId("001"));
    });
  }

  for (const part of [1, 2]) {
    for (const operation of ["open", "write", "close"] as const) {
      it(`cleans all new files after temporary file ${part} ${operation} fails and allows a retry`, async (t) => {
        const failure = Object.assign(new Error(`injected temporary ${part} ${operation} failure`), { code: "EIO" });
        const originalOpen = fs.open;
        let opened = 0;
        let filesAtFailure: string[] = [];
        t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
          const temporary = String(args[0]).endsWith(".tmp");
          if (temporary) {
            opened += 1;
            assert.equal(args[1], "wx");
            if (opened === part && operation === "open") {
              filesAtFailure = (await readdir(store.paths.reports)).sort();
              throw failure;
            }
          }
          const handle = await originalOpen(...args);
          if (temporary) assert.equal((await handle.stat()).mode & 0o777, 0o600);
          if (temporary && opened === part && operation === "write") {
            const originalWrite = handle.writeFile.bind(handle);
            t.mock.method(handle, "writeFile", async () => {
              await originalWrite("partial contents");
              filesAtFailure = (await readdir(store.paths.reports)).sort();
              throw failure;
            });
          }
          if (temporary && opened === part && operation === "close") {
            const originalClose = handle.close.bind(handle);
            t.mock.method(handle, "close", async () => {
              await originalClose();
              filesAtFailure = (await readdir(store.paths.reports)).sort();
              throw failure;
            });
          }
          return handle;
        });
        syncFsMocks(t);
        await assert.rejects(store.createReport(input), (error) => error === failure);
        assert.equal(filesAtFailure.some((name) => /\.(md|audit\.json)$/.test(name)), false, "no final file is published while preparing either temporary file");
        assert.deepEqual(await readdir(store.paths.reports), [], "partial temporary files and the lock are cleaned");
        t.mock.restoreAll();
        syncBuiltinESMExports();
        const next = await store.createReport(input);
        assert.equal(next.id, reportId("001"));
        assert.equal((await store.readReport(next.id))!.text, renderReport(next, composeReportBody(input.draft)));
        assert.deepEqual(await store.readAudit(next.id), composeReportAudit(next, input.draft, input.replaces));
        t.diagnostic(JSON.stringify({ stage: `temporary-${part}-${operation}`, rejectedCode: failure.code, filesAtFailure, filesAfterFailure: [], nextId: next.id }));
      });
    }
  }

  it("preserves the write error and exposes a simultaneous handle close error", async (t) => {
    const failure = Object.assign(new Error("injected write failure"), { code: "EIO" });
    const closeFailure = Object.assign(new Error("injected close failure"), { code: "EBADF" });
    const originalOpen = fs.open;
    let temporary = "";
    t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
      const handle = await originalOpen(...args);
      if (String(args[0]).endsWith(".tmp")) {
        temporary = String(args[0]);
        const originalWrite = handle.writeFile.bind(handle);
        const originalClose = handle.close.bind(handle);
        t.mock.method(handle, "writeFile", async () => {
          await originalWrite("partial contents");
          throw failure;
        });
        t.mock.method(handle, "close", async () => {
          await originalClose();
          throw closeFailure;
        });
      }
      return handle;
    });
    syncFsMocks(t);
    await assert.rejects(store.createReport(input), (error) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.cause, failure);
      assert.equal(error.errors[0], failure);
      assert.equal(error.errors.length, 2);
      assert.equal(error.errors[1].cause, closeFailure);
      assert.ok(error.errors[1].message.includes(temporary));
      return true;
    });
    assert.deepEqual(await readdir(store.paths.reports), []);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    assert.equal((await store.createReport(input)).id, reportId("001"));
  });

  it("does not publish a body when audit publication fails and allows a retry", async (t) => {
    const failure = Object.assign(new Error("injected audit link failure"), { code: "EIO" });
    const publications: string[] = [];
    t.mock.method(fs, "link", async (...args: Parameters<typeof fs.link>) => {
      publications.push(path.basename(String(args[1])));
      assert.equal((await readdir(store.paths.reports)).filter((name) => name.endsWith(".tmp")).length, 2);
      throw failure;
    });
    syncFsMocks(t);
    await assert.rejects(store.createReport(input), (error) => error === failure);
    assert.deepEqual(publications, [`${reportId("001")}.audit.json`]);
    assert.deepEqual(await readdir(store.paths.reports), []);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    assert.equal((await store.createReport(input)).id, reportId("001"));
    t.diagnostic(JSON.stringify({ stage: "audit-link", rejectedCode: failure.code, filesAfterFailure: [], retryComplete: true }));
  });

  it("preserves an existing orphan audit byte-for-byte on a real EEXIST collision", async (t) => {
    const id = reportId("001");
    await seedReport(store, id, ["audit.json"]);
    const auditFile = path.join(store.paths.reports, `${id}.audit.json`);
    const before = await readFile(auditFile);
    const unlinks: string[] = [];
    const originalUnlink = fs.unlink;
    t.mock.method(fs, "unlink", async (...args: Parameters<typeof fs.unlink>) => {
      unlinks.push(String(args[0]));
      return originalUnlink(...args);
    });
    syncFsMocks(t);
    await assert.rejects(store.createReport(input), { code: "EEXIST" });
    assert.equal(unlinks.includes(auditFile), false);
    assert.deepEqual(await readFile(auditFile), before);
    assert.deepEqual(await readdir(store.paths.reports), [`${id}.audit.json`]);
    assert.deepEqual(await store.listReports(), { reports: [], errors: [] }, "only bodies determine the list; no missing-body proposal remains");
    t.diagnostic(JSON.stringify({ stage: "audit-collision", rejectedCode: "EEXIST", filesAfterFailure: await readdir(store.paths.reports), existingAuditUnchanged: true }));
  });

  it("preserves a body appearing after allocation on EEXIST and rolls back only the new audit", async (t) => {
    const id = reportId("001");
    const bodyFile = path.join(store.paths.reports, `${id}.md`);
    const originalLink = fs.link;
    let existingBody: Buffer;
    t.mock.method(fs, "link", async (...args: Parameters<typeof fs.link>) => {
      await originalLink(...args);
      if (String(args[1]).endsWith(".audit.json")) {
        await seedReport(store, id, ["md"]);
        existingBody = await readFile(bodyFile);
      }
    });
    const originalUnlink = fs.unlink;
    const unlinks: string[] = [];
    t.mock.method(fs, "unlink", async (...args: Parameters<typeof fs.unlink>) => {
      unlinks.push(String(args[0]));
      return originalUnlink(...args);
    });
    syncFsMocks(t);
    await assert.rejects(store.createReport(input), { code: "EEXIST" });
    assert.equal(unlinks.includes(bodyFile), false);
    assert.deepEqual(await readFile(bodyFile), existingBody!);
    assert.deepEqual(await readdir(store.paths.reports), [`${id}.md`]);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    assert.equal((await store.createReport(input)).id, reportId("002"));
    assert.deepEqual(await readFile(bodyFile), existingBody!);
    t.diagnostic(JSON.stringify({ stage: "body-collision", rejectedCode: "EEXIST", filesAfterFailure: [`${id}.md`], existingBodyUnchanged: true }));
  });

  it("never unlinks a temporary name whose exclusive open collided with an existing file", async (t) => {
    const originalOpen = fs.open;
    const originalUnlink = fs.unlink;
    let collidingTemporary = "";
    let temporaryOpens = 0;
    const unlinks: string[] = [];
    t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
      if (String(args[0]).endsWith(".tmp") && ++temporaryOpens === 2) {
        collidingTemporary = String(args[0]);
        await writeFile(collidingTemporary, "existing temporary bytes", { flag: "wx" });
      }
      return originalOpen(...args);
    });
    t.mock.method(fs, "unlink", async (...args: Parameters<typeof fs.unlink>) => {
      unlinks.push(String(args[0]));
      return originalUnlink(...args);
    });
    syncFsMocks(t);
    await assert.rejects(store.createReport(input), { code: "EEXIST" });
    assert.equal(unlinks.includes(collidingTemporary), false);
    assert.equal(await readFile(collidingTemporary, "utf8"), "existing temporary bytes");
    assert.deepEqual(await readdir(store.paths.reports), [path.basename(collidingTemporary)]);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    assert.equal((await store.createReport(input)).id, reportId("001"));
    assert.equal(await readFile(collidingTemporary, "utf8"), "existing temporary bytes");
  });

  it("rolls back body then audit if post-publication temporary cleanup fails, preserving the primary error", async (t) => {
    const old = await store.createReport(input);
    const oldBody = await readFile(path.join(store.paths.reports, `${old.id}.md`));
    const oldAudit = await readFile(path.join(store.paths.reports, `${old.id}.audit.json`));
    const failure = Object.assign(new Error("injected temporary cleanup failure"), { code: "EIO" });
    const originalUnlink = fs.unlink;
    const unlinks: string[] = [];
    let failed = false;
    let filesAtFailure: string[] = [];
    t.mock.method(fs, "unlink", async (...args: Parameters<typeof fs.unlink>) => {
      const file = String(args[0]);
      unlinks.push(path.basename(file));
      if (file.endsWith(".tmp") && !failed) {
        failed = true;
        filesAtFailure = (await readdir(store.paths.reports)).sort();
        throw failure;
      }
      return originalUnlink(...args);
    });
    syncFsMocks(t);
    await assert.rejects(store.createReport(input), (error) => error === failure);
    const id = reportId("002");
    assert.deepEqual(unlinks.slice(1, 3), [`${id}.md`, `${id}.audit.json`], "final files are rolled back in reverse publication order");
    const filesAfterFailure = (await readdir(store.paths.reports)).sort();
    assert.deepEqual(filesAfterFailure, [`${old.id}.audit.json`, `${old.id}.md`]);
    assert.deepEqual(await readFile(path.join(store.paths.reports, `${old.id}.md`)), oldBody);
    assert.deepEqual(await readFile(path.join(store.paths.reports, `${old.id}.audit.json`)), oldAudit);
    assert.equal((await store.createReport(input)).id, id);
    t.diagnostic(JSON.stringify({ stage: "temporary-cleanup", rejectedCode: failure.code, filesAtFailure, filesAfterFailure, rollbackOrder: unlinks.slice(1, 3), retryComplete: true, existingPairUnchanged: true }));
  });

  it("forgets successfully removed temporary names and diagnoses persistent post-publication cleanup failure", async (t) => {
    const failure = Object.assign(new Error("injected persistent audit temporary cleanup failure"), { code: "EACCES" });
    const originalUnlink = fs.unlink;
    let releasedTemporary = "";
    let stuckTemporary = "";
    let recreated = false;
    const unlinks: string[] = [];
    t.mock.method(fs, "unlink", async (...args: Parameters<typeof fs.unlink>) => {
      const file = String(args[0]);
      unlinks.push(path.basename(file));
      if (file.includes(".md.") && file.endsWith(".tmp")) releasedTemporary = file;
      if (file.includes(".audit.json.") && file.endsWith(".tmp")) {
        stuckTemporary = file;
        if (!recreated) {
          await writeFile(releasedTemporary, "unrelated file using a released temporary name", { flag: "wx" });
          recreated = true;
        }
        throw failure;
      }
      return originalUnlink(...args);
    });
    syncFsMocks(t);
    await assert.rejects(store.createReport(input), (error) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.cause, failure);
      assert.equal(error.errors[0], failure);
      assert.equal(error.errors.length, 2);
      assert.equal(error.errors[1].cause, failure);
      assert.ok(error.errors[1].message.includes(stuckTemporary));
      return true;
    });
    assert.equal(unlinks.filter((name) => name === path.basename(releasedTemporary)).length, 1, "a successfully removed name is no longer owned by this creation");
    assert.deepEqual(unlinks.slice(2, 4), [`${reportId("001")}.md`, `${reportId("001")}.audit.json`]);
    const filesAfterFailure = (await readdir(store.paths.reports)).sort();
    assert.deepEqual(filesAfterFailure, [path.basename(releasedTemporary), path.basename(stuckTemporary)].sort());
    assert.equal(await readFile(releasedTemporary, "utf8"), "unrelated file using a released temporary name");
    t.mock.restoreAll();
    syncBuiltinESMExports();
    assert.equal((await store.createReport(input)).id, reportId("001"));
    assert.equal(await readFile(releasedTemporary, "utf8"), "unrelated file using a released temporary name");
    t.diagnostic(JSON.stringify({ stage: "persistent-post-publication-cleanup", primaryCode: failure.code, cleanupCode: failure.code, filesAfterFailure, releasedNameUnchanged: true, retryComplete: true }));
  });

  it("exposes a persistent temporary cleanup error alongside EEXIST without deleting the existing audit", async (t) => {
    const id = reportId("001");
    await seedReport(store, id, ["audit.json"]);
    const auditFile = path.join(store.paths.reports, `${id}.audit.json`);
    const oldAudit = await readFile(auditFile);
    const cleanupFailure = Object.assign(new Error("injected unlink failure"), { code: "EACCES" });
    let stuckTemporary = "";
    const originalLink = fs.link;
    t.mock.method(fs, "link", async (...args: Parameters<typeof fs.link>) => {
      stuckTemporary = String(args[0]);
      return originalLink(...args);
    });
    const originalUnlink = fs.unlink;
    const unlinks: string[] = [];
    t.mock.method(fs, "unlink", async (...args: Parameters<typeof fs.unlink>) => {
      unlinks.push(String(args[0]));
      if (String(args[0]) === stuckTemporary) throw cleanupFailure;
      return originalUnlink(...args);
    });
    syncFsMocks(t);
    await assert.rejects(store.createReport(input), (error) => {
      assert.ok(error instanceof AggregateError);
      assert.equal((error.cause as NodeJS.ErrnoException).code, "EEXIST");
      assert.equal(error.errors[0], error.cause);
      assert.equal(error.errors.length, 2);
      assert.equal(error.errors[1].cause, cleanupFailure);
      assert.ok(error.errors[1].message.includes(stuckTemporary));
      return true;
    });
    assert.equal(unlinks.includes(auditFile), false);
    assert.deepEqual(await readFile(auditFile), oldAudit);
    const filesAfterFailure = (await readdir(store.paths.reports)).sort();
    assert.deepEqual(filesAfterFailure, [`${id}.audit.json`, path.basename(stuckTemporary)].sort());
    t.diagnostic(JSON.stringify({ stage: "collision-with-cleanup-failure", primaryCode: "EEXIST", cleanupCode: cleanupFailure.code, filesAfterFailure, existingAuditUnchanged: true }));
  });

  it("exposes audit rollback unlink failure, cleans the temporaries and never overwrites the remaining audit on retry", async (t) => {
    const old = await store.createReport(input);
    const oldBody = await readFile(path.join(store.paths.reports, `${old.id}.md`));
    const oldAudit = await readFile(path.join(store.paths.reports, `${old.id}.audit.json`));
    const id = reportId("002");
    const auditFile = path.join(store.paths.reports, `${id}.audit.json`);
    const failure = Object.assign(new Error("injected body link failure"), { code: "EIO" });
    const cleanupFailure = Object.assign(new Error("injected audit rollback failure"), { code: "EACCES" });
    const originalLink = fs.link;
    t.mock.method(fs, "link", async (...args: Parameters<typeof fs.link>) => {
      if (String(args[1]).endsWith(".md")) throw failure;
      return originalLink(...args);
    });
    const originalUnlink = fs.unlink;
    t.mock.method(fs, "unlink", async (...args: Parameters<typeof fs.unlink>) => {
      if (args[0] === auditFile) throw cleanupFailure;
      return originalUnlink(...args);
    });
    syncFsMocks(t);
    await assert.rejects(store.createReport(input), (error) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.cause, failure);
      assert.equal(error.errors[0], failure);
      assert.equal(error.errors.length, 2);
      assert.equal(error.errors[1].cause, cleanupFailure);
      assert.ok(error.errors[1].message.includes(auditFile));
      return true;
    });
    const filesAfterFailure = (await readdir(store.paths.reports)).sort();
    assert.deepEqual(filesAfterFailure, [`${old.id}.audit.json`, `${old.id}.md`, `${id}.audit.json`]);
    const remainingAudit = await readFile(auditFile);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await assert.rejects(store.createReport(input), { code: "EEXIST" });
    assert.deepEqual(await readFile(auditFile), remainingAudit);
    assert.deepEqual((await readdir(store.paths.reports)).sort(), filesAfterFailure);
    await store.createReport({ ...input, now: new Date("2030-01-09T00:00:00.000Z") });
    assert.deepEqual(await readFile(path.join(store.paths.reports, `${old.id}.md`)), oldBody);
    assert.deepEqual(await readFile(path.join(store.paths.reports, `${old.id}.audit.json`)), oldAudit);
    t.diagnostic(JSON.stringify({ stage: "audit-rollback", primaryCode: failure.code, cleanupCode: cleanupFailure.code, filesAfterFailure, retryCode: "EEXIST", remainingAuditUnchanged: true, existingPairUnchanged: true, nextDayCreateComplete: true }));
  });

  for (const code of ["EIO", "EACCES", "ENOENT"]) {
    it(`does not start report writes when readdir fails with ${code}`, async (t) => {
      const failure = Object.assign(new Error("injected readdir failure"), { code });
      const originalReaddir = fs.readdir;
      t.mock.method(fs, "readdir", async (...args: Parameters<typeof fs.readdir>) => {
        if (args[0] === store.paths.reports) throw failure;
        return originalReaddir(...args);
      });
      let temporaryOpens = 0;
      const originalOpen = fs.open;
      t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
        if (String(args[0]).endsWith(".tmp")) temporaryOpens += 1;
        return originalOpen(...args);
      });
      syncFsMocks(t);
      await assert.rejects(store.createReport(input), (error) => error === failure);
      assert.equal(temporaryOpens, 0);
      assert.deepEqual(await originalReaddir(store.paths.reports), []);
      if (code === "ENOENT") assert.deepEqual(await store.listReports(), { reports: [], errors: [] });
      else await assert.rejects(store.listReports(), (error) => error === failure);
      t.mock.restoreAll();
      syncBuiltinESMExports();
      assert.equal((await store.createReport(input)).id, reportId("001"));
    });
  }

  it("keeps empty listing before initialization but requires initialization for creation", async () => {
    const uninitialized = new ManagerStore(path.join(root, "uninitialized"));
    assert.deepEqual(await uninitialized.listReports(), { reports: [], errors: [] });
    await assert.rejects(uninitialized.createReport(input), { code: "ENOENT" });
    await assert.rejects(access(uninitialized.root), { code: "ENOENT" });
    await uninitialized.init();
    await uninitialized.init();
    assert.equal((await uninitialized.createReport(input)).id, reportId("001"));
  });

  it("allocates and lists only bodies in mixed existing files and preserves both parts of a complete report", async () => {
    await seedReport(store, reportId("003"), ["md", "audit.json"]);
    await seedReport(store, reportId("004"), ["audit.json"]);
    await seedReport(store, reportId("007"), ["md"]);
    await seedReport(store, reportId("009"), ["audit.json"]);
    const before = await Promise.all((await readdir(store.paths.reports)).sort().map((name) => readFile(path.join(store.paths.reports, name))));
    const meta = await store.createReport(input);
    assert.equal(meta.id, reportId("008"));
    const { reports, errors } = await store.listReports();
    assert.deepEqual(reports.map((report) => report.id), [meta.id, reportId("007"), reportId("003")]);
    assert.deepEqual(errors, []);
    const existingNames = [`${reportId("003")}.audit.json`, `${reportId("003")}.md`, `${reportId("004")}.audit.json`, `${reportId("007")}.md`, `${reportId("009")}.audit.json`];
    assert.deepEqual(await Promise.all(existingNames.map((name) => readFile(path.join(store.paths.reports, name)))), before);
  });

  it("ignores unrelated filenames and reports from another day", async () => {
    await seedReport(store, "R-20300107-999", ["md", "audit.json"]);
    const unrelated = [
      "notes.md", "notes.audit.json", "R-20300108-999.md.bak", "R-20300108-998.audit.json.tmp",
      "R-20300108-997.audit.json.bak", "R-20300108-996.json", "R-20300108-995.txt",
      "X-20300108-994.md", "r-20300108-993.audit.json", "R-20300108-1000.md",
      "R-20300108-1000.audit.json", "R-20300108-99.md", "R-20300108-99.audit.json",
    ];
    for (const name of unrelated) await writeFile(path.join(store.paths.reports, name), "not a report\n");
    const meta = await store.createReport(input);
    assert.equal(meta.id, reportId("001"));
    const { reports, errors } = await store.listReports();
    assert.deepEqual(reports.map((report) => report.id), [meta.id, "R-20300107-999"]);
    assert.deepEqual(errors, []);
    for (const name of unrelated) assert.equal(await readFile(path.join(store.paths.reports, name), "utf8"), "not a report\n");
  });

  it("keeps the original malformed-body listing error without an orphan-audit notice", async () => {
    const id = reportId("001");
    await seedReport(store, id, ["md", "audit.json"]);
    await writeFile(path.join(store.paths.reports, `${id}.md`), "broken report\n");
    await seedReport(store, reportId("004"), ["audit.json"]);
    const meta = await store.createReport(input);
    assert.equal(meta.id, reportId("002"));
    const { reports, errors } = await store.listReports();
    assert.deepEqual(reports.map((report) => report.id), [meta.id]);
    const error = { file: `${id}.md`, error: "report must start with a --- front matter block" };
    assert.deepEqual(errors, [error]);
    await assert.rejects(store.readReport(id), { name: "ReportFormatError", message: error.error });
    assert.equal(await readFile(path.join(store.paths.reports, `${id}.md`), "utf8"), "broken report\n");
  });

  it("ignores an audit-only 999 for allocation but rejects exhaustion after a body numbered 999", async () => {
    const id = reportId("999");
    await seedReport(store, id, ["audit.json"]);
    const auditFile = path.join(store.paths.reports, `${id}.audit.json`);
    const before = await readFile(auditFile);
    assert.equal((await store.createReport(input)).id, reportId("001"));
    await seedReport(store, id, ["md"]);
    const filesBefore = (await readdir(store.paths.reports)).sort();
    await assert.rejects(store.createReport(input), /too many reports today/);
    assert.deepEqual((await readdir(store.paths.reports)).sort(), filesBefore);
    assert.deepEqual(await readFile(auditFile), before);
  });

  it("serializes concurrent creates from separate Store instances without overwriting existing files", async () => {
    const old = await store.createReport(input);
    await seedReport(store, reportId("009"), ["audit.json"]);
    const oldBody = await readFile(path.join(store.paths.reports, `${old.id}.md`));
    const oldAudit = await readFile(path.join(store.paths.reports, `${old.id}.audit.json`));
    const orphan = await readFile(path.join(store.paths.reports, `${reportId("009")}.audit.json`));
    const created = await Promise.all(Array.from({ length: 4 }, (_, index) => new ManagerStore(root).createReport({ ...input, title: `concurrent ${index}` })));
    assert.deepEqual(created.map((meta) => meta.id).sort(), ["002", "003", "004", "005"].map(reportId));
    for (const meta of created) {
      assert.equal((await store.readReport(meta.id))!.text, renderReport(meta, composeReportBody(input.draft)));
      assert.deepEqual(await store.readAudit(meta.id), composeReportAudit(meta, input.draft, input.replaces));
    }
    assert.deepEqual(await readFile(path.join(store.paths.reports, `${old.id}.md`)), oldBody);
    assert.deepEqual(await readFile(path.join(store.paths.reports, `${old.id}.audit.json`)), oldAudit);
    assert.deepEqual(await readFile(path.join(store.paths.reports, `${reportId("009")}.audit.json`)), orphan);
    const { reports, errors } = await store.listReports();
    assert.deepEqual(reports.map((report) => report.id), ["005", "004", "003", "002", "001"].map(reportId));
    assert.deepEqual(errors, []);
    assert.equal((await readdir(store.paths.reports)).length, 11, "only the existing orphan and five complete pairs remain");
  });
});
