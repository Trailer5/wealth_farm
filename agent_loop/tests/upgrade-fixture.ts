import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

async function main() {
  const phase = process.argv[2];
  assert.ok(phase === "seed" || phase === "verify");
  const seed = phase === "seed";
  const state = join(process.cwd(), "state");
  await mkdir(state, { recursive: true, mode: 0o700 });
  const runtime = await import(pathToFileURL(join(process.cwd(), "agent_loop", "src", "index.ts")).href) as typeof import("../src/index.ts");
  const store = new runtime.ManagerStore(join(state, "manager"));
  const conversationId = "upgrade-conversation";
  const userId = "upgrade-owner";
  const observed: string[] = [];
  const agent = new class extends runtime.BaseAgent {
    protected define() { return { id: "chat", version: "fixture", description: "Upgrade fixture", instructions: [], toolNames: [] }; }
  }();
  const backend = runtime.createAgentBackend({
    conversations: { file: join(state, "conversations.sqlite") }, manager: { store },
    runner: {
      async prepare(request) {
        return {
          agent: "chat", userId: String(request.userId), input: String(request.input), conversationId: String(request.conversationId),
          async start({ runId, history, signal }) {
            observed.push(...history.map((turn) => turn.content));
            const events = runtime.runAgent({
              agent, tools: new runtime.ToolRegistry(), context: {}, allowedTools: [], policy: runtime.effectPolicy([]),
              runId, signal, input: String(request.input), history: runtime.conversationMessages(history),
              model: { async generate() { return { finishReason: "stop", content: seed ? "old answer" : "new answer", toolCalls: [] }; } },
            });
            return { events, async finish() { return []; } };
          },
        };
      },
    },
  });
  const response = await backend.runs.create(userId, new Request("http://localhost/runs", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ conversationId, input: seed ? "old question" : "new question" }),
  }));
  const text = await response.text();
  assert.equal(response.status, 200, text);
  assert.equal(JSON.parse(text.trim().split("\n").at(-1)!).status, "completed");

  if (seed) {
    await store.init();
    const now = new Date();
    const timestamp = now.toISOString();
    await store.writeTask({ id: "T-0001", sessionId: "fixture-task-session", agent: "workspace", revision: 1, attempt: 1,
      title: "Preserved fixture task", instructions: "Verify the upgrade", status: "accepted", origin: { kind: "discovery" },
      createdAt: timestamp, updatedAt: timestamp, notes: [], runs: [] });
    await store.createReport({ now, tasks: ["T-0001"], title: "Preserved fixture report", draft: {
      summary: "Old runtime state", decisions: [{ title: "Fixture decision", proposal: "Approve the upgrade check." }],
    } });
    await store.migrateToSQLite();
    return;
  }

  assert.deepEqual(observed, ["old question", "old answer"]);
  const detail = await (await backend.conversations!.get(userId, conversationId)).json() as { conversation: { messages: { content: string }[] } };
  assert.deepEqual(detail.conversation.messages.map((message) => message.content), ["old question", "old answer", "new question", "new answer"]);
  assert.equal((await backend.manager!.task("T-0001")).status, 200);
  const { reports } = await (await backend.manager!.overview()).json() as { reports: { attention: { id: string }[] } };
  const id = reports.attention[0]!.id;
  const { tag, body } = await (await backend.manager!.report(id)).json() as { tag: string; body: string };
  assert.match(body, /Old runtime state/);
  const review = { tag, decisions: { D1: { decision: "approve" } } };
  assert.equal((await backend.manager!.review(userId, id, review)).status, 200);
  assert.equal((await backend.manager!.review(userId, id, review)).status, 409);
  console.log("Previous-release conversation, SQLite task, report and review passed after directory replacement.");
}

void main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });