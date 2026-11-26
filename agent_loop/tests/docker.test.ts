import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { DOCKER_SANDBOX_PREFIX, DockerExecutor } from "../src/executors/docker.ts";
import { WorkspaceManager, type ManagedWorkspace } from "../src/workspace/workspace.ts";

const IMAGE = "python:3.12-slim";
const dockerReady = spawnSync("docker", ["image", "inspect", IMAGE], { stdio: "ignore" }).status === 0;

function containerExists(prefix: string): boolean {
  const result = spawnSync("docker", ["ps", "-a", "--filter", `name=${prefix}`, "--format", "{{.Names}}"], { encoding: "utf8" });
  return result.stdout.trim() !== "";
}

describe("DockerExecutor arguments", () => {
  it("builds a hardened, offline container invocation", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "agent-loop-docker-args-"));
    try {
      const managed = await new WorkspaceManager({ root: base }).create("args");
      const executor = new DockerExecutor({ image: IMAGE, memoryMb: 512 });
      const args = executor.buildArgs(
        managed.workspace,
        { argv: ["sh", "-c", "ls"], cwd: path.join(managed.workspace.root, "sub"), timeoutMs: 1000, maxOutputBytes: 10, env: { FOO: "bar" } },
        "agent-loop-test",
      );
      const joined = args.join(" ");
      for (const expected of [
        "--rm",
        "--network none",
        "--read-only",
        "--cap-drop ALL",
        "--security-opt no-new-privileges",
        "--init",
        "--label agent-loop.sandbox=1",
        "--ulimit fsize=2147483648:2147483648",
        "--memory 512m",
        "--user 65534:65534",
        `--mount type=bind,source=${managed.workspace.root},target=/workspace`,
        "--workdir /workspace/sub",
        "--env FOO=bar",
      ]) {
        assert.ok(joined.includes(expected), expected);
      }
      assert.deepEqual(args.slice(-4), [IMAGE, "sh", "-c", "ls"]);
      assert.throws(() => executor.buildArgs(managed.workspace, { argv: ["x"], cwd: "/etc", timeoutMs: 1, maxOutputBytes: 1 }, "n"), /outside/);
      assert.throws(
        () => executor.buildArgs(managed.workspace, { argv: ["x"], cwd: managed.workspace.root, timeoutMs: 1, maxOutputBytes: 1, env: { "A=B": "c" } }, "n"),
        /invalid environment/,
      );

      const networked = new DockerExecutor({ image: IMAGE, egress: { socketPath: "/tmp/agent-egress-x/egress.sock" }, homeInWorkspace: true });
      const withEgress = networked.buildArgs(managed.workspace, { argv: ["sh", "-c", "ls"], cwd: managed.workspace.root, timeoutMs: 1, maxOutputBytes: 1 }, "n");
      const egressJoined = withEgress.join(" ");
      for (const expected of [
        "--network none",
        "type=bind,source=/tmp/agent-egress-x/egress.sock,target=/opt/agent-egress/egress.sock",
        "--env HTTPS_PROXY=http://127.0.0.1:3128",
        "--env NODE_USE_ENV_PROXY=1",
        "--env HOME=/workspace/.home",
        "--env PIP_USER=1",
      ]) {
        assert.ok(egressJoined.includes(expected), expected);
      }
      assert.deepEqual(withEgress.slice(-9), [IMAGE, "python3", "/opt/agent-egress/egress-forwarder.py", "/opt/agent-egress/egress.sock", "3128", "--", "sh", "-c", "ls"]);
      assert.throws(() => new DockerExecutor({ image: IMAGE, network: "bridge", egress: { socketPath: "/x" } }), /network none/);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});

