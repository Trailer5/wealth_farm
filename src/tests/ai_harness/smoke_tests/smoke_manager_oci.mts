import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { runStream } from "../../../../agent_loop/src/index.ts";
import { parseHostConfig } from "../../../ai_harness/manager/runtime/config.ts";
import { parseRunRequest, startLocalRun } from "../../../ai_harness/manager/runtime/run.ts";
import { WORKER_PYTHON_DIRECTORY } from "../../../ai_harness/manager/runtime/work-program.ts";

const project = path.resolve(import.meta.dirname, "../../../..");
const python = path.join(project, ".venv");

test("Manager runs Python research in Light and development in Full", {
  skip: process.getuid?.() !== 0 || !existsSync("/usr/bin/runc") || !existsSync(`${python}/bin/python`),
}, async context => {
  const previous = process.umask(0o066);
  context.after(() => { process.umask(previous); });
  const root = await mkdtemp(path.join(project, "temp/manager-oci-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  for (const research of [true, false]) {
    const config = parseHostConfig({
      dataDir: "state", model: { model: "fixture", baseUrl: "http://127.0.0.1:1/v1" }, network: false,
      repository: { path: project, dependencies: research ? [{ source: python, target: WORKER_PYTHON_DIRECTORY }] : [] },
      manager: { workProgram: true },
    }, root);
    const request = parseRunRequest({ input: "Verify sandbox isolation.", agent: "developer",
      managerTaskId: "T-0001", managerRunId: "00000000-0000-0000-0000-000000000001" });
    const commands = [
      "test -f /workspace/repo/README.md && touch /tmp/marker /workspace/marker && echo created-ok",
      "test -f /workspace/marker && test ! -e /etc/shadow && " + (research
        ? `test ! -e /tmp/marker && test ! -w ${WORKER_PYTHON_DIRECTORY} && python -c 'import multiprocessing, os, sys, matplotlib; assert os.getuid() != 0 and sys.prefix == "${WORKER_PYTHON_DIRECTORY}"; multiprocessing.Lock()'`
        : 'test -f /tmp/marker && test "$(id -u)" = 0') + " && echo isolation-ok",
    ];
    const replies = new Map<string, string>();
    const run = await startLocalRun({ ...config, repository: { ...config.repository!, exclude: [/^(?!README\.md$)/] } }, request, {
      signal: AbortSignal.timeout(60_000), env: {}, model: { async generate(input) {
        for (const message of input.messages) {
          if (message.role === "tool") replies.set(message.toolCallId, message.content);
        }
        const command = commands.shift();
        return command ? { content: "", finishReason: "tool_calls", toolCalls: [
          { id: `probe-${commands.length}`, name: "run_command", arguments: JSON.stringify({ command }) },
        ] } : { content: "Done.", finishReason: "stop", toolCalls: [] };
      } },
    });
    const lines = [];
    for await (const line of runStream(run, run.runId)) lines.push(line);
    assert.ok(lines.some(line => line.kind === "result" && line.status === "completed"), JSON.stringify(lines.at(-1)));
    for (const [id, marker] of [["probe-1", "created-ok"], ["probe-0", "isolation-ok"]] as const) {
      const reply = replies.get(id) ?? "";
      assert.match(reply, /exit code 0/);
      assert.ok(reply.includes(marker), reply);
    }
    assert.equal(existsSync(run.workspacePath), false);
  }
});