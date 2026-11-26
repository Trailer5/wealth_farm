import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { InputLimitError, materializeInputs } from "../src/workspace/inputs.ts";
import { collectOutputArtifacts } from "../src/workspace/outputs.ts";
import { WorkspaceBusyError, WorkspaceManager, WorkspaceQuotaError } from "../src/workspace/workspace.ts";

let base = "";
before(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), "agent-loop-persist-"));
});
after(() => rm(base, { recursive: true, force: true }));

describe("persistent workspaces", () => {
  it("keeps files and host notes across runs, allows one run at a time, and enforces the size quota", async () => {
    const manager = new WorkspaceManager({ root: path.join(base, "a"), maxPersistentBytes: 1000 });
    const first = await manager.openPersistent("user-1:conversation-1");
    assert.equal(first.created, true);
    await writeFile(path.join(first.workspace.root, "notes.txt"), "kept");
    await first.setData({ baseCommit: "abc" });
    await assert.rejects(manager.openPersistent("user-1:conversation-1"), WorkspaceBusyError);
    await first.dispose();

    const second = await manager.openPersistent("user-1:conversation-1");
    assert.equal(second.created, false);
    assert.equal(second.id, first.id);
    assert.equal(await readFile(path.join(second.workspace.root, "notes.txt"), "utf8"), "kept");
    assert.deepEqual(second.data, { baseCommit: "abc" });
    await writeFile(path.join(second.workspace.root, "big.bin"), Buffer.alloc(2000));
    await second.dispose();
    await assert.rejects(manager.openPersistent("user-1:conversation-1"), WorkspaceQuotaError);

    assert.equal(await manager.removePersistent("user-1:conversation-1"), true);
    assert.equal((await manager.openPersistent("user-1:conversation-1")).created, true);
  });

  it("takes over a lock left by a dead process and cleans up idle and excess workspaces", async () => {
    const root = path.join(base, "b");
    const manager = new WorkspaceManager({ root });
    const stale = await manager.openPersistent("stale");
    await writeFile(path.join(root, "persistent", `${stale.id}.lock`), "999999");
    const reopened = await manager.openPersistent("stale");
    await reopened.dispose();

    const day = 24 * 3600 * 1000;
    const old = await manager.openPersistent("old", new Date(Date.now() - 10 * day));
    await old.dispose();
    // dispose records the real time; rewrite it to simulate long idleness.
    const metadataFile = path.join(root, "persistent", `${old.id}.json`);
    const metadata = JSON.parse(await readFile(metadataFile, "utf8"));
    await writeFile(metadataFile, JSON.stringify({ ...metadata, lastUsedAt: new Date(Date.now() - 10 * day).toISOString() }));
    const busy = await manager.openPersistent("busy");
    assert.deepEqual(await manager.cleanupPersistent({ maxIdleMs: 7 * day }), [old.id]);

    const large = await manager.openPersistent("large");
    await writeFile(path.join(large.workspace.root, "data.bin"), Buffer.alloc(500));
    await large.dispose();
    const removed = await manager.cleanupPersistent({ maxIdleMs: 7 * day, maxTotalBytes: 100 });
    assert.deepEqual(removed, [stale.id, large.id], "least recently used first until the total fits; busy ones are skipped");
    assert.ok(!removed.includes(busy.id));
    await busy.dispose();
  });
});

describe("workspace inputs", () => {
  it("copies files, directories and text, replaces planted symlinks instead of following them, and enforces limits", async () => {
    const source = path.join(base, "source");
    await mkdir(path.join(source, "skill", "scripts"), { recursive: true });
    await writeFile(path.join(source, "skill", "SKILL.md"), "skill");
    await writeFile(path.join(source, "skill", "scripts", "run.py"), "print(1)");
    await symlink("/etc/passwd", path.join(source, "skill", "link"));
    await writeFile(path.join(source, "log.txt"), "log line");
    const outside = path.join(base, "outside.txt");
    await writeFile(outside, "original");

    const managed = await new WorkspaceManager({ root: path.join(base, "c") }).create("inputs");
    await mkdir(path.join(managed.workspace.root, "input"), { recursive: true });
    await symlink(outside, path.join(managed.workspace.root, "input", "log.txt"));
    const report = await materializeInputs(managed.workspace, [
      { target: "input/log.txt", file: path.join(source, "log.txt") },
      { target: "skills/skill", directory: path.join(source, "skill") },
      { target: "input/README.md", text: "hello" },
    ]);
    assert.deepEqual({ files: report.files, skipped: report.skipped }, { files: 4, skipped: ["skills/skill/link"] });
    assert.equal(await readFile(outside, "utf8"), "original", "the planted symlink target is untouched");
    assert.equal(await readFile(path.join(managed.workspace.root, "input/log.txt"), "utf8"), "log line");
    assert.equal(await readFile(path.join(managed.workspace.root, "skills/skill/scripts/run.py"), "utf8"), "print(1)");
    await assert.rejects(materializeInputs(managed.workspace, [{ target: "../escape", text: "x" }]), /escapes/);
    await assert.rejects(materializeInputs(managed.workspace, [{ target: "a", text: "12345" }], { maxTotalBytes: 3 }), InputLimitError);

    await mkdir(path.join(managed.workspace.root, "output"));
    await writeFile(path.join(managed.workspace.root, "output", "report.md"), "# done");
    assert.deepEqual((await collectOutputArtifacts(managed.workspace)).map((item) => [item.name, item.content]), [["report.md", "# done"]]);
    await managed.dispose();
  });
});
