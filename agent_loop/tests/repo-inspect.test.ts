import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { createRepositoryReadTools, listRepositoryCommits, readRepositoryChanges, readRepositoryFile } from "../src/repo/inspect.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { MAX_HOST_GIT_OUTPUT_BYTES } from "../src/repo/git.ts";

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
    const first = await listRepositoryCommits(root, { limit: 1 });
    assert.equal(first.commit, head);
    assert.deepEqual(first.commits.map(({ id, subject }) => [id, subject]), [[head, "changes"]]);
    assert.equal(first.nextOffset, 1);
    const rest = await listRepositoryCommits(root, { file: "file with space.ts", offset: first.nextOffset! });
    assert.deepEqual(rest.commits.map(({ id, subject }) => [id, subject]), [[base, "base"]]);
    assert.equal(rest.nextOffset, null);
    assert.deepEqual((await listRepositoryCommits(root, { file: "removed.txt" })).commits.map(({ id }) => id), [head, base]);
    const file = await readRepositoryFile(root, { file: "file with space.ts", maxChars: 2 });
    assert.deepEqual(file, { commit: head, file: "file with space.ts", content: "ne", totalChars: 4, nextOffset: 2 });
    assert.equal((await readRepositoryFile(root, { file: "file with space.ts", offset: file.nextOffset! })).content, "w\n");
    assert.equal((await readRepositoryFile(root, { commit: base, file: "file with space.ts" })).content, "old\n");
    const tools = new ToolRegistry();
    for (const tool of createRepositoryReadTools({ projectRoot: root, commit: base })) tools.register(tool);
    const context = { runId: "fixture", toolCallId: "repo", signal: new AbortController().signal, context: undefined };
    const logTool = tools.get("list_git_commits")!;
    assert.equal(logTool.effect, "read");
    assert.deepEqual(JSON.parse((await logTool.execute({}, context)).content).commits.map(({ id }: { id: string }) => id), [base]);
    await assert.rejects(async () => logTool.execute({ expectedCommit: head }, context), /commit changed/);
    const old = await tools.get("read_committed_file")!.execute({ file: "file with space.ts", commit: base }, context);
    assert.match(old.content, /\nold\n$/);
    assert.equal(tools.get("list_git_refs"), undefined);
    await assert.rejects(async () => tools.get("read_committed_file")!.execute({ file: "file with space.ts", commit: head }, context), /not reachable/);
    assert.match((await tools.get("get_git_commit")!.execute({ commit: base }, context)).content, /\nbase\n$/);
    assert.match((await tools.get("list_git_changes")!.execute({ commit: base }, context)).content, /file with space\.ts/);
    assert.match((await tools.get("read_git_diff")!.execute({ commit: base, file: "file with space.ts" }, context)).content, /\+old\n$/);
    await assert.rejects(async () => tools.get("get_git_commit")!.execute({ commit: head }, context), /not reachable/);
    await assert.rejects(listRepositoryCommits(root, { file: ".env" }), /not an allowed/);
    await assert.rejects(readRepositoryFile(root, { file: "file with space.ts", exclude: [/\.ts$/] }), /not an allowed/);
    await assert.rejects(readRepositoryFile(root, { file: "link" }), /regular/);
    await assert.rejects(readRepositoryFile(root, { file: "binary.dat" }), /not UTF-8 text/);
    await assert.rejects(readRepositoryFile(root, { file: "../file with space.ts" }), /not an allowed/);
    await assert.rejects(readRepositoryFile(root, { commit: "--help", file: "file with space.ts" }), /commit ID/);
    await assert.rejects(readRepositoryChanges(root, { base, head, file: "../../etc/passwd" }), /not an allowed/);
    await assert.rejects(readRepositoryChanges(root, { base, head, file: ".env" }), /not an allowed/);
    await assert.rejects(readRepositoryChanges(root, { base, head, file: "link" }), /regular/);
    await assert.rejects(readRepositoryChanges(root, { base: "--help", head }), /commit IDs/);
    const tree = git("rev-parse", `${base}^{tree}`);
    const side = git("commit-tree", tree, "-p", base, "-m", "side only", "-m", "Long body: 😀; second paragraph follows.");
    git("tag", "-am", "side tag", "side-release", side);
    const hidden = git("commit-tree", tree, "-p", side, "-m", "not part of public refs");
    git("update-ref", "refs/private/fixture", hidden);
    git("update-ref", "refs/stash", hidden);
    const archived = git("commit-tree", tree, "-p", side, "-m", "approved delivery");
    git("update-ref", "refs/agent-merged/fixture", archived);
    const repoTools = createRepositoryReadTools({ projectRoot: root, includeRepositoryRefs: true });
    const listFiles = repoTools.find(({ name }) => name === "list_committed_files")!;
    const searchFiles = repoTools.find(({ name }) => name === "search_committed_files")!;
    assert.deepEqual(JSON.parse((await listFiles.execute({}, context)).content), { commit: head, files: ["added.txt", "binary.dat", "file with space.ts"], nextOffset: null });
    assert.deepEqual(JSON.parse((await listFiles.execute({ commit: archived, path: "removed.txt" }, context)).content).files, ["removed.txt"]);
    assert.deepEqual(JSON.parse((await searchFiles.execute({ query: "new" }, context)).content), { commit: head, matches: [{ path: "file with space.ts", line: 1, byteColumn: 1 }], nextOffset: null });
    for (const query of ["uncommitted", "PRIVATE_VALUE", "/etc/passwd", ".*"]) {
      assert.deepEqual(JSON.parse((await searchFiles.execute({ query }, context)).content).matches, []);
    }
    await assert.rejects(async () => searchFiles.execute({ query: "old", commit: hidden }, context), /not reachable/);
    await assert.rejects(async () => listFiles.execute({ expectedCommit: base }, context), /commit changed/);
    const history = repoTools.find(({ name }) => name === "list_git_commits")!;
    const refs = repoTools.find(({ name }) => name === "list_git_refs")!;
    const page = JSON.parse((await history.execute({}, context)).content);
    assert.deepEqual(new Set(page.commits.map(({ id }: { id: string }) => id)), new Set([base, head, side, archived]));
    assert.ok(JSON.parse((await refs.execute({}, context)).content).refs.some(({ ref, commit }: { ref: string; commit: string }) => ref === "refs/tags/side-release" && commit === side));
    assert.deepEqual(JSON.parse((await history.execute({ ref: "refs/tags/side-release" }, context)).content).commits.map(({ id }: { id: string }) => id), [side, base]);
    await assert.rejects(async () => history.execute({ ref: "refs/private/fixture" }, context), /not in the granted/);
    await assert.rejects(async () => history.execute({ ref: "refs/stash" }, context), /not in the granted/);
    assert.deepEqual(JSON.parse((await history.execute({ ref: "refs/agent-merged/fixture" }, context)).content).commits.map(({ id }: { id: string }) => id), [archived, side, base]);
    const details = repoTools.find(({ name }) => name === "get_git_commit")!;
    assert.match((await details.execute({ commit: archived }, context)).content, /\napproved delivery\n$/);
    const raw = (await details.execute({ commit: side, maxChars: 23 }, context)).content;
    const boundary = raw.indexOf("\n");
    const header = JSON.parse(raw.slice(0, boundary));
    assert.deepEqual(header.parents, [base]);
    const tail = (await details.execute({ commit: side, offset: header.nextOffset }, context)).content;
    assert.equal(raw.slice(boundary + 1) + tail.slice(tail.indexOf("\n") + 1), "side only\n\nLong body: 😀; second paragraph follows.\n");
    assert.deepEqual(JSON.parse((await details.execute({ commit: base }, context)).content.split("\n")[0]!).parents, []);
    await assert.rejects(async () => details.execute({ commit: hidden }, context), /not reachable/);
    await assert.rejects(async () => details.execute({ commit: "HEAD~1" }, context), /full commit ID/);
    const historicalFile = repoTools.find(({ name }) => name === "read_committed_file")!;
    assert.match((await historicalFile.execute({ commit: side, file: "removed.txt" }, context)).content, /\nremoved\n$/);
    await assert.rejects(async () => historicalFile.execute({ commit: hidden, file: "removed.txt" }, context), /not reachable/);
    const changeList = repoTools.find(({ name }) => name === "list_git_changes")!;
    const patchTool = repoTools.find(({ name }) => name === "read_git_diff")!;
    const reported = JSON.parse((await changeList.execute({ commit: head }, context)).content);
    assert.equal(reported.base, base);
    assert.deepEqual(reported.files.map(({ path, status }: { path: string; status: string }) => [path, status]), [["added.txt", "A"], ["binary.dat", "A"], ["file with space.ts", "M"], ["link", "A"], ["removed.txt", "D"]]);
    assert.equal(reported.files[1].binary, true);
    assert.equal(reported.files[3].viewable, false);
    const initial = JSON.parse((await changeList.execute({ commit: base }, context)).content);
    assert.equal(initial.base, null);
    assert.deepEqual(initial.files.map(({ status }: { status: string }) => status), ["A", "A"]);
    const merge = git("commit-tree", git("rev-parse", `${head}^{tree}`), "-p", head, "-p", side, "-m", "merge");
    git("update-ref", "refs/heads/merge-fixture", merge);
    const relativeToHead = JSON.parse((await changeList.execute({ commit: merge }, context)).content);
    assert.equal(relativeToHead.base, head);
    assert.deepEqual(relativeToHead.files, []);
    const relativeToSide = JSON.parse((await changeList.execute({ commit: merge, base: side }, context)).content);
    assert.deepEqual(relativeToSide.files, reported.files);
    const patch = (await patchTool.execute({ commit: head, file: "file with space.ts", maxChars: 20 }, context)).content;
    const patchHeader = JSON.parse(patch.slice(0, patch.indexOf("\n")));
    assert.equal(patchHeader.base, base);
    const patchTail = (await patchTool.execute({ commit: head, file: "file with space.ts", offset: patchHeader.nextOffset }, context)).content;
    assert.match(patch.slice(patch.indexOf("\n") + 1) + patchTail.slice(patchTail.indexOf("\n") + 1), /-old\n\+new\n$/);
    assert.match((await patchTool.execute({ commit: head, file: "removed.txt" }, context)).content, /-removed\n$/);
    assert.match((await patchTool.execute({ commit: base, file: "removed.txt" }, context)).content, /\+removed\n$/);
    for (const [file, error] of [[".env", /not an allowed/], ["link", /regular/], ["binary.dat", /binary/], ["../removed.txt", /not an allowed/]] as const) {
      await assert.rejects(async () => patchTool.execute({ commit: head, file }, context), error);
    }
    await assert.rejects(async () => changeList.execute({ commit: head, base: hidden }, context), /not reachable/);
    git("update-ref", "refs/remotes/origin/other", base);
    await assert.rejects(async () => history.execute({ offset: 1, expectedRevision: page.revision }, context), /refs changed/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("continues committed paths and literal line matches without losing entries", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "repo-browse-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  try {
    git("init", "-q");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.test");
    await mkdir(path.join(root, "code"));
    const paths = Array.from({ length: 53 }, (_, index) => `code/${String(index).padStart(2, "0")}\nfixture.txt`);
    await Promise.all(paths.map((file) => writeFile(path.join(root, file), "no match\n😀 -[literal] -[literal]\n")));
    await writeFile(path.join(root, "code", ".env.local"), "-[literal]\n");
    await writeFile(path.join(root, "outside.txt"), "-[literal]\n");
    git("add", ".");
    git("commit", "-qm", "source browser fixture");
    const tools = createRepositoryReadTools({ projectRoot: root });
    const context = { runId: "fixture", toolCallId: "browse", signal: new AbortController().signal, context: undefined };
    for (const [name, key, options] of [["list_committed_files", "files", {}], ["search_committed_files", "matches", { query: "-[literal]" }]] as const) {
      const tool = tools.find((entry) => entry.name === name)!;
      const first = JSON.parse((await tool.execute({ ...options, path: "code" }, context)).content);
      assert.equal(first.nextOffset, 50);
      const second = JSON.parse((await tool.execute({ ...options, path: "code", commit: first.commit, offset: first.nextOffset }, context)).content);
      assert.equal(second.nextOffset, null);
      assert.deepEqual([...first[key], ...second[key]], key === "files" ? paths : paths.map((path) => ({ path, line: 2, byteColumn: 6 })));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("reads committed text past the whole-object buffer without expanding the tool payload", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "repo-large-inspect-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  try {
    git("init", "-q");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.test");
    const buffer = Buffer.alloc(MAX_HOST_GIT_OUTPUT_BYTES + 32, "a");
    buffer.write("end 😀\n", MAX_HOST_GIT_OUTPUT_BYTES);
    await writeFile(path.join(root, "large.txt"), buffer);
    git("add", "large.txt");
    git("commit", "-qm", "large text");
    const page = await readRepositoryFile(root, { file: "large.txt", offset: MAX_HOST_GIT_OUTPUT_BYTES, maxChars: 5 });
    assert.equal(page.content, "end 😀");
    assert.equal(page.nextOffset, MAX_HOST_GIT_OUTPUT_BYTES + 6);
    assert.equal((await readRepositoryFile(root, { file: "large.txt", offset: page.nextOffset!, maxChars: 1 })).content, "\n");
    const patch = createRepositoryReadTools({ projectRoot: root, includeRepositoryRefs: true }).find((tool) => tool.name === "read_git_diff")!;
    const result = await patch.execute({ commit: page.commit, file: "large.txt", offset: MAX_HOST_GIT_OUTPUT_BYTES - 10, maxChars: 250 }, {
      runId: "fixture", toolCallId: "large-patch", context: undefined, signal: new AbortController().signal,
    });
    const boundary = result.content.indexOf("\n");
    assert.ok(JSON.parse(result.content.slice(0, boundary)).totalChars > MAX_HOST_GIT_OUTPUT_BYTES);
    assert.match(result.content.slice(boundary + 1), /end 😀\n/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});