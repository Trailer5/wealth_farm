import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chown, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { effectPolicy, EgressProxy, OciExecutor, startWorkspaceWorker, Workspace, WorkspaceAgent } from "../src/index.ts";
import { answer, call, callTools, ScriptedModel } from "./helpers.ts";

const enabled = process.getuid?.() === 0 && existsSync("/usr/bin/runc");

test("OCI never maps sandbox root to host root", () => {
  assert.throws(() => new OciExecutor({ user: { uid: 0, gid: 0 } }), /non-root/);
});

test("light runs unprivileged and drops processes and tmp between commands", { skip: !enabled }, async context => {
  const root = await mkdtemp(path.join(tmpdir(), "oci-test-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  await chown(root, 65534, 65534);
  const workspace = await Workspace.open(root, { owner: { uid: 65534, gid: 65534 } });
  const executor = new OciExecutor({ profile: "light" });
  const run = (command: string) => executor.run(workspace, {
    argv: ["sh", "-ec", command], cwd: root, timeoutMs: 5000, maxOutputBytes: 2048,
  }, new AbortController().signal);
  const result = await run(`id -u; id -g; grep -E '^(CapEff|CapBnd|NoNewPrivs):' /proc/self/status; touch /tmp/marker kept; test ! -w /usr; test ! -e /etc/shadow; python3 -c 'import socket; assert not any(name != "lo" for _,name in socket.if_nameindex())'`);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /^65534\n65534\nCapEff:\s+0+\nCapBnd:\s+0+\nNoNewPrivs:\s+1/);
  const next = await run("test -f kept; test ! -e /tmp/marker");
  assert.equal(next.exitCode, 0, next.stderr);
});

test("a collaborator works in the parent's instance without inheriting its history or delegation", { skip: !enabled }, async context => {
  const root = await mkdtemp(path.join(tmpdir(), "oci-test-"));
  await chown(root, 65534, 65534);
  const workspace = await Workspace.open(root, { owner: { uid: 65534, gid: 65534 } });
  const executor = new OciExecutor();
  context.after(async () => {
    await executor.release(workspace);
    await rm(root, { recursive: true, force: true });
  });
  const model = new ScriptedModel([
    callTools(call("start", "run_command", { command: "echo from-parent > /tmp/shared" })),
    callTools(call("file", "write_file", { path: "ready", content: "ok" })),
    callTools(call("help", "delegate_task", { agent: "collaborator", task: "check the marker" })),
    callTools(call("read", "run_command", { command: "cat /tmp/shared" })), answer("finished"),
  ]);
  const child = new ScriptedModel([
    callTools(call("change", "run_command", { command: "grep -q ok ready && grep -q from-parent /tmp/shared && echo from-child > /tmp/shared" })), answer("done"),
  ]);
  const run = await startWorkspaceWorker({
    managed: { workspace, async dispose() {} }, executor, context: { workspace }, agent: new WorkspaceAgent({ executionProfile: "full" }),
    run: { input: "parent-only history", model, lightModel: child, policy: effectPolicy(["read", "write"]), limits: { maxToolCalls: 120 } },
  });
  for await (const event of run.events) void event;
  await run.finish(new AbortController().signal);
  assert.equal(child.requests.length, 2);
  assert.doesNotMatch(JSON.stringify(child.requests[0]!.messages), /parent-only history/);
  assert.ok(!child.requests[0]!.tools.some(tool => tool.name === "delegate_task"));
  assert.match(JSON.stringify(model.requests.at(-1)!.messages.at(-1)), /from-child/);
  const after = await executor.run(workspace, { argv: ["test", "!", "-e", "/tmp/shared"], cwd: root, timeoutMs: 5000, maxOutputBytes: 2048 }, new AbortController().signal);
  assert.equal(after.exitCode, 0, after.stderr);
});

test("mapped worker shares a private environment until release", { skip: !enabled }, async context => {
  const root = await mkdtemp(path.join(tmpdir(), "oci-test-"));
  await chown(root, 65534, 65534);
  const workspace = await Workspace.open(root, { owner: { uid: 65534, gid: 65534 } });
  const executor = new OciExecutor();
  context.after(async () => {
    await executor.release(workspace);
    await rm(root, { recursive: true, force: true });
  });
  const run = (script: string, timeoutMs = 5000) => executor.run(workspace, {
    argv: ["/bin/sh", "-ec", script], cwd: root, timeoutMs, maxOutputBytes: 2048,
  }, new AbortController().signal);
  const result = await run("id -u; cat /proc/self/uid_map; touch /tmp/marker; echo ok > sample; chmod 6040 sample; cat sample; test ! -w /usr");
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /^0\s+0\s+65534\s+1\s+ok/);
  assert.equal((await stat(path.join(root, "sample"))).uid, 65534);
  assert.equal((await run("test -e /tmp/marker")).exitCode, 0);
  const grouped = existsSync("/sys/fs/cgroup/cgroup.controllers") && (await run("cat /proc/self/cgroup")).stdout.includes("/exec-");
  const timed = await run("setsid sleep 60 </dev/null >/dev/null 2>&1 & echo $! > child.pid; wait", 500);
  assert.equal(timed.timedOut, true, timed.stderr);
  const check = grouped ? "test -e /tmp/marker; test ! -e /proc/$(cat child.pid)" : "test ! -e /tmp/marker";
  assert.equal((await run(`${check}; cat sample`)).stdout, "ok\n");
  await run("touch /tmp/marker");
  await assert.rejects(executor.run(workspace, {
    argv: ["sh", "-c", "while :; do :; done"], cwd: root, timeoutMs: 5000, maxOutputBytes: 2048,
  }, AbortSignal.timeout(150)), { name: "TimeoutError" });
  assert.equal((await run(check)).exitCode, 0);
});

