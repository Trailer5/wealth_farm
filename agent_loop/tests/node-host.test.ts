import assert from "node:assert/strict";
import childProcess, { execFile, spawn, spawnSync, type SpawnOptions } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { watch, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { inspectUpgradeLayout, modelCredentials, parseHostConfig, readHostConfig, sandboxOptions } from "../node/config.ts";
import { localRunBehavior, parseRunRequest, snapshotOptions, startLocalRun } from "../node/run.ts";
import { parseArguments } from "../node/main.ts";
import { platformChecks } from "../node/platform.ts";
import { runSupervised } from "../src/executors/executor.ts";
import { DELIVERY_DELTA_ARGS, hostGit } from "../src/repo/git.ts";
import { DEFAULT_CONTEXT_BUDGET, importAgentBranch, runStream, WORKER_ARTIFACT_DIRECTORY_ENV, WorkspaceManager, type CommandExecutor, type ModelAdapter, type ModelRequest } from "../src/index.ts";

const model = { baseUrl: "https://example.test/v1/", model: "local-test-model" };

describe("standalone host configuration", () => {
  it("resolves paths relative to the config and starts offline", () => {
    const config = parseHostConfig({ model, dataDir: "state", skills: ["../skills"] }, "/home/agent/config");
    assert.equal(config.dataDir, "/home/agent/config/state");
    assert.deepEqual(config.skills, ["/home/agent/skills"]);
    assert.equal(config.network, false);
    assert.equal(config.model.api, "responses");
    assert.equal(config.model.baseUrl, "https://example.test/v1");
    assert.deepEqual(localRunBehavior(config), { contextBudget: DEFAULT_CONTEXT_BUDGET, answerOnLimit: true });
  });

  it("validates context overrides and resolves the light model's own credentials", () => {
    const contextBudget = { maxChars: 4_000, keepRecentToolResults: 2 };
    const config = parseHostConfig({
      model: { ...model, apiKeyEnv: "MAIN_KEY" }, contextBudget,
      lightModel: { ...model, api: "chat", model: "light", apiKeyEnv: "LIGHT_KEY", headersEnv: { "x-fixture": "LIGHT_HEADER" } },
    }, "/home/agent");
    assert.deepEqual(localRunBehavior(config).contextBudget, contextBudget);
    assert.equal(localRunBehavior(parseHostConfig({ model, contextBudget: null }, "/home/agent")).contextBudget, undefined);
    assert.throws(() => parseHostConfig({ model, contextBudget: { maxChars: 0 } }, "/home/agent"), /maxChars/);
    const env = { MAIN_KEY: "main-fixture", LIGHT_KEY: "light-fixture", LIGHT_HEADER: "header-fixture" };
    assert.deepEqual(modelCredentials(config, env), { apiKey: "main-fixture", headers: {} });
    assert.deepEqual(modelCredentials(config, env, config.lightModel!), { apiKey: "light-fixture", headers: { "x-fixture": "header-fixture" } });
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
      { model: { ...model, maxRetries: -1 } },
      { model, sandbox: { uid: 0 } },
      { model, egress: { allow: ["localhost:80"] } },
      { model, skills: "skills" },
      { model, unknown: true },
    ]) assert.throws(() => parseHostConfig(bad, "/home/agent"), TypeError);
  });

  it("configures the Reporter with its own model and credentials", () => {
    const config = parseHostConfig({ model, reporterModel: { ...model, model: "reporter", apiKeyEnv: "REPORTER_KEY" } }, "/home/agent");
    assert.equal(config.reporterModel?.model, "reporter");
    assert.equal(modelCredentials(config, { REPORTER_KEY: "reporter-fixture" }, config.reporterModel).apiKey, "reporter-fixture");
  });

  it("preserves default sandbox and snapshot restrictions with partial overrides", () => {
    const config = parseHostConfig({ model, sandbox: { gid: 65533, bwrapBinary: "bin/bwrap", memoryMb: 512 },
      repository: { path: "repo", maxFileBytes: 120, identity: { name: "Fixture", email: "fixture@example.test" } },
    }, "/home/agent");
    const sandbox = sandboxOptions(config);
    assert.deepEqual(sandbox.user, { uid: 65534, gid: 65533 });
    assert.equal(sandbox.bwrapBinary, "/home/agent/bin/bwrap");
    assert.equal(sandbox.systemctlBinary, "/usr/bin/systemctl");
    assert.equal(sandbox.memoryMb, 512);
    const snapshot = snapshotOptions(config.repository!, sandbox.user);
    assert.equal(snapshot.maxFileBytes, 120);
    assert.equal(snapshot.identity?.name, "Fixture");
    assert.ok(snapshot.exclude?.some((pattern) => pattern.test(".env.local")));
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

  it("flags configuration and state inside a replaceable directory without moving data", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "agent-loop-layout-"));
    try {
      const runtime = path.join(directory, "agent_loop");
      await mkdir(path.join(runtime, "skills"), { recursive: true });
      const internal = path.join(runtime, "config.json");
      await writeFile(internal, JSON.stringify({ model }));
      assert.deepEqual((await inspectUpgradeLayout(internal, runtime)).issues.map((issue) => issue.field), ["config", "dataDir"]);
      const external = path.join(directory, "host.json");
      const link = path.join(directory, "state-link");
      await symlink(runtime, link);
      await writeFile(external, JSON.stringify({ model, dataDir: "state-link/missing", repository: { path: "agent_loop/project" }, skills: ["agent_loop/skills", "agent_loop/custom"] }));
      assert.deepEqual((await inspectUpgradeLayout(external, runtime)).issues.map((issue) => issue.field), ["dataDir", "skills", "repository.path"]);
      await assert.rejects(stat(path.join(runtime, "missing")), { code: "ENOENT" });
      await writeFile(external, JSON.stringify({ model, dataDir: "state", skills: ["agent_loop/skills"] }));
      assert.equal((await inspectUpgradeLayout(external, runtime)).ok, true);
      await writeFile(external, JSON.stringify({ model, sandbox: { bwrapBinary: "agent_loop/custom-bwrap" } }));
      assert.deepEqual((await inspectUpgradeLayout(external, runtime)).issues.map((issue) => issue.field), ["sandbox.bwrapBinary"]);
      await assert.rejects(stat(path.join(directory, "state")), { code: "ENOENT" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("standalone runs", () => {
  it("rejects ambiguous requests and file paths before starting", () => {
    for (const bad of [null, [], { input: "" }, { input: "hello", sessionId: "" }, { input: "hello", files: "file" },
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
      const run = await startLocalRun(config, parseRunRequest({ input: "first task", sessionId: "local-session", files: [{ source, target: "sample.txt" }] }), options);
      const lines = [];
      for await (const line of runStream(run, run.runId)) lines.push(line);
      assert.equal(lines.at(-1)?.kind, "result");
      assert.ok(lines.some((line) => line.kind === "artifact" && line.content === "42"));
      assert.equal(executions, 1);
      assert.equal((await stat(run.traceFile)).mode & 0o777, 0o600);
      const trace = await readFile(run.traceFile, "utf8");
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
      assert.equal(next.workspacePath, run.workspacePath);
      assert.ok(requests.at(-1)!.messages.some((message) => message.role === "user" && message.content === "first task"));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("retains oversized Manager worker artifacts in the granted directory, not in the temporary workspace", async (testContext) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agent-loop-retained-"));
    testContext.after(() => rm(root, { force: true, recursive: true }));
    const artifactDirectory = path.join(root, "artifacts");
    const content = "checked output\n".repeat(25_000) + "last line\n";
    const config = parseHostConfig({ model, dataDir: "state" }, root);
    let turns = 0;
    const run = await startLocalRun(config, parseRunRequest({ input: "write evidence", managerTaskId: "T-0001" }), {
      signal: AbortSignal.timeout(5_000), env: { [WORKER_ARTIFACT_DIRECTORY_ENV]: artifactDirectory },
      model: {
        async generate() {
          return ++turns === 1
            ? { content: "", toolCalls: [{ id: "command-1", name: "run_command", arguments: '{"command":"write fixture"}' }], finishReason: "tool_calls" }
            : { content: "done", toolCalls: [], finishReason: "stop" };
        },
      },
      executor: {
        name: "fixture",
        async run(workspace, request) {
          assert.equal(request.env, undefined);
          await workspace.writeText(await workspace.resolve("output/result.txt"), content);
          return { exitCode: 0, stdout: "written", stderr: "", durationMs: 1, timedOut: false, outputTruncated: false };
        },
      },
    });
    const lines = [];
    for await (const line of runStream(run, run.runId)) lines.push(line);
    assert.ok(lines.some((line) => line.kind === "result" && line.status === "completed"));
    const artifact = lines.find((line) => line.kind === "artifact");
    assert.ok(artifact?.truncated && artifact.storedFile && artifact.content.length < content.length);
    assert.equal(await readFile(path.join(artifactDirectory, artifact.storedFile), "utf8"), content);
    await assert.rejects(stat(run.workspacePath), { code: "ENOENT" });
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

  for (const phase of ["before delivery", "during diff", "during patch export"] as const) {
    it(`cancels standalone developer Git delivery ${phase} and releases the session`, async () => {
      const directory = await mkdtemp(path.join(os.tmpdir(), "agent-loop-delivery-cancel-"));
      try {
        const repo = path.join(directory, "repo");
        await mkdir(repo);
        const git = (...args: string[]) => {
          const output = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
          assert.equal(output.status, 0, output.stderr);
          return output.stdout.trim();
        };
        git("init", "-q");
        await writeFile(path.join(repo, "readme.txt"), "original\n");
        git("add", "readme.txt");
        git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-qm", "Initial");
        const controller = new AbortController();
        const cancelAt = phase === "before delivery" ? 0 : phase === "during diff" ? 1 : 2;
        let commands = 0;
        let cancelledCollection = false;
        const executor: CommandExecutor = {
          name: "synthetic",
          async run(_workspace, _request, signal) {
            const step = commands++;
            if (step === cancelAt && step !== 0) {
              controller.abort();
              cancelledCollection = signal.aborted;
            }
            const stdout = step === 0 ? "a".repeat(40) : step === 1 ? "readme changed\n=====PATCH=====\nsynthetic patch\n" : "1\n=====SERIES=====\nsynthetic series\n";
            return { exitCode: 0, stdout, stderr: "", timedOut: false, outputTruncated: false, durationMs: 1 };
          },
        };
        const fakeModel: ModelAdapter = {
          async generate() {
            if (cancelAt === 0) controller.abort();
            return { content: "expected model answer", toolCalls: [], finishReason: "stop" };
          },
        };
        const config = parseHostConfig({ model, dataDir: "state", repository: { path: repo } }, directory);
        const run = await startLocalRun(config, parseRunRequest({ agent: "developer", input: "test", sessionId: "continued" }), {
          signal: controller.signal, env: {}, model: fakeModel, executor,
        });
        const lines = [];
        for await (const line of runStream(run, run.runId)) lines.push(line);
        const managed = await new WorkspaceManager({ root: path.join(config.dataDir, "workspaces") }).openPersistent("developer:continued");
        try {
          assert.equal(managed.workspace.root, run.workspacePath);
          assert.equal(commands, cancelAt + 1, "no new collection command after cancellation");
          assert.equal(cancelledCollection, cancelAt !== 0, "host cancellation reaches an in-progress Git command");
          assert.equal(lines.find((line) => line.kind === "artifact" && line.name === "changes.patch"), undefined);
          const result = lines.at(-1);
          assert.ok(result?.kind === "result");
          assert.equal(result.status, "cancelled");
          assert.equal(git("branch", "--list", "agent/*"), "");
          assert.equal(git("status", "--porcelain"), "");
        } finally {
          await managed.dispose();
        }
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
  }

  for (const scenario of ["linear", "merge", "mismatch"] as const) it({
    linear: "imports a complete binary series larger than 2 MiB with more than 50 commits",
    merge: "imports edits introduced in a merge commit without dropping them",
    mismatch: "refuses to publish a valid series whose delta does not match the workspace",
  }[scenario], async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "agent-loop-large-delivery-"));
    try {
      const repo = path.join(directory, "repo");
      await mkdir(repo);
      const git = (cwd: string, ...args: string[]) => {
        const output = spawnSync("git", ["-c", `safe.directory=${cwd}`, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
        assert.equal(output.status, 0, output.stderr);
        return output.stdout.trim();
      };
      git(repo, "init", "-q", ...(scenario === "merge" ? ["--object-format=sha256"] : []));
      await writeFile(path.join(repo, "readme.txt"), "baseline\n");
      if (scenario === "merge") await writeFile(path.join(repo, ".env"), "excluded fixture\n");
      git(repo, "add", ".");
      git(repo, "commit", "-qm", "Initial");
      const base = git(repo, "rev-parse", "HEAD");
      const worktrees = git(repo, "worktree", "list", "--porcelain");
      let sandboxTree = "";
      let exportedBytes = 0;
      const executor: CommandExecutor = {
        name: "isolated fixture",
        async run(workspace, request, signal) {
          const sandbox = path.join(workspace.root, "repo");
          const result = await runSupervised({
            binary: request.argv[0]!,
            args: ["-c", `export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0='${sandbox}'\n${request.argv[2]!.replaceAll("/workspace/repo", sandbox)}`],
            timeoutMs: request.timeoutMs, maxOutputBytes: request.maxOutputBytes, stdoutFd: request.stdoutFd,
            stop: async () => undefined, unavailableMessage: "fixture unavailable",
          }, signal);
          if (request.stdoutFd !== undefined) {
            sandboxTree = git(sandbox, "rev-parse", "HEAD^{tree}");
            exportedBytes = (await stat(`/proc/self/fd/${request.stdoutFd}`)).size;
            if (scenario === "mismatch") return { ...result, stderr: result.stderr.replace(/Agent-Delta: [0-9a-f]+/, `Agent-Delta: ${"0".repeat(64)}`) };
          }
          return result;
        },
      };
      const config = parseHostConfig({ model, dataDir: "state", repository: { path: repo } }, directory);
      const fakeModel: ModelAdapter = {
        async generate() {
          const sandbox = path.join(run.workspacePath!, "repo");
          if (scenario === "merge") {
            git(sandbox, "branch", "fixture-base");
            git(sandbox, "switch", "-qc", "side");
            await writeFile(path.join(sandbox, "source.txt"), "side branch\n");
            git(sandbox, "add", "source.txt");
            git(sandbox, "commit", "-qm", "Side change");
            git(sandbox, "switch", "-q", "fixture-base");
            git(sandbox, "merge", "--no-ff", "--no-commit", "side");
            await writeFile(path.join(sandbox, "merge-only.txt"), "added during the merge\n");
            git(sandbox, "add", "merge-only.txt");
            git(sandbox, "commit", "-qm", "Merge changes");
          } else if (scenario === "linear") {
            await writeFile(path.join(sandbox, "blob.bin"), randomBytes(3 * 1024 * 1024));
            git(sandbox, "add", "blob.bin");
            git(sandbox, "commit", "-qm", "Binary payload");
            for (let index = 1; index <= 51; index += 1) {
              await writeFile(path.join(sandbox, "readme.txt"), `change ${index}\n`);
              git(sandbox, "commit", "-qam", `Change ${index}`);
            }
          } else {
            await writeFile(path.join(sandbox, "readme.txt"), "valid patch\n");
            git(sandbox, "commit", "-qam", "Change readme");
          }
          return { content: "large delivery complete", toolCalls: [], finishReason: "stop" };
        },
      };
      const run = await startLocalRun(config, parseRunRequest({ agent: "developer", input: "test" }), { signal: new AbortController().signal, env: {}, model: fakeModel, executor });
      const lines = [];
      for await (const line of runStream(run, run.runId)) lines.push(line);
      const patch = lines.find((line) => line.kind === "artifact" && line.name === "changes.patch");
      assert.ok(patch?.kind === "artifact");
      const branch = /^Local branch (agent\/\S+) /.exec(patch.summary)?.[1];
      if (scenario === "mismatch") {
        assert.equal(branch, undefined);
        assert.match(patch.summary, /imported changes do not match/);
        assert.equal(git(repo, "branch", "--list", "agent/*"), "");
        const result = lines.at(-1);
        assert.ok(result?.kind === "result");
        assert.equal(result.status, "artifact_error");
        assert.equal(result.finalText, "large delivery complete");
      } else {
        assert.ok(branch, patch.summary);
        assert.equal(git(repo, "rev-list", "--count", `${base}..${branch}`), scenario === "merge" ? "1" : "52");
        if (scenario === "merge") {
          assert.equal(git(repo, "show", `${branch}:merge-only.txt`), "added during the merge");
          assert.equal(git(repo, "show", `${branch}:.env`), "excluded fixture");
        } else {
          assert.ok(exportedBytes > 2 * 1024 * 1024);
          assert.equal(git(repo, "rev-parse", `${branch}^{tree}`), sandboxTree);
        }
      }
      assert.equal(git(repo, "rev-parse", "HEAD"), base);
      assert.equal(git(repo, "worktree", "list", "--porcelain"), worktrees);
      assert.equal(git(repo, "status", "--porcelain"), "");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("leaves no patch spool after the exporting worker is killed", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "agent-loop-killed-spool-"));
    const module = new URL("../src/repo/snapshot.ts", import.meta.url).href;
    const child = spawn(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--input-type=module", "-e", `
      import { writeSync } from 'node:fs';
      import { collectChanges } from ${JSON.stringify(module)};
      await collectChanges({ workspace: { root: '.' }, baselineCommit: 'a'.repeat(40) }, { async run(_workspace, request) {
        if (request.stdoutFd === undefined) return { exitCode: 0, stdout: 'stat\\n=====PATCH=====\\npatch', stderr: '', outputTruncated: false };
        writeSync(request.stdoutFd, Buffer.alloc(3 * 1024 * 1024, 97));
        console.log('exporting');
        await new Promise(resolve => setTimeout(resolve, 10_000));
      } }, new AbortController().signal);
    `], { env: { ...process.env, TMPDIR: directory }, stdio: ["ignore", "pipe", "ignore"] });
    const closed = once(child, "close");
    const lines = createInterface({ input: child.stdout });
    try {
      assert.deepEqual(await once(lines, "line", { signal: AbortSignal.timeout(5_000) }), ["exporting"]);
      assert.ok(child.kill("SIGKILL"));
      assert.deepEqual(await closed, [null, "SIGKILL"]);
      assert.deepEqual(await readdir(directory), []);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed;
      lines.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  for (const existing of [false, true]) {
    it(`cancels standalone developer Git delivery before ${existing ? "updating" : "creating"} a branch`, async (test) => {
      const directory = await mkdtemp(path.join(os.tmpdir(), "agent-loop-import-cancel-"));
      try {
        const repo = path.join(directory, "repo");
        await mkdir(repo);
        const git = (...args: string[]) => {
          const output = spawnSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8" });
          assert.equal(output.status, 0, output.stderr);
          return output.stdout.trim();
        };
        git("init", "-q");
        git("commit", "-qm", "Initial", "--allow-empty");
        const baseCommit = git("rev-parse", "HEAD");
        git("switch", "-qc", "fixture-series");
        await writeFile(path.join(repo, "readme.txt"), "changed\n");
        git("add", "readme.txt");
        git("commit", "-qm", "Change readme");
        const series = git("format-patch", "--stdout", `${baseCommit}..HEAD`);
        const deltaSha256 = createHash("sha256").update(await hostGit(repo, ["-c", "core.quotePath=true", ...DELIVERY_DELTA_ARGS, baseCommit, "HEAD"])).digest("hex");
        git("switch", "-q", "-");
        if (existing) assert.ok(await importAgentBranch({ projectRoot: repo, baseCommit, series, runId: "seed", sessionId: "continued" }));
        const refs = () => git("for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/agent/");
        const initialRefs = refs();
        const initialWorktrees = git("worktree", "list", "--porcelain");
        const controller = new AbortController();
        const spawnGit = childProcess.spawn;
        test.mock.method(childProcess, "spawn", (command: string, args: readonly string[], options: SpawnOptions) => {
          const child = spawnGit(command, args, options);
          if (command === "git" && args.includes("commit-tree")) {
            child.once("close", (code) => { if (code === 0) controller.abort(); });
          }
          return child;
        });
        syncBuiltinESMExports();
        let commands = 0;
        const executor: CommandExecutor = {
          name: "synthetic",
          async run(_workspace, request) {
            const stdout = [baseCommit, "readme changed\n=====PATCH=====\nsynthetic patch\n", ""][commands++];
            assert.notEqual(stdout, undefined);
            if (request.stdoutFd !== undefined) writeFileSync(request.stdoutFd, series);
            return { exitCode: 0, stdout, stderr: request.stdoutFd === undefined ? "" : `Agent-Delta: ${deltaSha256}\n1\n`, timedOut: false, outputTruncated: false, durationMs: 1 };
          },
        };
        const fakeModel: ModelAdapter = {
          async generate() { return { content: "expected model answer", toolCalls: [], finishReason: "stop" }; },
        };
        const config = parseHostConfig({ model, dataDir: "state", repository: { path: repo } }, directory);
        const run = await startLocalRun(config, parseRunRequest({ agent: "developer", input: "test", sessionId: "continued" }), {
          signal: controller.signal, env: {}, model: fakeModel, executor,
        });
        const lines = [];
        for await (const line of runStream(run, run.runId)) lines.push(line);
        const managed = await new WorkspaceManager({ root: path.join(config.dataDir, "workspaces") }).openPersistent("developer:continued");
        await managed.dispose();
        assert.ok(controller.signal.aborted, "cancellation fired after preparing the imported commit");
        const result = lines.at(-1);
        assert.ok(result?.kind === "result");
        assert.equal(result.status, "cancelled");
        assert.deepEqual({ refs: refs(), hasPatch: lines.some((line) => line.kind === "artifact" && line.name === "changes.patch") }, { refs: initialRefs, hasPatch: false });
        assert.equal(git("worktree", "list", "--porcelain"), initialWorktrees);
        assert.equal(git("status", "--porcelain"), "");
      } finally {
        test.mock.restoreAll();
        syncBuiltinESMExports();
        await rm(directory, { recursive: true, force: true });
      }
    });
  }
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
      assert.equal(body.max_tokens, 128);
      assert.ok(!JSON.stringify(body).includes("synthetic-cli-key"));
      let delta;
      if (calls === 1) {
        delta = { tool_calls: [{ index: 0, id: "local-command", type: "function", function: { name: "run_command", arguments: JSON.stringify({
          command: 'mkdir -p output; printf "answer=42 uid=%s gid=%s key=%s" "$(id -u)" "$(id -g)" "${LOCAL_MODEL_KEY-unset}" > output/answer.txt; cat inputs/sample.txt; cat output/answer.txt',
        }) } }] };
      } else {
        const output = body.messages.findLast((message: { role: string }) => message.role === "tool").content;
        assert.match(output, /synthetic input/);
        assert.match(output, /answer=42 uid=65532 gid=65533 key=unset/);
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
      await writeFile(configFile, JSON.stringify({
        model: { api: "chat", baseUrl: `http://127.0.0.1:${address.port}/v1`, model: "synthetic", apiKeyEnv: "LOCAL_MODEL_KEY", maxOutputTokens: 128, requestTimeoutMs: 2000, maxRetries: 0 },
        dataDir: "state", sandbox: { uid: 65532, gid: 65533, bwrapBinary: "/usr/bin/bwrap" },
      }));
      await writeFile(requestFile, JSON.stringify({ input: "test local execution", files: [{ source, target: "sample.txt" }] }));
      const cli = (...args: string[]) => new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
        execFile(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", fileURLToPath(new URL("../node/main.ts", import.meta.url)), ...args], {
          env: { NODE_ENV: "test", PATH: "/usr/local/bin:/usr/bin:/bin", LOCAL_MODEL_KEY: "synthetic-cli-key" }, timeout: 15_000,
        }, (error, stdout, stderr) => error ? reject(new Error(`${error.message}\n${stdout}\n${stderr}`)) : resolve({ stdout, stderr }));
      });
      const diagnosis = await cli("doctor", "--config", configFile);
      assert.match(diagnosis.stdout, /unprivileged, writable workspace/);
      const completed = await cli("run", "--config", configFile, "--request", requestFile);
      const lines = completed.stdout.trim().split("\n").map((line) => JSON.parse(line));
      assert.equal(lines.at(-1).status, "completed");
      assert.equal(lines.at(-1).finalText, "verified local result");
      assert.ok(lines.some((line) => line.kind === "artifact" && line.content === "answer=42 uid=65532 gid=65533 key=unset"));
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
      const trace = (await readFile(path.join(directory, "state", "runs", `${lines[0].runId}.jsonl`), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
      assert.equal(trace[0].origin, "cli");
      assert.equal(trace.at(-1).type, "run_terminal");
      assert.equal(trace.at(-1).status, "cancelled");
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