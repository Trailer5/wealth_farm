import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createCommandTool } from "../src/builtin-tools/command.ts";
import { BubblewrapExecutor, BWRAP_SANDBOX_PREFIX } from "../src/executors/bubblewrap.ts";
import { EgressProxy, type EgressRecord } from "../src/network/egress-proxy.ts";
import { WorkspaceManager, type ManagedWorkspace } from "../src/workspace/workspace.ts";

const isRoot = process.getuid?.() === 0;
const hasTools = ["bwrap", "systemd-run", "setpriv", "prlimit"].every((tool) => spawnSync("sh", ["-c", `command -v ${tool}`]).status === 0);
const ready = isRoot && hasTools;

function scopeActive(prefix: string): boolean {
  const listed = spawnSync("systemctl", ["list-units", "--type=scope", "--plain", "--no-legend", `${prefix}*`], { encoding: "utf8" });
  return listed.stdout.trim() !== "";
}

async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<boolean> {
  for (const started = Date.now(); Date.now() - started < timeoutMs; await new Promise((resolve) => setTimeout(resolve, 100))) {
    if (condition()) return true;
  }
  return condition();
}

describe("BubblewrapExecutor arguments", () => {
  it("builds a confined, unprivileged, offline invocation", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "agent-loop-bwrap-args-"));
    try {
      const managed = await new WorkspaceManager({ root: base }).create("args");
      const executor = new BubblewrapExecutor({ memoryMb: 512, readOnlyBinds: [{ source: "/opt/tools", target: "/tools" }] });
      const args = executor.buildArgs(
        managed.workspace,
        { argv: ["python3", "x.py"], cwd: path.join(managed.workspace.root, "sub"), timeoutMs: 1000, maxOutputBytes: 10, env: { FOO: "bar" } },
        "agent-loop-bwrap-test",
      );
      const joined = args.join(" ");
      for (const expected of [
        "--scope",
        "--unit=agent-loop-bwrap-test",
        "MemoryMax=512M",
        "MemorySwapMax=0",
        "--unshare-net",
        "--unshare-pid",
        "--die-with-parent",
        "--ro-bind /usr /usr",
        "--ro-bind-try /etc/alternatives /etc/alternatives",
        "--perms 0755 --dir /etc",
        "--perms 1777 --size",
        "--ro-bind /opt/tools /tools",
        `--bind ${managed.workspace.root} /workspace`,
        "--chdir /workspace/sub",
        "--clearenv",
        "--setenv FOO bar",
        "--reuid=65534",
        "--bounding-set=-all",
        "--no-new-privs",
      ]) {
        assert.ok(joined.includes(expected), expected);
      }
      assert.ok(!joined.includes("--ro-bind /etc /etc"), "the whole /etc is never exposed");
      assert.deepEqual(args.slice(-2), ["python3", "x.py"]);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("rejects dangerous configuration", () => {
    for (const source of ["/", "/etc", "/root", "/home", "relative/dir"]) {
      assert.throws(() => new BubblewrapExecutor({ readOnlyBinds: [{ source }] }), /not allowed/, source);
    }
    assert.throws(() => new BubblewrapExecutor({ user: { uid: 0, gid: 0 } }), /must not be root/);
    assert.throws(() => new BubblewrapExecutor({ memoryMb: 0 }), /memoryMb/);
  });
});

