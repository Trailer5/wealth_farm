import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createCommandTool } from "../src/builtin-tools/command.ts";
import { createFileTools } from "../src/builtin-tools/files.ts";
import type { CommandExecutor, CommandRequest } from "../src/executors/executor.ts";
import type { ToolDefinition, ToolExecution } from "../src/tools/tool.ts";
import { Workspace, WorkspaceManager, WorkspacePathError } from "../src/workspace/workspace.ts";

let base: string;
let workspace: Workspace;
let outside: string;

before(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), "agent-loop-ws-test-"));
  await mkdir(path.join(base, "ws"));
  outside = path.join(base, "outside");
  await mkdir(outside);
  await writeFile(path.join(outside, "secret.txt"), "top secret");
  workspace = await Workspace.open(path.join(base, "ws"));
  await symlink(outside, path.join(workspace.root, "escape-dir"));
  await symlink(path.join(outside, "secret.txt"), path.join(workspace.root, "escape-file"));
});

after(async () => {
  await rm(base, { recursive: true, force: true });
});

function execution(): ToolExecution<undefined> {
  return { runId: "r", toolCallId: "c", signal: new AbortController().signal, context: undefined };
}

function tool(name: string): ToolDefinition<undefined> {
  const found = createFileTools<undefined>({ workspaceOf: () => workspace }).find((candidate) => candidate.name === name);
  assert.ok(found, name);
  return found;
}

async function exec(name: string, input: Record<string, unknown>) {
  return tool(name).execute(input as never, execution());
}

describe("Workspace", () => {
  it("confines paths lexically and through symbolic links", async () => {
    assert.equal(await workspace.resolve("a/b.txt"), path.join(workspace.root, "a/b.txt"));
    assert.equal(await workspace.resolve("/workspace/a.txt"), path.join(workspace.root, "a.txt"));
    assert.equal(await workspace.resolve(""), workspace.root);
    for (const bad of ["../x", "a/../../x", "/etc/passwd", "/workspace/../etc", "escape-dir/secret.txt", "escape-dir/new.txt", "escape-file", "nul\0byte"]) {
      await assert.rejects(workspace.resolve(bad), WorkspacePathError, bad);
    }
  });

  it("refuses to read or write through a symbolic link at the final component", async () => {
    await symlink(path.join(outside, "secret.txt"), path.join(workspace.root, "inner-link"));
    await rm(path.join(outside, "secret-copy.txt"), { force: true });
    await assert.rejects(workspace.readText(path.join(workspace.root, "inner-link"), 1000), /symbolic link/);
    await assert.rejects(workspace.writeText(path.join(workspace.root, "inner-link"), "x"), /symbolic link/);
    assert.equal(await readFile(path.join(outside, "secret.txt"), "utf8"), "top secret");
    await rm(path.join(workspace.root, "inner-link"));
  });

  it("manages per-session directories with ownership and removes them on dispose", async () => {
    const manager = new WorkspaceManager({ root: path.join(base, "managed"), owner: { uid: 65534, gid: 65534 } });
    const managed = await manager.create("Session 1!");
    assert.match(path.basename(managed.workspace.root), new RegExp(`^session-1--p${process.pid}-[A-Za-z0-9]{6}$`));
    assert.equal((await stat(managed.workspace.root)).uid, 65534);
    const nested = await managed.workspace.resolve("deep/dir/file.txt");
    await managed.workspace.writeText(nested, "hello");
    assert.equal((await stat(nested)).uid, 65534);
    assert.equal((await stat(path.dirname(nested))).uid, 65534);
    await managed.dispose();
    await assert.rejects(lstat(managed.workspace.root), { code: "ENOENT" });
  });

  it("removes only workspaces whose creating process is gone", async () => {
    const root = path.join(base, "orphans");
    const manager = new WorkspaceManager({ root });
    const live = await manager.create("live");
    await mkdir(path.join(root, "old-p999999-abc123"));
    await mkdir(path.join(root, "unrelated-dir"));
    assert.deepEqual(await manager.cleanupOrphans(), ["old-p999999-abc123"]);
    assert.ok((await stat(live.workspace.root)).isDirectory());
    assert.ok((await stat(path.join(root, "unrelated-dir"))).isDirectory());
    await live.dispose();
    assert.deepEqual(await new WorkspaceManager({ root: path.join(base, "missing") }).cleanupOrphans(), []);
  });
});

