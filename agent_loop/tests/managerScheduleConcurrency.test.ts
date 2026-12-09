import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import module, { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { ManagerSettings, Task, TaskOrigin, TunableSettings } from "../src/manager/types.ts";
import type { WorkerHandle, WorkerLauncher, WorkerOutcome, WorkerRequest } from "../src/manager/worker.ts";

let fixtureRoot: string;
let ManagerHost: typeof import("../src/manager/host.ts").ManagerHost;
let ManagerStore: typeof import("../src/manager/store.ts").ManagerStore;
let hooks: { deregister(): void } | undefined;
const restores: (() => void)[] = [];
let readGate: { file: string; remaining: number; entered: () => void; release: Promise<void> } | undefined;
let startEventGate: { task: string; wait: Promise<void> } | undefined;

// The test runner awaits guarded imports before running any fixture.
before(async () => {
  // Install all isolation guards before importing production. Only the fixture tree
  // is accessible through fs; source loading is separately restricted below.
  fixtureRoot = await fsPromises.mkdtemp(path.join(tmpdir(), "manager-schedule-"));
  const deny = (): never => { throw new Error("schedule fixture forbids process/network/service access"); };
  function replace(object: object, key: string, value: unknown): void {
    const target = object as Record<string, unknown>;
    const before = target[key];
    target[key] = value;
    restores.push(() => { target[key] = before; });
  }
  for (const key of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) replace(childProcess, key, deny);
  replace(process, "kill", deny);
  replace(process, "getBuiltinModule", deny);
  for (const key of ["on", "once", "addListener", "prependListener", "prependOnceListener"]) {
    const original = (process as unknown as Record<string, (...args: unknown[]) => unknown>)[key]!;
    replace(process, key, function (...args: unknown[]) {
      if (String(args[0]).startsWith("SIG")) deny();
      return Reflect.apply(original, process, args);
    });
  }
  for (const key of ["fetch", "WebSocket", "EventSource"]) replace(globalThis, key, deny);
  let loadingSource: string | undefined;
  let resolvingSource: string | undefined;
  function fixturePath(value: unknown, operation?: string): string {
    const file = path.resolve(value instanceof URL ? fileURLToPath(value) : String(value));
    if (file === loadingSource) return file; // Exact source file, only while the module loader reads it.
    if (operation === "realpathSync" && file === resolvingSource) return file;
    if (file !== fixtureRoot && !file.startsWith(`${fixtureRoot}${path.sep}`)) {
      throw new Error(`schedule fixture forbids fs access outside its tree: ${file}`);
    }
    return file;
  }
  const pathOperations = ["access", "appendFile", "chmod", "chown", "copyFile", "cp", "lstat", "mkdir", "mkdtemp", "open", "opendir", "readFile", "readdir", "readlink", "realpath", "rename", "rm", "rmdir", "stat", "truncate", "unlink", "utimes", "writeFile"];
  for (const object of [fs, fsPromises]) {
    for (const key of pathOperations.flatMap((name) => object === fs ? [name, `${name}Sync`] : [name])) {
      const original = (object as unknown as Record<string, (...args: unknown[]) => unknown>)[key];
      if (!original) continue;
      replace(object, key, function (...args: unknown[]) {
        const file = fixturePath(args[0], key);
        if (["rename", "renameSync", "copyFile", "copyFileSync", "cp", "cpSync"].includes(key)) fixturePath(args[1]);
        const result = Reflect.apply(original, object, args);
        if (object === fsPromises && key === "readFile" && readGate?.file === file && --readGate.remaining === 0) {
          const gate = readGate;
          readGate = undefined;
          return (async () => {
            const data = await result;
            gate.entered();
            await gate.release;
            return data;
          })();
        }
        if (object === fsPromises && key === "appendFile" && startEventGate) {
          const event = JSON.parse(String(args[1])) as { type: string; task?: string };
          if (event.type === "task_started" && event.task === startEventGate.task) {
            const gate = startEventGate;
            startEventGate = undefined;
            return (async () => { await result; await gate.wait; })();
          }
        }
        return result;
      });
    }
  }
  for (const key of ["link", "linkSync", "symlink", "symlinkSync", "watch", "watchFile", "createReadStream", "createWriteStream"]) replace(fs, key, deny);
  for (const key of ["link", "symlink", "watch"]) replace(fsPromises, key, deny);
  const existsSync = fs.existsSync;
  replace(fs, "existsSync", (file: unknown) => existsSync(fixturePath(file)));
  syncBuiltinESMExports();
  const allowedSources = new Set([
    "../src/manager/host.ts", "../src/manager/store.ts", "../src/manager/types.ts",
    "../src/manager/worker.ts", "../src/manager/reports.ts", "../src/manager/files.ts", "../src/manager/monitor.ts", "../src/core/ownership.ts",
    "../src/manager/database.ts", "../src/repo/git.ts",
    "../src/manager/trace-reader.ts", "../src/tools/evidence.ts",
  ].map((file) => new URL(file, import.meta.url).href));
  const allowedBuiltins = new Set(["node:crypto", "node:fs", "node:fs/promises", "node:path", "node:child_process", "node:readline", "node:os", "node:timers/promises", "node:util"]);
  // registerHooks is available on the test runtime (Node 24), but not in older @types/node.
  type ResolveContext = { parentURL?: string };
  hooks = (module as typeof module & {
    registerHooks(options: { resolve(specifier: string, context: ResolveContext, next: (specifier: string, context: ResolveContext) => { url: string }): { url: string }; load(url: string, context: unknown, next: (url: string, context: unknown) => { format?: string | null; source?: unknown }): { format?: string | null; source?: unknown } }): { deregister(): void };
  }).registerHooks({
    load(url, context, next) {
      if (!allowedSources.has(url) && !allowedBuiltins.has(url)) deny();
      loadingSource = allowedSources.has(url) ? fileURLToPath(url) : undefined;
      try { return next(url, context); } finally { loadingSource = undefined; }
    },
    resolve(specifier, context, next) {
      const url = new URL(specifier, context.parentURL).href;
      resolvingSource = allowedSources.has(url) ? fileURLToPath(url) : undefined;
      try {
        const result = next(specifier, context);
        if (!allowedBuiltins.has(result.url) && !allowedSources.has(result.url)) {
          throw new Error(`schedule fixture forbids import (including DB/vendor/socket/service modules): ${result.url}`);
        }
        return result;
      } finally {
        resolvingSource = undefined;
      }
    },
  });
  ({ ManagerHost } = await import("../src/manager/host.ts"));
  ({ ManagerStore } = await import("../src/manager/store.ts"));
});
after(async () => {
  if (fixtureRoot) await fsPromises.rm(fixtureRoot, { recursive: true, force: true });
  hooks?.deregister();
  for (const restore of restores.reverse()) restore();
  syncBuiltinESMExports();
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}
async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error("schedule fixture condition timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
const outcome: WorkerOutcome = { status: "completed", answer: "fake worker completed", artifacts: [], toolFailures: [], exitCode: 0, signal: null };
class MemorySettings {
  value: ManagerSettings = { run: true, wakeIntervalMin: 120, discovery: true, concurrency: 5, explorationShare: 0.2, pauseAbovePendingReports: 5, maxNotificationsPerDay: 3 };
  readonly trace: (event: string) => void;
  constructor(trace: (event: string) => void) { this.trace = trace; }
  async read() { return this.value; }
  async update(patch: Partial<TunableSettings>) {
    this.value = { ...this.value, ...patch };
    this.trace("settings updated");
    return this.value;
  }
}
class DelayedLauncher implements WorkerLauncher {
  readonly agents = [{ name: "fixture", description: "native delayed-Promise fake; never spawns" }];
  readonly runs: { request: WorkerRequest; complete: () => void }[] = [];
  readonly active = new Set<string>();
  stops = 0;
  onStart: ((request: WorkerRequest) => Promise<void>) | undefined;
  readonly trace: (event: string) => void;
  constructor(trace: (event: string) => void) { this.trace = trace; }
  start(request: WorkerRequest): WorkerHandle {
    const pending = deferred<WorkerOutcome>();
    this.active.add(request.task.title);
    this.runs.push({ request, complete: () => { this.active.delete(request.task.title); pending.resolve(outcome); } });
    this.trace(`launch ${request.task.title}`); // Actual launcher.start boundary, not persisted running status.
    const hook = this.onStart?.(request);
    const done = hook ? (async () => { await hook; return await pending.promise; })() : pending.promise;
    return { done, stop: () => { this.stops += 1; pending.resolve(outcome); } };
  }
  finish(...names: string[]): void {
    for (const name of names) {
      const run = this.runs.find((item) => item.request.task.title === name);
      if (!run || !this.active.has(name)) throw new Error(`no unfinished fake run ${name}`);
      run.complete();
    }
    this.trace(`complete ${names.join(",")}`);
  }
}
type Snapshot = { launches: string[]; active: string[]; concurrency: number; explorationSlots: number; states: Record<string, string> };
class Evidence {
  assertions = 0;
  readonly failures: string[] = [];
  readonly name: string;
  constructor(name: string) { this.name = name; }
  check(assertion: () => void): void {
    this.assertions += 1;
    try { assertion(); } catch (error) { this.failures.push(String(error)); }
  }
  finish(): void {
    console.log(`ASSERTIONS ${this.name}: ${this.assertions + 1}, failed checks: ${this.failures.length}`);
    assert.equal(this.failures.length, 0, this.failures.join("\n"));
  }
}
async function fixture(name: string, specs: [string, TaskOrigin["kind"]][], share = 0.2) {
  const root = await fsPromises.mkdtemp(path.join(fixtureRoot, `${name}-`));
  let launcher: DelayedLauncher;
  let settings: MemorySettings;
  const trace = (event: string) => console.log(JSON.stringify({ sequence: name, event, launches: launcher?.runs.map((run) => run.request.task.title) ?? [], settings: settings?.value ?? null, active: [...(launcher?.active ?? [])] }));
  launcher = new DelayedLauncher(trace);
  settings = new MemorySettings(trace);
  settings.value = { ...settings.value, explorationShare: share };
  const store = new ManagerStore(root);
  await store.init();
  const ids = new Map<string, string>();
  for (const [index, [title, kind]] of specs.entries()) {
    const id = `T-${String(index + 1).padStart(4, "0")}`;
    ids.set(title, id);
    const task: Task = { id, title, agent: "fixture", instructions: "fixture only", status: "queued", revision: 1, attempt: 1, origin: { kind }, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", sessionId: `fixture-${id}`, notes: [], runs: [] };
    await store.writeTask(task);
  }
  const errors: string[] = [];
  const host = new ManagerHost({ store, settings, launcher, cycle: async () => ({ status: "completed", summary: "fixture idle" }), tickMs: 3_600_000, eventDelayMs: 3_600_000, minCycleGapMs: 3_600_000, log: (level, message) => { if (level !== "info") errors.push(message); } });
  await host.start();
  await until(async () => (await store.readState()).lastCycle?.status === "completed");
  async function snapshot(event: string): Promise<Snapshot> {
    const tasks = await store.listTasks();
    const snap = { launches: launcher.runs.map((run) => run.request.task.title), active: [...launcher.active], concurrency: settings.value.concurrency, explorationSlots: settings.value.explorationShare > 0 ? Math.max(1, Math.floor(settings.value.concurrency * settings.value.explorationShare)) : 0, states: Object.fromEntries(tasks.map((task) => [task.title, task.status])) };
    console.log(JSON.stringify({ sequence: name, event, ...snap }));
    return snap;
  }
  async function settle(): Promise<void> {
    // Await persisted starts/ends, then drain any dispatch already in progress.
    await until(async () => {
      const tasks = await store.listTasks();
      return tasks.every((task) => launcher.active.has(task.title) ? task.status === "running" : !launcher.runs.some((run) => run.request.task.id === task.id) || task.status === "finished");
    });
    await host.tick();
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  async function cleanup(): Promise<void> {
    readGate = undefined;
    startEventGate = undefined;
    for (const task of await store.listTasks()) if (task.status === "queued") await host.cancelTask(task.id, "fixture cleanup");
    launcher.finish(...launcher.active);
    await until(async () => !(await store.listTasks()).some((task) => task.status === "running"));
    await host.stop();
    await fsPromises.rm(root, { recursive: true, force: true });
  }
  return { host, store, launcher, settings, trace, ids, errors, snapshot, settle, cleanup };
}
const ordinary = (...names: string[]): [string, TaskOrigin["kind"]][] => names.map((name) => [name, "discovery"]);

it("honors 5 -> 2 during the same scan and lets old workers finish naturally", async () => {
  const f = await fixture("lower-total", ordinary("R1", "R2", "R3", "R4", "R5", "Q1", "Q2", "Q3", "Q4"));
  const e = new Evidence("lower-total");
  try {
    const full = await f.snapshot("initial full");
    const changed = deferred<void>();
    f.launcher.onStart = async (request) => {
      if (request.task.title !== "Q1") return;
      startEventGate = { task: request.task.id, wait: changed.promise };
      await f.host.setSchedule({ concurrency: 2 }, "fixture: lower inside Q1 launcher");
      f.trace("setSchedule returned inside Q1 launcher");
      changed.resolve();
    };
    f.launcher.finish("R1", "R2", "R3");
    await changed.promise;
    await f.settle();
    const lowered = await f.snapshot("same scan after setSchedule returned");
    f.launcher.finish("R4");
    await f.settle();
    const atLimit = await f.snapshot("old workers at new limit");
    f.launcher.finish("R5");
    await f.settle();
    const below = await f.snapshot("old activity below two; one replacement");
    for (const task of await f.store.listTasks()) if (task.title === "Q1" || task.title === "Q2") f.launcher.finish(task.title);
    await f.settle();
    const next = await f.snapshot("next queued replacements");
    e.check(() => assert.equal(full.active.length, 5));
    e.check(() => assert.deepEqual(full.launches, ["R1", "R2", "R3", "R4", "R5"]));
    e.check(() => assert.equal(lowered.concurrency, 2));
    e.check(() => assert.deepEqual(lowered.active, ["R4", "R5", "Q1"]));
    e.check(() => assert.deepEqual(lowered.launches.slice(5), ["Q1"], "no Q2/Q3 in stale scan"));
    e.check(() => assert.equal(lowered.states.Q2, "queued"));
    e.check(() => assert.deepEqual(atLimit.active, ["R5", "Q1"]));
    e.check(() => assert.deepEqual(atLimit.launches, lowered.launches));
    e.check(() => assert.deepEqual(below.active, ["Q1", "Q2"]));
    e.check(() => assert.deepEqual(next.active, ["Q3", "Q4"]));
    e.check(() => assert.equal(f.launcher.stops, 0));
    e.check(() => assert.deepEqual(f.errors, []));
  } finally { await f.cleanup(); }
  e.finish();
});

it("replaces only one ordinary worker at a fixed quota of five", async () => {
  const f = await fixture("fixed-total", ordinary("R1", "R2", "R3", "R4", "R5", "Q1", "Q2"));
  const e = new Evidence("fixed-total");
  try {
    const full = await f.snapshot("full; queue waiting");
    f.launcher.finish("R1");
    await f.settle();
    const replaced = await f.snapshot("one completion; one replacement");
    e.check(() => assert.equal(full.active.length, 5));
    e.check(() => assert.equal(replaced.concurrency, 5));
    e.check(() => assert.equal(replaced.explorationSlots, 1));
    e.check(() => assert.deepEqual(replaced.launches.slice(5), ["Q1"]));
    e.check(() => assert.equal(replaced.active.length, 5));
    e.check(() => assert.equal(replaced.states.Q2, "queued"));
    e.check(() => assert.equal(f.launcher.stops, 0));
    e.check(() => assert.deepEqual(f.errors, []));
  } finally { await f.cleanup(); }
  e.finish();
});

it("skips a full exploration quota without blocking ordinary replacement", async () => {
  const f = await fixture("fixed-exploration", [...ordinary("R1", "R2", "R3", "R4"), ["E1", "exploration"], ["E2", "exploration"], ...ordinary("Q1")]);
  const e = new Evidence("fixed-exploration");
  try {
    await f.snapshot("full; E2 queued before ordinary Q1");
    f.launcher.finish("R1");
    await f.settle();
    const replaced = await f.snapshot("exploration full; ordinary replaced");
    e.check(() => assert.equal(replaced.concurrency, 5));
    e.check(() => assert.equal(replaced.explorationSlots, 1));
    e.check(() => assert.deepEqual(replaced.launches.slice(5), ["Q1"]));
    e.check(() => assert.equal(replaced.states.E2, "queued"));
    e.check(() => assert.deepEqual(replaced.active, ["R2", "R3", "R4", "E1", "Q1"]));
    e.check(() => assert.equal(f.launcher.stops, 0));
    e.check(() => assert.deepEqual(f.errors, []));
  } finally { await f.cleanup(); }
  e.finish();
});

it("rechecks total and derived exploration slots after the launch read await", async () => {
  const f = await fixture("await-admission", [...ordinary("R1", "R2", "R3", "R4"), ["E1", "exploration"], ["E2", "exploration"], ...ordinary("Q1")], 0.4);
  const e = new Evidence("await-admission");
  const entered = deferred<void>();
  const release = deferred<void>();
  try {
    await f.snapshot("full; old exploration slots two");
    // First read is listTasks' queue snapshot; second is #launch's readTask.
    // Hold the actual fs result, not a substituted ManagerStore/host function.
    readGate = { file: path.join(f.store.paths.tasks, `${f.ids.get("E2")!}.json`), remaining: 2, entered: () => { f.trace("E2 launch read reached; no start yet"); entered.resolve(); }, release: release.promise };
    f.launcher.finish("R1", "R2", "R3");
    await Promise.race([entered.promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("launch read gate timed out")), 5_000).unref())]);
    const before = await f.snapshot("launch read suspended");
    await f.host.setSchedule({ concurrency: 3 }, "fixture: lower while E2 read is suspended");
    f.trace("setSchedule returned before E2 launch read released");
    release.resolve();
    await f.settle();
    const afterRead = await f.snapshot("read released; total has a slot; only ordinary Q1 admitted");
    f.launcher.finish("R4");
    await f.settle();
    const ordinaryReplaced = await f.snapshot("below total limit; E1 still fills lowered exploration quota");
    f.launcher.finish("E1");
    await f.settle();
    const exploreReplaced = await f.snapshot("E1 ended naturally; E2 may now replace");
    e.check(() => assert.deepEqual(before.active, ["R4", "E1"]));
    e.check(() => assert.equal(before.explorationSlots, 2));
    e.check(() => assert.equal(afterRead.concurrency, 3));
    e.check(() => assert.equal(afterRead.explorationSlots, 1));
    e.check(() => assert.deepEqual(afterRead.launches, [...before.launches, "Q1"], "after read await, admit ordinary Q1 but not stale exploration E2"));
    e.check(() => assert.deepEqual(afterRead.active, ["R4", "E1", "Q1"]));
    e.check(() => assert.equal(afterRead.states.E2, "queued", "a free total slot does not grant a stale exploration slot"));
    e.check(() => assert.deepEqual(ordinaryReplaced.active, ["E1", "Q1"]));
    e.check(() => assert.equal(ordinaryReplaced.states.E2, "queued", "lowered exploration quota honored even with a free total slot"));
    e.check(() => assert.deepEqual(exploreReplaced.active, ["Q1", "E2"]));
    e.check(() => assert.deepEqual(exploreReplaced.launches.slice(5), ["Q1", "E2"], "actual launch order follows latest quotas"));
    e.check(() => assert.equal(f.launcher.stops, 0));
    e.check(() => assert.deepEqual(f.errors, []));
  } finally { release.resolve(); await f.cleanup(); }
  e.finish();
});