test("Full without runc subgroups resets the instance on timeout but retains workspace files", { skip: !enabled }, async context => {
  const directory = await mkdtemp(path.join(tmpdir(), "oci-legacy-"));
  const binary = path.join(directory, "runc");
  const root = await mkdtemp(path.join(directory, "workspace-"));
  await writeFile(binary, '#!/bin/sh\nif [ "$1" = exec ] && [ "$2" = --help ]; then exit 0; fi\nexec /usr/bin/runc "$@"\n', { mode: 0o700 });
  await chown(root, 65534, 65534);
  const workspace = await Workspace.open(root, { owner: { uid: 65534, gid: 65534 } });
  const executor = new OciExecutor({ runcBinary: binary });
  context.after(async () => {
    await executor.release(workspace);
    await rm(directory, { recursive: true, force: true });
  });
  const run = (script: string, timeoutMs: number) => executor.run(workspace, {
    argv: ["sh", "-ec", script], cwd: root, timeoutMs, maxOutputBytes: 2048,
  }, new AbortController().signal);
  assert.equal((await run("touch kept /tmp/marker; sleep 30", 500)).timedOut, true);
  const after = await run("test -f kept; test ! -e /tmp/marker", 5000);
  assert.equal(after.exitCode, 0, after.stderr);
});

test("one proxy and loopback service per worker", { skip: !enabled }, async context => {
  const records: boolean[] = [];
  const proxy = new EgressProxy({ onRequest: record => records.push(record.allowed) });
  const executor = new OciExecutor({ egress: { socketPath: await proxy.start() } });
  const roots: Workspace[] = [];
  context.after(async () => {
    for (const workspace of roots) {
      await executor.release(workspace);
      await rm(workspace.root, { recursive: true, force: true });
    }
    await proxy.close();
  });
  async function worker() {
    const root = await mkdtemp(path.join(tmpdir(), "oci-test-"));
    await chown(root, 65534, 65534);
    const workspace = await Workspace.open(root, { owner: { uid: 65534, gid: 65534 } });
    roots.push(workspace);
    return (script: string, timeoutMs = 5000) => executor.run(workspace, { argv: ["python3", "-c", script], cwd: root, timeoutMs, maxOutputBytes: 2048 }, new AbortController().signal);
  }
  const first = await worker();
  const second = await worker();
  const server = `import socket,os
sock=socket.create_connection(('127.0.0.1',3128))
sock.sendall(b'CONNECT 127.0.0.1:22 HTTP/1.1\\r\\nHost: 127.0.0.1:22\\r\\n\\r\\n')
assert b'403' in sock.recv(1024)
sock.close()
listener=socket.create_server(('127.0.0.1',8080))
if not os.fork():
    os.dup2(os.open('/dev/null',os.O_WRONLY),1)
    os.dup2(1,2)
    client,_=listener.accept()
    client.sendall(b'worker')`;
  for (const run of [first, second]) {
    const started = await run(server);
    assert.equal(started.exitCode, 0, started.stderr);
  }
  assert.deepEqual(records, [false, false]);
  const membership = await first("print(open('/proc/self/cgroup').read())");
  if (membership.stdout.includes("/exec-")) {
    const timed = await first("import time; time.sleep(30)", 500);
    assert.equal(timed.timedOut, true, timed.stderr);
  }
  assert.equal((await first("import socket; print(socket.create_connection(('127.0.0.1',8080)).recv(6).decode())")).stdout, "worker\n");
});