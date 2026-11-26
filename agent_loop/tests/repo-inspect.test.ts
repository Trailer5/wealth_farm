import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { readRepositoryChanges } from "../src/repo/inspect.ts";

it("reads pinned changes without exposing the working tree, credentials or symlinks", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "repo-inspect-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  try {
    git("init", "-q");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.test");
    await writeFile(path.join(root, "file with space.ts"), "old\n");
    await writeFile(path.join(root, "removed.txt"), "removed\n");
    git("add", ".");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    await writeFile(path.join(root, "file with space.ts"), "new\n");
    await rm(path.join(root, "removed.txt"));
    await writeFile(path.join(root, "added.txt"), "added\n");
    await writeFile(path.join(root, ".env"), "PRIVATE_VALUE=not-visible\n");
    await writeFile(path.join(root, "binary.dat"), Buffer.from([0, 1, 2, 3]));
    await symlink("/etc/passwd", path.join(root, "link"));
    git("add", ".");
    git("commit", "-qm", "changes");
    const head = git("rev-parse", "HEAD");
    await writeFile(path.join(root, "file with space.ts"), "uncommitted\n");
    const changes = await readRepositoryChanges(root, { base, head, file: "file with space.ts" });
    assert.deepEqual([changes.file!.original, changes.file!.modified], ["old\n", "new\n"]);
    assert.equal(changes.files.some((file) => file.path === ".env"), false);
    assert.equal(changes.files.find((file) => file.path === "link")!.viewable, false);
    assert.equal((await readRepositoryChanges(root, { base, head, file: "added.txt" })).file!.original, "");
    assert.equal((await readRepositoryChanges(root, { base, head, file: "removed.txt" })).file!.modified, "");
    assert.equal((await readRepositoryChanges(root, { base, head, file: "binary.dat" })).file!.modified, null);
    await assert.rejects(readRepositoryChanges(root, { base, head, file: "../../etc/passwd" }), /not an allowed/);
    await assert.rejects(readRepositoryChanges(root, { base, head, file: ".env" }), /not an allowed/);
    await assert.rejects(readRepositoryChanges(root, { base, head, file: "link" }), /regular/);
    await assert.rejects(readRepositoryChanges(root, { base: "--help", head }), /commit IDs/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});