describe("file tools", () => {
  it("writes, reads with line numbers, edits, lists, and searches", async () => {
    assert.match((await exec("write_file", { path: "src/app.py", content: "x = 1\nprint('hello')\nx = 1\n" })).content, /Wrote 27 characters/);
    const read = await exec("read_file", { path: "src/app.py", startLine: 2, maxLines: 1 });
    assert.equal(read.content, "src/app.py (lines 2-2 of 4)\n2| print('hello')");

    const ambiguous = await exec("edit_file", { path: "src/app.py", oldText: "x = 1", newText: "x = 2" });
    assert.equal(ambiguous.isError, true);
    assert.match(ambiguous.content, /occurs 2 times/);
    assert.match((await exec("edit_file", { path: "src/app.py", oldText: "x = 1", newText: "x = 2", replaceAll: true })).content, /Replaced 2/);
    assert.equal((await exec("edit_file", { path: "src/app.py", oldText: "missing", newText: "" })).isError, true);
    assert.equal(await readFile(path.join(workspace.root, "src/app.py"), "utf8"), "x = 2\nprint('hello')\nx = 2\n");

    const listing = (await exec("list_files", { recursive: true })).content;
    assert.match(listing, /^dir src$/m);
    assert.match(listing, /^file src\/app\.py \(27 bytes\)$/m);
    assert.match(listing, /^link escape-dir$/m);
    assert.ok(!listing.includes("secret.txt"), "symbolic links are not followed");

    assert.equal((await exec("search_files", { query: "HELLO" })).content, "src/app.py:2: print('hello')");
    assert.equal((await exec("search_files", { query: "HELLO", caseSensitive: true })).content, "No matches.");
    assert.equal((await exec("search_files", { query: "top secret" })).content, "No matches.");
  });

  it("rejects escapes and binary files", async () => {
    await assert.rejects(exec("read_file", { path: "../outside/secret.txt" }), WorkspacePathError);
    await assert.rejects(exec("write_file", { path: "escape-dir/x.txt", content: "x" }), WorkspacePathError);
    await writeFile(path.join(workspace.root, "blob.bin"), Buffer.from([1, 0, 2]));
    await assert.rejects(exec("read_file", { path: "blob.bin" }), /binary/);
  });
});

describe("run_command tool", () => {
  it("passes a sandbox request and formats results", async () => {
    const requests: CommandRequest[] = [];
    const executor: CommandExecutor = {
      name: "fake",
      async run(_workspace, request) {
        requests.push(request);
        return { exitCode: 3, stdout: "out\n", stderr: "err\n", timedOut: false, outputTruncated: true, durationMs: 5 };
      },
    };
    const command = createCommandTool<undefined>({ workspaceOf: () => workspace, executor, maxOutputBytes: 100 });
    const result = await command.execute({ command: "make test", cwd: "src", timeoutSeconds: 7 }, execution());

    assert.deepEqual(requests[0], { argv: ["sh", "-c", "make test"], cwd: path.join(workspace.root, "src"), timeoutMs: 7000, maxOutputBytes: 100 });
    assert.equal(result.isError, true);
    assert.equal(result.content, "exit code 3 (5ms)\n--- stdout ---\nout\n--- stderr ---\nerr\n[output truncated at 100 bytes per stream]");
    await assert.rejects(async () => command.execute({ command: "ls", cwd: "escape-dir" }, execution()), WorkspacePathError);
  });
});