describe("BubblewrapExecutor integration", { skip: ready ? false : "requires root with bwrap, systemd-run, setpriv and prlimit" }, () => {
  let base: string;
  let shared: string;
  let managed: ManagedWorkspace;
  let executor: BubblewrapExecutor;
  const request = (command: string, overrides: Partial<{ timeoutMs: number; maxOutputBytes: number }> = {}) => ({
    argv: ["sh", "-c", command],
    cwd: managed.workspace.root,
    timeoutMs: 30_000,
    maxOutputBytes: 64 * 1024,
    ...overrides,
  });

  before(async () => {
    base = await mkdtemp(path.join(os.tmpdir(), "agent-loop-bwrap-"));
    shared = path.join(base, "shared");
    await mkdir(shared);
    await writeFile(path.join(shared, "reference.txt"), "shared data");
    await writeFile(path.join(base, "host-secret.txt"), "host secret");
    managed = await new WorkspaceManager({ root: path.join(base, "ws"), owner: { uid: 65534, gid: 65534 } }).create("it");
    executor = new BubblewrapExecutor({ memoryMb: 128, tasksMax: 32, maxFileMb: 1, readOnlyBinds: [{ source: shared, target: "/shared" }] });
  });

  after(async () => {
    await managed.dispose();
    await rm(base, { recursive: true, force: true });
  });

  it("captures complete long command output without overwriting an existing file", async () => {
    const tool = createCommandTool({ executor, workspaceOf: () => managed.workspace, maxOutputBytes: 100 });
    const execution = { runId: "fixture", toolCallId: "capture", context: undefined, signal: new AbortController().signal };
    const result = await tool.execute({ command: "seq 1 20000; printf 'stderr tail\\n' >&2", outputFile: "capture output.txt" }, execution);
    assert.equal(result.isError, false);
    const file = path.join(managed.workspace.root, "capture output.txt");
    const captured = await readFile(file, "utf8");
    assert.match(captured, /^1\n2\n[\s\S]*20000\nstderr tail\n$/);
    assert.ok(captured.length > 100 && result.content.length < 200);
    const duplicate = await tool.execute({ command: "printf overwritten", outputFile: "capture output.txt" }, execution);
    assert.equal(duplicate.isError, true);
    assert.equal(await readFile(file, "utf8"), captured);
  });

  it("runs unprivileged and offline with only the allowed host files visible", async () => {
    const result = await executor.run(
      managed.workspace,
      request(
        [
          "id -u",
          "grep -E '^(CapEff|CapBnd|NoNewPrivs)' /proc/self/status | tr -s '\\t ' ' '",
          "python3 -c 'print(6*7)' > answer.txt && cat answer.txt",
          "cat /shared/reference.txt; echo",
          "echo x > /shared/new 2>/dev/null && echo shared-writable || echo shared-readonly",
          `cat ${path.join(base, "host-secret.txt")} 2>/dev/null || echo host-hidden`,
          "test -e /etc/shadow && echo shadow-visible || echo shadow-hidden",
          "awk 'BEGIN{print \"awk-ok\"}'",
          "echo tmp > /tmp/probe && cat /tmp/probe",
          "python3 -c \"import socket;s=socket.socket();s.settimeout(2);s.connect(('1.1.1.1',80))\" 2>/dev/null && echo online || echo offline",
          "ps -e --no-headers | wc -l",
        ].join("; "),
      ),
      new AbortController().signal,
    );
    assert.equal(result.exitCode, 0, result.stderr);
    const lines = result.stdout.trim().split("\n");
    assert.equal(lines[0], "65534");
    assert.match(lines[1] ?? "", /CapEff: 0+/);
    assert.match(lines[2] ?? "", /CapBnd: 0+/);
    assert.match(lines[3] ?? "", /NoNewPrivs: 1/);
    assert.deepEqual(lines.slice(4, 12), ["42", "shared data", "shared-readonly", "host-hidden", "shadow-hidden", "awk-ok", "tmp", "offline"]);
    assert.ok(Number(lines[12]) <= 5, `sandbox sees only its own processes, got ${lines[12]}`);
    assert.equal(await readFile(path.join(managed.workspace.root, "answer.txt"), "utf8"), "42\n");
  });

  it("enforces memory, process and file size limits", async () => {
    const memory = await executor.run(managed.workspace, request("python3 -c 'b=b\"x\"*(300*1024*1024); print(len(b))'"), new AbortController().signal);
    assert.notEqual(memory.exitCode, 0);
    assert.ok(!memory.stdout.includes("314572800"));

    const forks = await executor.run(managed.workspace, request("for i in $(seq 100); do sleep 5 & done 2>&1 | tail -n1; echo done"), new AbortController().signal);
    assert.match(forks.stdout + forks.stderr, /fork|resource|Cannot/i);

    const big = await executor.run(managed.workspace, request("head -c 3000000 /dev/zero > big.bin; echo exit=$?; wc -c < big.bin"), new AbortController().signal);
    assert.match(big.stdout, /exit=[1-9]/);
    assert.ok(Number(big.stdout.trim().split("\n").at(-1)) <= 1024 * 1024);
  });

  it("stops the whole scope on timeout and cancellation", async () => {
    const slow = await executor.run(managed.workspace, request("echo started; setsid sleep 30 & sleep 30", { timeoutMs: 1500 }), new AbortController().signal);
    assert.equal(slow.timedOut, true);
    assert.equal(slow.stdout, "started\n");
    assert.ok(await waitFor(() => !scopeActive(BWRAP_SANDBOX_PREFIX)));

    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("cancelled by test")), 800);
    await assert.rejects(executor.run(managed.workspace, request("sleep 30"), controller.signal), /cancelled by test/);
    assert.ok(await waitFor(() => !scopeActive(BWRAP_SANDBOX_PREFIX)));
  });

  it("removes scopes left behind by a dead host process", async () => {
    const orphan = `${BWRAP_SANDBOX_PREFIX}-p999999-deadbeef`;
    const child = spawn("systemd-run", ["--scope", "--quiet", "--collect", `--unit=${orphan}`, "sleep", "60"], { detached: true, stdio: "ignore" });
    child.unref();
    assert.ok(await waitFor(() => scopeActive(orphan)));
    const removed = await executor.cleanupOrphans();
    assert.deepEqual(removed, [`${orphan}.scope`]);
    assert.ok(await waitFor(() => !scopeActive(orphan)));
  });

  it("reaches the network only through the egress proxy, with a persistent home in the workspace", async () => {
    const hostAddress = Object.values(os.networkInterfaces()).flat().find((entry) => entry && entry.family === "IPv4" && !entry.internal)?.address ?? "10.0.0.1";
    const records: EgressRecord[] = [];
    const proxy = new EgressProxy({ onRequest: (record) => records.push(record) });
    const socketPath = await proxy.start();
    try {
      const networked = new BubblewrapExecutor({ egress: { socketPath }, homeInWorkspace: true });
      const result = await networked.run(
        managed.workspace,
        request(
          [
            "echo home=$HOME",
            "touch ~/marker && echo home-writable",
            // Direct connections still fail: the sandbox has no interfaces besides loopback.
            "python3 -c \"import socket;s=socket.socket();s.settimeout(2);s.connect(('1.1.1.1',80))\" 2>/dev/null && echo direct-online || echo direct-offline",
            "curl -s -o /dev/null -w 'local=%{http_code}\\n' http://127.0.0.1:22/ || true",
            `curl -s -o /dev/null -w 'host=%{http_code}\\n' http://${hostAddress}:2345/ || true`,
          ].join("; "),
        ),
        new AbortController().signal,
      );
      const lines = result.stdout.trim().split("\n");
      assert.deepEqual(lines.slice(0, 3), ["home=/workspace/.home", "home-writable", "direct-offline"]);
      // NO_PROXY keeps 127.0.0.1 inside the sandbox, where nothing listens; this host's own address is refused by the proxy.
      assert.equal(lines[3], "local=000");
      assert.equal(lines[4], "host=403");
      assert.ok(records.some((record) => record.host === hostAddress && !record.allowed), JSON.stringify(records));
    } finally {
      await proxy.close();
    }
  });
});
