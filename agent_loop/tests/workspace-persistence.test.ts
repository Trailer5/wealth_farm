import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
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

const skipVolumes = process.getuid?.() !== 0 || !existsSync("/dev/loop-control") || !existsSync("/usr/bin/runc");

function runInPrivateMounts(script: string) {
  const child = spawnSync("/usr/bin/unshare", ["--mount", "--propagation", "private", "--", process.execPath, "--experimental-strip-types", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { chmod, mkdtemp, readdir, readFile, rm, statfs, writeFile } from "node:fs/promises";
    import { OciExecutor, WorkspaceManager } from ${JSON.stringify(new URL("../src/index.ts", import.meta.url).href)};
    const options = { root: process.argv[1], owner: { uid: 65534, gid: 65534 } };
    const manager = new WorkspaceManager({ ...options, volumeBytes: 32 * 1024 ** 2 });
    const legacy = new WorkspaceManager(options);
    ${script}
  `, path.join(base, "volumes")], { encoding: "utf8", timeout: 20000 });
  assert.equal(child.status, 0, child.stderr);
}

describe("persistent workspaces", () => {
  it("preserves session metadata while the workspace directory is unavailable", async () => {
    const manager = new WorkspaceManager({ root: path.join(base, "restore") });
    const first = await manager.openPersistent("session");
    await first.setData({ baseCommit: "abc" });
    await first.dispose();
    const directory = first.workspace.root;
    await rename(directory, `${directory}.offline`);
    await assert.rejects(manager.openPersistent("session"), /workspace directory is missing/i);
    assert.equal(existsSync(directory), false);
    await rename(`${directory}.offline`, directory);
    const restored = await manager.openPersistent("session");
    assert.equal(restored.created, false);
    assert.deepEqual(restored.data, { baseCommit: "abc" });
    await restored.dispose();
  });

  it("isolates Full image overlays and preserves only workspace writes", { skip: skipVolumes || !process.env.AGENT_LOOP_TEST_IMAGE }, () => {
    runInPrivateMounts(`
      const image = process.env.AGENT_LOOP_TEST_IMAGE;
      const skill = await mkdtemp("/var/tmp/oci-skill-");
      await chmod(skill, 0o755);
      await writeFile(skill + "/original", "skill", { mode: 0o666 });
      await chmod(skill + "/original", 0o666);
      const executor = new OciExecutor({ profile: "full", image, rootfsMb: 32,
        readOnlyBinds: [{ source: skill, target: "/opt/agent" }] });
      const first = await legacy.create();
      const second = await legacy.create();
      const run = async (item, script, expected = 0) => {
        const result = await executor.run(item.workspace, {
          argv: ["sh", "-ec", script], cwd: item.workspace.root, timeoutMs: 5000, maxOutputBytes: 2048,
        }, new AbortController().signal);
        assert.equal(result.exitCode, expected, result.stderr);
        return result;
      };
      try {
        assert.throws(() => new OciExecutor({ image, profile: 'light' }), /read-only/);
        assert.throws(() => new OciExecutor({ image, rootfsTemplate: '/opt/base' }), /mutually exclusive/);
        const missing = new OciExecutor({ image: skill + '/missing' });
        await assert.rejects(missing.run(first.workspace, {
          argv: ['true'], cwd: first.workspace.root, timeoutMs: 5000, maxOutputBytes: 2048,
        }, new AbortController().signal), /ENOENT/);
        const check = 'test "$PYTHONDONTWRITEBYTECODE" = 1; python3 -c "import sys; assert sys.version == open(\\'/etc/agent-python\\').read()"';
        await run(first, check + '; touch kept; echo first > /etc/agent-python');
        await run(second, check + '; test ! -e kept; echo second > /etc/agent-python');
        assert.equal((await run(first, 'cat /etc/agent-python')).stdout.trim(), 'first');
        assert.equal((await run(second, 'cat /etc/agent-python')).stdout.trim(), 'second');
        assert.match((await run(first, 'touch /opt/agent/original', 1)).stderr, /Read-only file system/);
        assert.match((await run(first, 'dd if=/dev/zero of=/large bs=1M count=40', 1)).stderr, /No space left/);
        await executor.release(first.workspace);
        await run(first, 'test -f kept; test ! -e /large; ' + check);
      } finally {
        for (const item of [first, second]) {
          await executor.release(item.workspace);
          await item.dispose();
        }
        await rm(skill, { recursive: true, force: true });
      }
      const prefix = "agent-loop-oci-p" + process.pid + "-";
      assert.equal((await readFile("/proc/self/mountinfo", "utf8")).includes(prefix), false);
      assert.deepEqual((await readdir("/var/lib/agent-loop-oci")).filter(name => name.startsWith(prefix)), []);
    `);
  });

  it("bounds the private system separately and releases it on reset and template failure", { skip: skipVolumes }, () => {
    runInPrivateMounts(`
      const template = await mkdtemp("/var/tmp/oci-template-");
      const managed = await manager.create();
      const executor = new OciExecutor({
        rootfsTemplate: template, rootfsMb: 32,
        readOnlyBinds: ["/bin", "/usr", "/lib", "/lib64"].map(source => ({ source, target: source })),
      });
      const run = script => executor.run(managed.workspace, {
        argv: ["sh", "-ec", script], cwd: managed.workspace.root, timeoutMs: 5000, maxOutputBytes: 2048,
      }, new AbortController().signal);
      try {
        await chmod(template, 0o755);
        await writeFile(template + "/marker", "original");
        const full = await run("echo modified > /marker; dd if=/dev/zero of=/large bs=1M count=40");
        assert.match(full.stderr, /No space left on device/);
        assert.equal((await run("touch kept; cat /marker")).stdout, "modified\\n");
        await executor.release(managed.workspace);
        assert.equal((await run("test -f kept; test ! -e /large; cat /marker")).stdout, "original");
        await executor.release(managed.workspace);
        await writeFile(template + "/oversized", Buffer.alloc(34 * 1024 ** 2, 1));
        await assert.rejects(run("true"), /No space left on device/);
        const prefix = "agent-loop-oci-p" + process.pid + "-";
        assert.equal((await readFile("/proc/self/mountinfo", "utf8")).includes(prefix), false);
        assert.deepEqual((await readdir("/var/lib/agent-loop-oci")).filter(name => name.startsWith(prefix)), []);
      } finally {
        await executor.release(managed.workspace);
        await managed.dispose();
        await rm(template, { recursive: true, force: true });
      }
    `);
  });

  it("bounds OCI and host writes, survives runner loss and keeps legacy data separate", { skip: skipVolumes }, () => {
    runInPrivateMounts(`
      const first = await manager.openPersistent("session");
      const root = first.workspace.root;
      await writeFile(root + "/note", "kept");
      const stats = await statfs(root);
      assert(stats.files > 0 && stats.files < 32768);
      const executor = new OciExecutor();
      try {
        const result = await executor.run(first.workspace, { argv: ["sh", "-ec", "dd if=/dev/zero of=one bs=1M count=16; dd if=/dev/zero of=two bs=1M count=16"], cwd: root, timeoutMs: 5000, maxOutputBytes: 2048 }, new AbortController().signal);
        assert.match(result.stderr, /No space left on device/);
        await assert.rejects(writeFile(root + "/more", Buffer.alloc(1024 ** 2)), { code: "ENOSPC" });
      } finally {
        await executor.release(first.workspace);
      }
      const other = await manager.create();
      await writeFile(other.workspace.root + "/note", "independent");
      await other.dispose();
    `);
    runInPrivateMounts(`
      await assert.rejects(legacy.openPersistent("session"), /storage configuration changed/);
      const second = await manager.openPersistent("session");
      assert.equal(await readFile(second.workspace.root + "/note", "utf8"), "kept");
      await second.dispose();
      assert.deepEqual(await manager.cleanupPersistent({ maxIdleMs: 86400000, maxTotalBytes: 1024 }), [second.id]);
      const old = await legacy.openPersistent("old");
      await writeFile(old.workspace.root + "/note", "original");
      await old.dispose();
      await assert.rejects(manager.openPersistent("old"), /storage configuration changed/);
      const resumed = await legacy.openPersistent("old");
      assert.equal(resumed.created, false);
      assert.equal(await readFile(resumed.workspace.root + "/note", "utf8"), "original");
      await resumed.dispose();
    `);
  });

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
    await writeFile(path.join(managed.workspace.root, "output", "large.txt"), "ok 😀 tail");
    const preview = await collectOutputArtifacts(managed.workspace, { maxFileBytes: 5, maxFiles: 1 });
    assert.equal(preview.length, 1);
    assert.equal(preview[0]!.content, "ok ");
    assert.equal(preview[0]!.truncated, true);
    assert.match(preview[0]!.summary, /Preview of output\/large\.txt[\s\S]*not exported[\s\S]*report\.md/);
    await managed.dispose();
  });

  it("keeps oversized UTF-8 output outside the disposable workspace without copying links or invalid text", async () => {
    const managed = await new WorkspaceManager({ root: path.join(base, "artifacts") }).create("evidence");
    const output = path.join(managed.workspace.root, "output");
    const persistDirectory = path.join(base, "kept-artifacts");
    const original = "report 😀\n".repeat(300_000) + "final line\n";
    await mkdir(output);
    await writeFile(path.join(output, "large.txt"), original);
    await writeFile(path.join(output, "invalid.txt"), Buffer.concat([Buffer.alloc(10_000, "a"), Buffer.from([0xff])]));
    await symlink(path.join(output, "large.txt"), path.join(output, "linked.txt"));
    const artifacts = await collectOutputArtifacts(managed.workspace, { maxFileBytes: 64, persistDirectory });
    await managed.dispose();

    const [invalid, large] = artifacts;
    assert.equal(invalid?.name, "invalid.txt");
    assert.equal(invalid.storedFile, undefined);
    assert.match(invalid.summary, /original could not be saved/);
    assert.equal(large?.name, "large.txt");
    assert.ok(large.truncated && large.storedFile && large.content.length <= 64);
    assert.deepEqual(await readdir(persistDirectory), [large.storedFile]);
    assert.equal(await readFile(path.join(persistDirectory, large.storedFile), "utf8"), original);
  });

  it("keeps all granted text outputs without adding inline bodies after the preview budget", async () => {
    const managed = await new WorkspaceManager({ root: path.join(base, "many-outputs") }).create("evidence");
    const output = path.join(managed.workspace.root, "output");
    const persistDirectory = path.join(base, "many-kept-artifacts");
    await mkdir(output);
    const files = Array.from({ length: 14 }, (_, index) => `${String(index).padStart(2, "0")}.txt`);
    await Promise.all(files.map((file) => writeFile(path.join(output, file), `evidence for ${file}\n`)));
    await writeFile(path.join(output, "binary.txt"), Buffer.from([0, 1, 2]));
    const artifacts = await collectOutputArtifacts(managed.workspace, { persistDirectory });
    await managed.dispose();

    assert.deepEqual(artifacts.map(({ name }) => name), files);
    assert.equal(artifacts.filter(({ content }) => content.length > 0).length, 10);
    assert.equal((await readdir(persistDirectory)).length, 4);
    for (const artifact of artifacts.slice(10)) {
      assert.ok(artifact.storedFile && artifact.truncated);
      assert.equal(await readFile(path.join(persistDirectory, artifact.storedFile), "utf8"), `evidence for ${artifact.name}\n`);
    }
    assert.match(artifacts.at(-1)!.summary, /1 output file could not be saved/);
  });

  it("does not present invalid UTF-8 or a late NUL as complete text evidence", async () => {
    const managed = await new WorkspaceManager({ root: path.join(base, "invalid-output") }).create("evidence");
    try {
      const output = path.join(managed.workspace.root, "output");
      await mkdir(output);
      await writeFile(path.join(output, "legacy.txt"), Buffer.from([0x61, 0xff, 0x62]));
      await writeFile(path.join(output, "late-nul.txt"), Buffer.concat([Buffer.alloc(9_000, "a"), Buffer.from([0])]));
      const persistDirectory = path.join(base, "invalid-artifacts");
      for (const limits of [{}, { persistDirectory }, { persistDirectory, maxFiles: 0 }]) {
        const artifacts = await collectOutputArtifacts(managed.workspace, limits);
        assert.deepEqual(artifacts.map(({ name, content }) => [name, content]), [["output-export-status.txt", "2 output files could not be saved as UTF-8 text."]]);
      }
    } finally {
      await managed.dispose();
    }
  });
});
