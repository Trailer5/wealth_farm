import assert from "node:assert/strict";
import { randomUUID as realRandomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { before, describe, it } from "node:test";
import { createContext, runInContext } from "node:vm";
import ts from "typescript";
import type { Task } from "../src/manager/types.ts";
import type { WorkerArtifact, WorkerOutcome } from "../src/manager/worker.ts";

let isolated: string;
let tempRoot: string;

// The test runner awaits initialization and fails the suite if it rejects.
before(async () => {
  // Do not import or construct the manager: that would expose scheduling, workers and services.
  // Extract only the real private method with the existing TypeScript parser; no copied algorithm.
  const source = ts.createSourceFile(
    "host.ts",
    await readFile(new URL("../src/manager/host.ts", import.meta.url), "utf8"),
    ts.ScriptTarget.ES2022,
    true,
    ts.ScriptKind.TS,
  );
  const hostClass = source.statements.find((node): node is ts.ClassDeclaration =>
    ts.isClassDeclaration(node) && node.name?.text === "ManagerHost");
  assert.ok(hostClass);
  const methods = hostClass.members.filter((node): node is ts.MethodDeclaration =>
    ts.isMethodDeclaration(node) && ts.isPrivateIdentifier(node.name) && node.name.getText(source) === "#saveArtifacts");
  assert.equal(methods.length, 1);
  isolated = ts.transpileModule(`
    const storage = new (class {
      #store = store;
      ${methods[0]!.getText(source)}
      saveArtifacts(task, runId, outcome) { return this.#saveArtifacts(task, runId, outcome); }
    })();
    storage;
  `, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;

  // An optional precreated directory lets the runner grant filesystem permission to this root only.
  // Otherwise use a fresh OS temp directory. Retain fixtures, rather than deleting any files.
  tempRoot = process.env.MANAGER_ARTIFACT_TEST_ROOT ?? await mkdtemp(path.join(tmpdir(), "manager-artifact-storage-T0157-"));
  assert.equal(path.dirname(tempRoot), path.resolve(tmpdir()));
  assert.match(path.basename(tempRoot), /^manager-artifact-storage-T0157-[A-Za-z0-9]+$/);
  assert.ok((await lstat(tempRoot)).isDirectory());
});

function guard(file: string): string {
  const resolved = path.resolve(file);
  assert.ok(resolved.startsWith(`${tempRoot}${path.sep}`), `outside test root: ${file}`);
  return resolved;
}

type SavedArtifacts = NonNullable<Task["runs"][number]["artifacts"]>;
type WriteOptions = { flag?: string; mode: number };

function fixture(label: string, uuid: () => string = realRandomUUID) {
  const root = guard(path.join(tempRoot, label));
  const writes: { file: string; content: string; options: WriteOptions }[] = [];
  const directories: { file: string; options: { recursive: true; mode: number } }[] = [];
  let uuidCalls = 0;
  // Only guarded file operations and UUID generation are injected. There is no database,
  // network, subprocess, signal, timer or service capability, and dynamic imports are denied.
  const context = createContext({
    store: { root, paths: { tasks: path.join(root, "tasks") } },
    path: Object.freeze({ join: path.join, relative: path.relative }),
    randomUUID: () => { uuidCalls += 1; return uuid(); },
    lstat: (file: string) => lstat(guard(file)),
    mkdir: (file: string, options: { recursive: true; mode: number }) => {
      const checked = guard(file);
      directories.push({ file: checked, options: { ...options } });
      return mkdir(checked, options);
    },
    writeFile: (file: string, content: string, options: WriteOptions) => {
      const checked = guard(file);
      writes.push({ file: checked, content, options: { ...options } });
      return writeFile(checked, content, options);
    },
  }, { codeGeneration: { strings: false, wasm: false } });
  assert.equal(runInContext(
    "[typeof process, typeof require, typeof fetch, typeof WebSocket, typeof setTimeout, typeof setInterval].join(',')",
    context,
  ), "undefined,undefined,undefined,undefined,undefined,undefined");
  const storage = runInContext(isolated, context, {
    timeout: 1_000,
    importModuleDynamically: () => { throw new Error("imports forbidden in artifact storage test"); },
  }) as {
    saveArtifacts(task: Pick<Task, "id">, runId: string, outcome: Pick<WorkerOutcome, "artifacts">): Promise<SavedArtifacts | undefined>;
  };
  return {
    root, writes, directories,
    uuidCalls: () => uuidCalls,
    save: (artifacts: readonly WorkerArtifact[], taskId = "T-0157", runId = "run-a") =>
      storage.saveArtifacts({ id: taskId }, runId, { artifacts }),
  };
}

function artifact(name: string, content: string): WorkerArtifact {
  return { name, content, mediaType: "text/plain", summary: `summary: ${content}`, truncated: false };
}

async function verifySaved(storage: ReturnType<typeof fixture>, artifacts: readonly WorkerArtifact[], taskId = "T-0157", runId = "run-a"): Promise<SavedArtifacts> {
  const original = artifacts.map((item) => ({ ...item }));
  const callsBefore = storage.uuidCalls();
  const writesBefore = storage.writes.length;
  const saved = await storage.save(artifacts, taskId, runId);
  assert.ok(saved);
  assert.equal(saved.length, artifacts.length);
  assert.equal(storage.uuidCalls() - callsBefore, artifacts.length, "one full UUID generated per artifact");
  for (const write of storage.writes.slice(writesBefore)) assert.deepEqual(write.options, { flag: "wx", mode: 0o600 });
  assert.deepEqual(storage.directories.at(-1)!.options, { recursive: true, mode: 0o700 });
  assert.equal(new Set(Array.from(saved, (item) => item.file)).size, artifacts.length);
  assert.deepEqual(artifacts, original, "worker fields, including mediaType and content, are untouched");
  for (const [index, item] of saved.entries()) {
    const expected: WorkerArtifact = artifacts[index]!;
    assert.deepEqual(Object.keys(item).sort(), ["file", "name", "summary", "truncated"]);
    assert.equal(item.name, expected.name);
    assert.equal(item.summary, expected.summary);
    assert.equal(item.truncated, expected.truncated);
    assert.ok(item.file);
    assert.equal(path.isAbsolute(item.file), false);
    const file = guard(path.join(storage.root, item.file));
    assert.equal(path.dirname(file), path.join(storage.root, "tasks", taskId, runId));
    assert.equal(await readFile(file, "utf8"), expected.content);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.match(path.basename(file), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-[A-Za-z0-9._-]{1,100}$/);
    assert.ok(path.basename(file).length >= 38 && path.basename(file).length <= 137);
  }
  return saved;
}

const fixedUuid = "11111111-2222-4333-8444-555555555555";

describe("manager artifact storage", () => {
  it("keeps same-name artifacts in distinct files with their own bodies", async (t) => {
    t.diagnostic(`retained fixture root: ${tempRoot}`);
    await verifySaved(fixture("same-name"), [artifact("same.txt", "first\n正文"), artifact("same.txt", "second\n正文")]);
  });

  it("keeps names that collide after sanitization, without changing display names", async () => {
    const saved = await verifySaved(fixture("sanitization"), [artifact("../x.txt", "path-like name"), artifact("__x.txt", "literal name")]);
    for (const item of saved) assert.ok(item.file!.endsWith("-__x.txt"));
  });

  it("keeps truncation collisions and preserves the complete display names", async () => {
    const prefix = "a".repeat(100);
    const inputs = [artifact(`${prefix}-first.txt`, "first long name"), { ...artifact(`${prefix}-second.txt`, "second long name"), truncated: true }];
    const saved = await verifySaved(fixture("truncation"), inputs);
    for (const item of saved) {
      assert.ok(item.file!.endsWith(`-${prefix}`));
      assert.equal(path.basename(item.file!).length, 137);
    }
  });

  it("keeps empty names and leading-dot collisions using the existing readable fallback", async () => {
    const saved = await verifySaved(fixture("empty-names"), [
      artifact("", "first empty name"), artifact("", "second empty name"), artifact(".", "one dot"), artifact("..", "two dots"),
    ]);
    for (const item of saved.slice(0, 2)) assert.ok(item.file!.endsWith("-artifact"));
    for (const item of saved.slice(2)) {
      assert.ok(item.file!.endsWith("-_"));
      assert.equal(path.basename(item.file!).length, 38);
    }
  });

  it("keeps task and run directories isolated even with the same UUID and name", async () => {
    const storage = fixture("isolation", () => fixedUuid);
    const bodies = new Map<string, string>();
    for (const taskId of ["T-0157", "T-0158"]) {
      for (const runId of ["run-a", "run-b"]) {
        const content = `${taskId}/${runId}`;
        const saved = await verifySaved(storage, [artifact("same.txt", content)], taskId, runId);
        bodies.set(saved[0]!.file!, content);
      }
    }
    assert.equal(bodies.size, 4);
    for (const [file, content] of bodies) assert.equal(await readFile(guard(path.join(storage.root, file)), "utf8"), content);
  });

  it("rejects a repeated UUID target without overwriting the first body or returning success", async () => {
    const storage = fixture("uuid-collision", () => fixedUuid);
    await assert.rejects(storage.save([artifact("same.txt", "first body"), artifact("same.txt", "second body")]), { code: "EEXIST" });
    assert.equal(storage.uuidCalls(), 2, "no collision retry");
    assert.equal(storage.writes.length, 2);
    assert.equal(storage.writes[0]!.file, storage.writes[1]!.file);
    for (const write of storage.writes) assert.deepEqual(write.options, { flag: "wx", mode: 0o600 });
    assert.equal(await readFile(guard(storage.writes[0]!.file), "utf8"), "first body");
  });

  it("rejects an already existing target and leaves its bytes intact", async () => {
    const storage = fixture("preexisting", () => fixedUuid);
    const directory = guard(path.join(storage.root, "tasks", "T-0157", "run-a"));
    const target = guard(path.join(directory, `${fixedUuid}-same.txt`));
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(target, "preexisting bytes", { flag: "wx", mode: 0o600 });
    await assert.rejects(storage.save([artifact("same.txt", "replacement bytes")]), { code: "EEXIST" });
    assert.equal(storage.uuidCalls(), 1);
    assert.equal(storage.writes.length, 1);
    assert.equal(storage.writes[0]!.file, target);
    assert.deepEqual(storage.writes[0]!.options, { flag: "wx", mode: 0o600 });
    assert.equal(await readFile(target, "utf8"), "preexisting bytes");
  });

  it("does nothing when the worker has no artifacts", async () => {
    const storage = fixture("no-artifacts");
    assert.equal(await storage.save([]), undefined);
    assert.equal(storage.uuidCalls(), 0);
    assert.equal(storage.writes.length, 0);
    assert.equal(storage.directories.length, 0);
  });

  it("blocks paths outside the dedicated temporary root before filesystem access", async () => {
    const storage = fixture("path-guard");
    await assert.rejects(storage.save([artifact("x", "body")], "../../../../outside"), /outside test root/);
    assert.equal(storage.directories.length, 0);
    assert.equal(storage.writes.length, 0);
    assert.equal(storage.uuidCalls(), 0);
  });
});