describe("DockerExecutor integration", { skip: dockerReady ? false : `docker image ${IMAGE} unavailable` }, () => {
  let base: string;
  let managed: ManagedWorkspace;
  const executor = new DockerExecutor({ image: IMAGE, memoryMb: 256, pidsLimit: 64 });
  const request = (command: string, overrides: Partial<{ timeoutMs: number; maxOutputBytes: number }> = {}) => ({
    argv: ["sh", "-c", command],
    cwd: managed.workspace.root,
    timeoutMs: 60_000,
    maxOutputBytes: 64 * 1024,
    ...overrides,
  });

  before(async () => {
    base = await mkdtemp(path.join(os.tmpdir(), "agent-loop-docker-"));
    managed = await new WorkspaceManager({ root: base, owner: { uid: 65534, gid: 65534 } }).create("it");
  });

  after(async () => {
    await managed.dispose();
    await rm(base, { recursive: true, force: true });
  });

  it("runs as an unprivileged user and persists workspace files", async () => {
    const result = await executor.run(managed.workspace, request("id -u; python3 -c 'print(6*7)' > answer.txt; cat answer.txt"), new AbortController().signal);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout, "65534\n42\n");
    assert.equal(await readFile(path.join(managed.workspace.root, "answer.txt"), "utf8"), "42\n");
  });

  it("has no network, a read-only system, and no capabilities", async () => {
    const result = await executor.run(
      managed.workspace,
      request(
        "touch /etc/probe 2>/dev/null && echo writable || echo readonly; " +
          "python3 -c \"import socket; s=socket.socket(); s.settimeout(3); s.connect(('1.1.1.1', 80))\" 2>/dev/null && echo online || echo offline; " +
          "grep -E '^(CapEff|NoNewPrivs)' /proc/self/status",
      ),
      new AbortController().signal,
    );
    assert.match(result.stdout, /^readonly\noffline\nCapEff:\s+0000000000000000\nNoNewPrivs:\s+1\n$/);
  });

  it("kills the container on timeout and truncates large output", async () => {
    const slow = await executor.run(managed.workspace, request("echo started; sleep 30", { timeoutMs: 1500 }), new AbortController().signal);
    assert.equal(slow.timedOut, true);
    assert.equal(slow.exitCode, null);
    assert.equal(slow.stdout, "started\n");
    assert.ok(slow.durationMs < 20_000);

    const noisy = await executor.run(managed.workspace, request("yes x | head -c 100000", { maxOutputBytes: 1000 }), new AbortController().signal);
    assert.equal(noisy.outputTruncated, true);
    assert.equal(noisy.stdout.length, 1000);
    assert.equal(containerExists(DOCKER_SANDBOX_PREFIX), false);
  });

  it("limits single file size", async () => {
    const limited = new DockerExecutor({ image: IMAGE, memoryMb: 256, pidsLimit: 64, maxFileMb: 1 });
    const result = await limited.run(managed.workspace, request("head -c 3000000 /dev/zero > big.bin; echo exit=$?; wc -c < big.bin"), new AbortController().signal);
    assert.match(result.stdout, /exit=[1-9]/);
    assert.ok(Number(result.stdout.trim().split("\n").at(-1)) <= 1024 * 1024);
  });

  it("removes containers left behind by a dead host process", async () => {
    const orphan = `${DOCKER_SANDBOX_PREFIX}-p999999-deadbeef`;
    const started = spawnSync("docker", ["run", "-d", "--rm", "--name", orphan, "--label", "agent-loop.sandbox=1", "--network", "none", IMAGE, "sleep", "60"]);
    assert.equal(started.status, 0);
    const removed = await executor.cleanupOrphans();
    assert.deepEqual(removed, [orphan]);
    assert.equal(containerExists(orphan), false);
  });

  it("stops the container when cancelled", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("cancelled by test")), 1000);
    const started = performance.now();
    await assert.rejects(executor.run(managed.workspace, request("sleep 30"), controller.signal), /cancelled by test/);
    assert.ok(performance.now() - started < 20_000);
    assert.equal(containerExists(DOCKER_SANDBOX_PREFIX), false);
  });
});
