import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createCommandTool } from "../src/builtin-tools/command.ts";
import { OciExecutor } from "../src/executors/oci.ts";
import { createProcessLauncher } from "../src/host/runService.ts";
import { EgressProxy, type EgressRecord } from "../src/network/egress-proxy.ts";
import { WorkspaceManager, type ManagedWorkspace } from "../src/workspace/workspace.ts";

const isRoot = process.getuid?.() === 0;
const hasTools = spawnSync("/usr/bin/runc", ["--version"]).status === 0;
const ready = isRoot && hasTools;

function containers(pid: number): string[] {
  const listed = spawnSync("/usr/bin/runc", ["--root", "/run/agent-loop-oci/state", "list", "--quiet"], { encoding: "utf8" });
  assert.equal(listed.status, 0, listed.stderr);
  return listed.stdout.split("\n").filter(name => name.startsWith(`agent-loop-oci-p${pid}-`));
}

describe("OCI configuration", () => {
  it("rejects dangerous configuration", () => {
    for (const source of ["/", "/etc", "/root", "/home", "relative/dir"]) {
      assert.throws(() => new OciExecutor({ readOnlyBinds: [{ source }] }), /Invalid OCI dependency/, source);
    }
    assert.throws(() => new OciExecutor({ profile: "light", rootfsTemplate: "/opt/linux" }), /read-only/);
    assert.throws(() => new OciExecutor({ rootfsTemplate: "relative" }), /Invalid OCI dependency/);
    assert.throws(() => new OciExecutor({ rootfsMb: 512 }), /rootfsMb/);
    assert.throws(() => new OciExecutor({ rootfsTemplate: "/opt/linux", rootfsMb: 15 }), /rootfsMb/);
    assert.throws(() => new OciExecutor({ memoryMb: 0 }), /memoryMb/);
  });
});

describe("OCI Light integration", { skip: ready ? false : "requires Linux root and runc" }, () => {
  let base: string;
  let shared: string;
  let managed: ManagedWorkspace;
  let executor: OciExecutor;
  const request = (command: string, overrides: Partial<{ timeoutMs: number; maxOutputBytes: number }> = {}) => ({
    argv: ["sh", "-c", command],
    cwd: managed.workspace.root,
    timeoutMs: 30_000,
    maxOutputBytes: 64 * 1024,
    ...overrides,
  });

  before(async () => {
    base = await mkdtemp(path.join(os.tmpdir(), "agent-loop-light-"));
    shared = path.join(base, "shared");
    await mkdir(shared);
    await writeFile(path.join(shared, "reference.txt"), "shared data");
    await writeFile(path.join(base, "host-secret.txt"), "host secret");
    managed = await new WorkspaceManager({ root: path.join(base, "ws"), owner: { uid: 65534, gid: 65534 } }).create("it");
    executor = new OciExecutor({ profile: "light", memoryMb: 128, tasksMax: 32, maxFileMb: 1, readOnlyBinds: [{ source: shared, target: "/shared" }] });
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

  it("stops the whole container on timeout and cancellation", async () => {
    const slow = await executor.run(managed.workspace, request("echo started; setsid sleep 30 & sleep 30", { timeoutMs: 1500 }), new AbortController().signal);
    assert.equal(slow.timedOut, true);
    assert.equal(slow.stdout, "started\n");
    assert.deepEqual(containers(process.pid), []);

    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("cancelled by test")), 800);
    const cancelled = assert.rejects(executor.run(managed.workspace, request("sleep 30"), controller.signal), /cancelled by test/);
    await executor.release(managed.workspace);
    assert.equal(controller.signal.aborted, true);
    await cancelled;
    assert.deepEqual(containers(process.pid), []);
  });

  it("reclaims a killed runner's Full instance without waiting for another run", async () => {
    const removed: string[] = [];
    const launch = createProcessLauncher({
      command: process.execPath,
      args: ["--input-type=module", "-e", `
        import { OciExecutor, Workspace } from ${JSON.stringify(new URL("../src/index.ts", import.meta.url).href)};
        const workspace = await Workspace.open(process.argv[1], { owner: { uid: 65534, gid: 65534 } });
        const result = await new OciExecutor().run(workspace, { argv: ["true"], cwd: workspace.root, timeoutMs: 5000, maxOutputBytes: 1024 }, new AbortController().signal);
        if (result.exitCode !== 0) throw new Error(result.stderr);
        console.log(JSON.stringify({ kind: "ready", pid: process.pid }));
        process.kill(process.pid, "SIGKILL");
      `, managed.workspace.root],
      cleanupRunner: async pid => removed.push(...await executor.cleanupOrphans(pid)),
    });
    const lines = [];
    for await (const line of launch({}, new AbortController().signal)) lines.push(line);
    const pid = Number(lines[0]?.pid);
    assert.equal(lines.at(-1)?.status, "model_error");
    assert.equal(removed.length, 1);
    assert.ok(removed[0]!.startsWith(`agent-loop-oci-p${pid}-`));
    assert.deepEqual(containers(pid), []);
  });

  it("removes containers left behind by a dead host process", async () => {
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { OciExecutor, Workspace } from ${JSON.stringify(new URL("../src/index.ts", import.meta.url).href)};
      const workspace = await Workspace.open(process.argv[1], { owner: { uid: 65534, gid: 65534 } });
      await new OciExecutor().run(workspace, { argv: ["true"], cwd: workspace.root, timeoutMs: 5000, maxOutputBytes: 1024 }, new AbortController().signal);
    `, managed.workspace.root], { encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    const names = containers(child.pid);
    assert.equal(names.length, 1);
    assert.deepEqual(await executor.cleanupOrphans(process.pid), []);
    assert.deepEqual(containers(child.pid), names);
    const removed = await executor.cleanupOrphans(child.pid);
    assert.ok(removed.includes(names[0]!));
    assert.deepEqual(containers(child.pid), []);
    assert.deepEqual(await executor.cleanupOrphans(child.pid), []);
  });

  it("reaches the network only through the egress proxy, with a persistent home in the workspace", async () => {
    const hostAddress = Object.values(os.networkInterfaces()).flat().find((entry) => entry && entry.family === "IPv4" && !entry.internal)?.address ?? "10.0.0.1";
    const records: EgressRecord[] = [];
    const proxy = new EgressProxy({ onRequest: (record) => records.push(record) });
    const socketPath = await proxy.start();
    try {
      const networked = new OciExecutor({ profile: "light", egress: { socketPath } });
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
