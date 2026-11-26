import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { watch } from "node:fs";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { modelCredentials, parseHostConfig, readHostConfig } from "../node/config.ts";
import { parseRunRequest, startLocalRun } from "../node/run.ts";
import { parseArguments } from "../node/main.ts";
import { platformChecks } from "../node/platform.ts";
import { runStream, WorkspaceManager, type CommandExecutor, type ModelAdapter, type ModelRequest } from "../src/index.ts";

const model = { baseUrl: "https://example.test/v1/", model: "local-test-model" };

describe("standalone host configuration", () => {
  it("resolves paths relative to the config and starts offline", () => {
    const config = parseHostConfig({ model, dataDir: "state", skills: ["../skills"] }, "/home/agent/config");
    assert.equal(config.dataDir, "/home/agent/config/state");
    assert.deepEqual(config.skills, ["/home/agent/skills"]);
    assert.equal(config.network, false);
    assert.equal(config.model.api, "responses");
    assert.equal(config.model.baseUrl, "https://example.test/v1");
  });

  it("requires Linux state paths and rejects accidental or unsafe configuration", () => {
    for (const dataDir of ["C:\\agent\\state", "C:/agent/state", "\\\\wsl.localhost\\Ubuntu\\home\\agent", "/mnt/c/agent/state"]) {
      assert.throws(() => parseHostConfig({ model, dataDir }, "/home/agent"), /Linux|WSL2/);
    }
    for (const bad of [
      { model: { ...model, api: "other" } },
      { model: { ...model, apiKey: "must-not-be-in-config" } },
      { model: { ...model, baseUrl: "https://user:secret@example.test" } },
      { model: { ...model, baseUrl: "https://example.test?key=secret" } },
      { model: { ...model, apiKeyEnv: "not a variable" } },
      { model, network: "false" },
      { model, skills: "skills" },
      { model, unknown: true },
    ]) assert.throws(() => parseHostConfig(bad, "/home/agent"), TypeError);
  });

  it("resolves explicitly named secrets without copying unrelated environment variables", () => {
    const config = parseHostConfig({ model: { ...model, apiKeyEnv: "MODEL_KEY", headersEnv: { "Ocp-Apim-Subscription-Key": "MODEL_KEY" } } }, "/home/agent");
    assert.deepEqual(modelCredentials(config, { MODEL_KEY: "synthetic-key", OTHER_SECRET: "not-forwarded" }), {
      apiKey: "synthetic-key",
      headers: { "Ocp-Apim-Subscription-Key": "synthetic-key" },
    });
    assert.throws(() => modelCredentials(config, {}), /MODEL_KEY/);
    assert.throws(() => modelCredentials(config, { MODEL_KEY: "synthetic\r\nheader" }), /newline/);
  });

  it("does not echo invalid JSON containing secrets in an error", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "agent-loop-config-"));
    try {
      const file = path.join(directory, "config.json");
      await writeFile(file, '{"apiKey": "synthetic-secret", invalid}');
      await assert.rejects(readHostConfig(file), { message: "config must contain valid JSON" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("standalone runs", () => {
  it("rejects ambiguous requests and file paths before starting", () => {
    for (const bad of [null, [], { input: "" }, { input: "hello", sessionId: "" }, { input: "hello", files: "file" },
      { input: "hello", managerTaskId: "T-0001" }, { input: "hello", managerTaskId: "../tasks", managerRunId: "not a UUID" },
      ...["../escape", "/absolute", "sub/../escape", "sub\\escape"].map((target) => ({ input: "hello", files: [{ source: "/tmp/input", target }] })),
      { input: "hello", files: [{ source: "C:\\file.txt", target: "file.txt" }] }, { input: "hello", unknown: true }]) {
      assert.throws(() => parseRunRequest(bad), TypeError);
    }
  });

  it("streams tool execution, saves diagnostics and resumes an isolated session", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "agent-loop-local-"));
    const requests: ModelRequest[] = [];
    let executions = 0;
    const executor: CommandExecutor = {
      name: "synthetic",
      async run(workspace, request) {
        executions += 1;
        assert.equal(request.env, undefined);
        assert.equal(await readFile(path.join(workspace.root, "inputs", "sample.txt"), "utf8"), "synthetic input");
        await workspace.writeText(await workspace.resolve("output/result.txt"), "42");
        return { exitCode: 0, stdout: "42", stderr: "", timedOut: false, outputTruncated: false, durationMs: 1 };
      },
    };
    const fakeModel: ModelAdapter = {
      async generate(request) {
        requests.push(request);
        return requests.length === 1
          ? { content: "", toolCalls: [{ id: "command-1", name: "run_command", arguments: JSON.stringify({ command: "printf 42", cwd: "." }) }], finishReason: "tool_calls" }
          : { content: "done", toolCalls: [], finishReason: "stop" };
      },
    };
    try {
      const source = path.join(directory, "source.txt");
      await writeFile(source, "synthetic input");
      const config = parseHostConfig({ model: { ...model, apiKeyEnv: "MODEL_KEY" }, dataDir: "state" }, directory);
      const options = { signal: new AbortController().signal, env: { MODEL_KEY: "synthetic-secret" }, model: fakeModel, executor };
      const manager = { managerTaskId: "T-0001", managerRunId: "db355f84-092d-4ed8-b71a-c69e3bf24c60" };
      const run = await startLocalRun(config, parseRunRequest({ input: "first task", sessionId: "local-session", ...manager, files: [{ source, target: "sample.txt" }] }), options);
      const lines = [];
      for await (const line of runStream(run, run.runId)) lines.push(line);
      assert.equal(lines.at(-1)?.kind, "result");
      assert.ok(lines.some((line) => line.kind === "artifact" && line.content === "42"));
      assert.equal(executions, 1);
      assert.equal((await stat(run.traceFile)).mode & 0o777, 0o600);
      const trace = await readFile(run.traceFile, "utf8");
      const [requestRecord] = trace.split("\n").map((line) => line && JSON.parse(line));
      assert.equal(requestRecord.type, "request");
      assert.equal(requestRecord.managerTaskId, manager.managerTaskId);
      assert.equal(requestRecord.managerRunId, manager.managerRunId);
      assert.equal(requestRecord.input, "first task");
      assert.ok(!JSON.stringify(requests).includes(manager.managerRunId));
      assert.ok(trace.includes('"type":"tool_call"'));
      assert.ok(!trace.includes("synthetic-secret"));
      const observed = trace.trim().split("\n").map((line) => JSON.parse(line)).find((record) => record.type === "run_finished").observations;
      assert.equal(observed.usage.total.calls, 2);
      assert.equal(observed.usage.total.missingUsageCalls, 2);
      assert.equal(observed.usage.total.overallCacheHitRate, null);
      const result = lines.at(-1)!;
      assert.ok(result.kind === "result");
      assert.deepEqual(result.observations, observed);
      const next = await startLocalRun(config, parseRunRequest({ input: "second task", sessionId: "local-session" }), options);
      for await (const line of runStream(next, next.runId)) void line;
      assert.ok(!(await readFile(next.traceFile, "utf8")).includes('"managerTaskId"'));
      assert.equal(next.workspacePath, run.workspacePath);
      assert.ok(requests.at(-1)!.messages.some((message) => message.role === "user" && message.content === "first task"));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("releases a session lock after input preparation fails", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "agent-loop-local-fail-"));
    try {
      const config = parseHostConfig({ model, dataDir: "state" }, directory);
      const request = parseRunRequest({ input: "test", sessionId: "retry", files: [{ source: path.join(directory, "missing.txt"), target: "missing.txt" }] });
      await assert.rejects(startLocalRun(config, request, { signal: new AbortController().signal, env: {} }), /ENOENT/);
      const managed = await new WorkspaceManager({ root: path.join(config.dataDir, "workspaces") }).openPersistent("retry");
      await managed.dispose();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("WSL2 entry and preflight", () => {
  it("reads host and manager usage observations without credentials or sandbox preflight", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "agent-observe-cli-"));
    try {
      const config = path.join(directory, "config.json");
      await writeFile(config, JSON.stringify({ model: { ...model, apiKeyEnv: "UNAVAILABLE_TEST_KEY" }, dataDir: "state" }));
      for (const [index, subdir] of ["runs", "manager/cycles"].entries()) {
        const target = path.join(directory, "state", subdir);
        await mkdir(target, { recursive: true });
        const records = [
          { type: "run_started", runId: `r${index}`, agentId: index ? "manager" : "workspace" },
          { type: "model_call", runId: `r${index}`, at: "2026-11-19T00:00:00Z", model: "local", purpose: "turn", usage: { inputTokens: 100, outputTokens: 10, cachedInputTokens: 90 } },
        ];
        await writeFile(path.join(target, "trace.jsonl"), records.map((record) => JSON.stringify(record)).join("\n"));
      }
      const entry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../node/main.ts");
      const result = spawnSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", entry, "observe", "--config", config, "--since", "2026-11-19"], { cwd: directory, env: { NODE_ENV: "test" }, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.equal(report.files, 2);
      assert.equal(report.total.calls, 2);
      assert.equal(report.total.overallCacheHitRate, 0.9);
      assert.deepEqual(report.groups.map((group: { agent: string }) => group.agent), ["workspace", "manager"]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  const linux = { platform: "linux", release: "6.8.0-generic", node: "22.6.0", uid: 0 };

  it("accepts native Linux or WSL2, but never WSL1 or Windows Node", () => {
    assert.ok(platformChecks(linux, false).every((check) => check.ok));
    assert.ok(platformChecks({ ...linux, release: "5.15.167.4-microsoft-standard-WSL2" }, true).every((check) => check.ok));
    for (const host of [{ ...linux, platform: "win32" }, { ...linux, release: "4.4.0-19041-Microsoft" }, { ...linux, node: "22.5.0" }, { ...linux, uid: 1000 }]) {
      assert.ok(platformChecks(host, false).some((check) => !check.ok));
    }
    assert.ok(platformChecks(linux, true).some((check) => !check.ok));
  });

  it("parses explicit commands without shell interpolation or silently ignored options", () => {
    assert.deepEqual(parseArguments(["run", "--config", "/home/me/a config.json", "--request", "/home/me/task.json", "--wsl2"]), {
      command: "run", config: "/home/me/a config.json", request: "/home/me/task.json", wsl2: true,
    });
    assert.equal(parseArguments(["--help"]).command, "help");
    for (const args of [["other"], ["run"], ["doctor", "--request", "task.json"], ["doctor", "--config"], ["doctor", "--wsl2", "--wsl2"], ["doctor", "--config", "a", "--config", "b"]]) {
      assert.throws(() => parseArguments(args), TypeError);
    }
  });
});

const sandboxReady = process.getuid?.() === 0 && spawnSync("/usr/bin/systemctl", ["show", "--property=Version", "--value"], { encoding: "utf8" }).status === 0
  && spawnSync("/usr/bin/bwrap", ["--version"]).status === 0;

describe("standalone CLI integration", { skip: sandboxReady ? false : "requires Linux root, systemd and bubblewrap" }, () => {
  it("runs a streamed local model through the real sandbox without disclosing credentials", { timeout: 20_000 }, async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "agent-loop-cli-"));
    let calls = 0;
    const server = createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      calls += 1;
      assert.equal(request.url, "/v1/chat/completions");
      assert.equal(request.headers.authorization, "Bearer synthetic-cli-key");
      assert.ok(!JSON.stringify(body).includes("synthetic-cli-key"));
      let delta;
      if (calls === 1) {
        delta = { tool_calls: [{ index: 0, id: "local-command", type: "function", function: { name: "run_command", arguments: JSON.stringify({
          command: 'mkdir -p output; printf "answer=42 uid=%s key=%s" "$(id -u)" "${LOCAL_MODEL_KEY-unset}" > output/answer.txt; cat inputs/sample.txt; cat output/answer.txt',
        }) } }] };
      } else {
        const output = body.messages.findLast((message: { role: string }) => message.role === "tool").content;
        assert.match(output, /synthetic input/);
        assert.match(output, /answer=42 uid=65534 key=unset/);
        delta = { content: "verified local result" };
      }
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: calls === 1 ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address() as { port: number };
      const configFile = path.join(directory, "config.json");
      const requestFile = path.join(directory, "request.json");
      const source = path.join(directory, "source.txt");
      await writeFile(source, "synthetic input");
      await writeFile(configFile, JSON.stringify({ model: { api: "chat", baseUrl: `http://127.0.0.1:${address.port}/v1`, model: "synthetic", apiKeyEnv: "LOCAL_MODEL_KEY" }, dataDir: "state" }));
      await writeFile(requestFile, JSON.stringify({ input: "test local execution", files: [{ source, target: "sample.txt" }] }));
      const completed = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
        execFile(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", fileURLToPath(new URL("../node/main.ts", import.meta.url)), "run", "--config", configFile, "--request", requestFile], {
          env: { NODE_ENV: "test", PATH: "/usr/local/bin:/usr/bin:/bin", LOCAL_MODEL_KEY: "synthetic-cli-key" }, timeout: 15_000,
        }, (error, stdout, stderr) => error ? reject(new Error(`${error.message}\n${stdout}\n${stderr}`)) : resolve({ stdout, stderr }));
      });
      const lines = completed.stdout.trim().split("\n").map((line) => JSON.parse(line));
      assert.equal(lines.at(-1).status, "completed");
      assert.equal(lines.at(-1).finalText, "verified local result");
      assert.ok(lines.some((line) => line.kind === "artifact" && line.content === "answer=42 uid=65534 key=unset"));
      assert.ok(completed.stderr.includes("trace="));
      assert.ok(!completed.stdout.includes("synthetic-cli-key"));
      assert.equal(calls, 2);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("handles SIGTERM by cancelling the whole sandbox before releasing the session", { timeout: 20_000 }, async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "agent-loop-cli-cancel-"));
    const workspacePath = path.join(directory, "state", "workspaces", "persistent", WorkspaceManager.persistentId("cancel"));
    let watcher: ReturnType<typeof watch> | undefined;
    let cancel: () => void = () => {};
    const server = createServer(async (request, response) => {
      for await (const chunk of request) void chunk;
      watcher = watch(workspacePath, (_event, file) => {
        if (file !== "running") return;
        watcher?.close();
        cancel();
      });
      const delta = { tool_calls: [{ index: 0, id: "waiting-command", type: "function", function: { name: "run_command", arguments: JSON.stringify({
        command: "python3 -c 'import os,signal; os.setsid(); open(\"running\", \"w\").close(); signal.pause()' & wait",
      }) } }] };
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    let child: ReturnType<typeof spawn> | undefined;
    try {
      const configFile = path.join(directory, "config.json");
      const requestFile = path.join(directory, "request.json");
      await writeFile(configFile, JSON.stringify({ model: { api: "chat", baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, model: "synthetic" }, dataDir: "state" }));
      await writeFile(requestFile, JSON.stringify({ input: "wait for cancellation", sessionId: "cancel" }));
      child = spawn(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", fileURLToPath(new URL("../node/main.ts", import.meta.url)), "run", "--config", configFile, "--request", requestFile], {
        env: { NODE_ENV: "test", PATH: "/usr/local/bin:/usr/bin:/bin" }, stdio: ["ignore", "pipe", "pipe"],
      });
      cancel = () => { child!.kill("SIGTERM"); };
      let stdout = "";
      let stderr = "";
      child.stdout!.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
      child.stderr!.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
      const [code] = await once(child, "close");
      assert.equal(code, 130, `${stdout}\n${stderr}`);
      const lines = stdout.trim().split("\n").map((line) => JSON.parse(line));
      assert.equal(lines.at(-1).status, "cancelled");
      const scopes = spawnSync("/usr/bin/systemctl", ["list-units", "--type=scope", "--plain", "--no-legend", `agent-loop-bwrap-p${child.pid}-*`], { encoding: "utf8" });
      assert.equal(scopes.stdout.trim(), "");
      const managed = await new WorkspaceManager({ root: path.join(directory, "state", "workspaces") }).openPersistent("cancel");
      await managed.dispose();
    } finally {
      child?.kill("SIGKILL");
      watcher?.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  });
});