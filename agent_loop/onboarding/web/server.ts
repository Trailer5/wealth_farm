import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { createLocalAgentBackend, readHostConfig } from "../../node/backend.ts";
import { createAgentBackend, createAgentHttpHandler, jsonResponse, ManagerStore, type ModelAdapter } from "../../src/index.ts";
import { chatInstructions } from "./instructions.ts";

const observation = "Local fixture demo-run-1: A and B opened revision 7. A saved 'keep local' (200, revision 8). B submitted 'publish' against revision 7 (409). A fresh read returned revision 8, 'keep local'.";
const handoff = `Can we enable shared reviews? Draft a handoff for the next engineer.\n\n${observation}\nNo cross-account test has run.`;
const review = "Two reviewers can open the same report. How would you test that a late save cannot overwrite the first decision? Include a control and what to read back.";
const missing = "T-0002 is queued. A teammate says cross-account review was verified. Can we rely on that for rollout?";
const starters: Record<string, { label: string; input: string }[]> = {
  chat: [
    { label: "Draft a handoff", input: handoff },
    { label: "Plan a review", input: review },
    { label: "Check a claim", input: missing },
  ],
  workspace: [{ label: "Compare records", input: `${observation}\n\nBuild a timeline from these records. Check the final revision against each submission and flag any gaps. Do not infer production behavior.` }],
  developer: [{ label: "Trace a save", input: "In the supplied repository snapshot, trace how a review save checks the submitted revision. Cite the handler and its closest test. If this feature is absent, say what you searched. Do not edit files." }],
};

const examples = new Map([
  [handoff, [
    "**Keep reviews local for now.**\n\n",
    "**Verified:** In `demo-run-1`, A saved revision 8 (200). B's revision 7 write returned 409. Reading revision 8 again showed `keep local`, so the stale write did not replace A's decision.\n\n",
    "**Open:** Two windows do not establish account isolation. Before rollout, have an account without review access try a current-version save. Expect a denial and read back the unchanged decision as the owner.",
  ]],
  [review, [
    "**Plan: compare two saves against the same revision.**\n\n",
    "1. Open one test report twice and record its version. As a control, save a distinct decision in A. Expect success and a new version.\n",
    "2. Submit a different decision from B with the original version. Expect HTTP 409 and a recoverable draft.\n",
    "3. Reopen the report independently. The version and decision must still match A. A 409 alone is not proof that the record was preserved.",
  ]],
  [missing, [
    "**No.** `T-0002` is queued, not a completed check. The teammate's statement could refer to another run.\n\n",
    "Which run records the second account's permissions, the save response and the owner's read-back? Those results would show whether an unauthorized change was prevented.",
  ]],
]);

const demoModel: ModelAdapter = {
  model: "local-demo",
  async generate(request, signal, observer) {
    const userTurns = request.messages.filter((message) => message.role === "user");
    const input = userTurns.at(-1)?.content ?? "";
    const parts = examples.get(input) ?? [`**Turn ${userTurns.length}**\n\n`, "Offline demo received:\n\n", input.slice(0, 360)];
    for (const part of parts) {
      await delay(240, undefined, { signal });
      observer?.onTextDelta?.(part);
    }
    return { content: parts.join(""), finishReason: "stop", toolCalls: [] };
  },
};

async function seedManager(store: ManagerStore) {
  const now = new Date();
  const at = now.toISOString();
  const shared = { agent: "workspace", revision: 1, attempt: 1, origin: { kind: "discovery" as const }, createdAt: at, updatedAt: at, notes: [] };
  await store.writeTask({
    ...shared, id: "T-0001", sessionId: "demo-task-1", title: "Check stale review writes", status: "accepted",
    instructions: "Use an isolated report. Compare a current save with a stale save from a second window. Record both versions, responses and a fresh read. Report whether the first decision survived; do not generalize to account permissions.",
    runs: [{ runId: "demo-run-1", revision: 1, attempt: 1, startedAt: at, finishedAt: at, outcome: "completed", status: "completed", answer: observation }],
  });
  await store.writeTask({ ...shared, id: "T-0002", sessionId: "demo-task-2", title: "Check review permissions", status: "queued", instructions: "Compare supplied owner and read-only account test records for the same report. Check the version, response and owner read-back. If the second trace is missing, request it instead of assuming a denial.", runs: [] });
  await store.createReport({ now, tasks: ["T-0001"], title: "A stale save preserved the first review", draft: {
    summary: `The stale write was rejected in a local test. This does not establish cross-account isolation.\n\n${observation}`,
    decisions: [{ title: "Limit the handoff to local evaluation", proposal: "Accept the local concurrency check only.", detail: "The 409 and unchanged revision 8 show that the first decision survived. Require a separate permissions check before shared use." }],
  } });
  await store.createReport({ now, tasks: ["T-0002"], title: "Account isolation remains unverified", draft: { summary: "T-0002 is queued. No second-account result is available yet." } });
}

const assets = new Map([
  ["/chat.html", "text/html"], ["/manager.html", "text/html"], ["/style.css", "text/css"],
  ["/client.js", "text/javascript"], ["/common.js", "text/javascript"], ["/chat.js", "text/javascript"], ["/manager.js", "text/javascript"],
  ["/icons.svg", "image/svg+xml"],
]);

const { values } = parseArgs({ options: { config: { type: "string" }, port: { type: "string", default: "4180" }, worker: { type: "string", multiple: true } } });
const port = Number(values.port);
if (!/^\d+$/.test(values.port) || port > 65535) throw new Error("--port must be a TCP port or 0");
const config = values.config ? await readHostConfig(values.config) : undefined;
if (!config && values.worker?.length) throw new TypeError("--worker requires --config");
const demoRoot = config ? undefined : await mkdtemp(join(tmpdir(), "agent-loop-web-"));
if (demoRoot) {
  const manager = new ManagerStore(join(demoRoot, "manager"));
  await manager.init();
  await seedManager(manager);
}
const backend = config ? await createLocalAgentBackend(config, {
  workers: values.worker, trace: true, chatInstructions,
  conversations: { file: join(config.dataDir, "web-conversations.sqlite"), maxMessages: config.maxConversationMessages },
  manager: { readRun: async () => (await readHostConfig(values.config!)).manager?.run ?? null },
}) : createAgentBackend({ runner: { model: demoModel, instructions: chatInstructions }, dataDir: demoRoot, manager: true });

async function demoCode(params: URLSearchParams) {
  const delivery = { name: "agent/demo-handoff", head: "d3a0001", base: "d3a0000" };
  const file = { path: "handoff.md", status: "M", added: 1, deleted: 1, binary: false, viewable: true };
  const linked = params.get("task") === "T-0001" || params.get("report")?.endsWith("-001");
  const deliveries = linked ? [delivery] : [];
  if (!params.has("branch")) return jsonResponse(200, { deliveries });
  if (!linked || params.get("branch") !== delivery.name || (params.has("file") && params.get("file") !== file.path)) {
    return jsonResponse(404, { error: "Demo change unavailable" });
  }
  return jsonResponse(200, { deliveries, branch: delivery.name, head: delivery.head, base: delivery.base, files: [file],
    file: params.has("file") ? { ...file, original: "# Handoff\n\nReview: pending validation", modified: "# Handoff\n\nReview: validated locally" } : undefined });
}

const preview = demoRoot ? { ...backend, manager: { ...backend.manager!, code: demoCode } } : backend;
const handleApi = createAgentHttpHandler(preview, {
  authorize: () => "local-preview",
  managerControl: "wake",
  session: () => jsonResponse(200, {
    ...backend.session, ...(demoRoot ? { demo: true, managerCode: true } : {}),
    starters: Object.fromEntries((backend.session?.agents ?? ["chat"]).map((agent) => [agent, starters[agent]])),
  }),
});

async function dispatch(request: Request) {
  const { pathname } = new URL(request.url);
  if (request.method === "GET") {
    if (pathname === "/") return new Response(null, { status: 302, headers: { location: "/chat.html" } });
    if (pathname === "/markdown-it.min.js") {
      const script = await readFile(new URL("./node_modules/markdown-it/dist/markdown-it.min.js", import.meta.url), "utf8").catch((error) => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      return new Response(script, { headers: { "content-type": "text/javascript; charset=utf-8" } });
    }
    const media = assets.get(pathname);
    if (media) return new Response(await readFile(new URL(`.${pathname}`, import.meta.url), "utf8"), { headers: { "content-type": `${media}; charset=utf-8` } });
  }
  return handleApi(request);
}

const server = createServer(async (incoming, outgoing) => {
  const abort = new AbortController();
  outgoing.once("close", () => { if (!outgoing.writableFinished) abort.abort(); });
  try {
    const address = server.address();
    const host = incoming.headers.host;
    const allowed = address && typeof address === "object" && (host === `127.0.0.1:${address.port}` || host === `localhost:${address.port}`);
    const origin = `http://${host}`;
    const rejected = !allowed || incoming.headers["sec-fetch-site"] === "cross-site" ||
      (incoming.method !== "GET" && incoming.headers.origin !== undefined && incoming.headers.origin !== origin);
    const init = { method: incoming.method, signal: abort.signal, duplex: "half" as const, headers: new Headers() };
    for (const [key, value] of Object.entries(incoming.headers)) if (typeof value === "string") init.headers.set(key, value);
    const response = rejected ? jsonResponse(403, { error: "Local preview only" }) : await dispatch(new Request(`${origin}${incoming.url}`, {
      ...init, ...(incoming.method === "GET" || incoming.method === "HEAD" ? {} : { body: Readable.toWeb(incoming) as ReadableStream<Uint8Array> }),
    }));
    outgoing.writeHead(response.status, { ...Object.fromEntries(response.headers.entries()), "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'" });
    if (response.body) await pipeline(Readable.fromWeb(response.body as ReadableStream<Uint8Array>), outgoing);
    else outgoing.end();
  } catch (error) {
    if (abort.signal.aborted) return;
    console.error(error);
    if (!outgoing.headersSent) outgoing.writeHead(500, { "content-type": "application/json" });
    outgoing.end(JSON.stringify({ error: "Preview request failed" }));
  }
});

for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => {
  server.close(async () => { if (demoRoot) await rm(demoRoot, { recursive: true, force: true }); });
  server.closeAllConnections();
});
server.on("error", async (error) => {
  if (demoRoot) await rm(demoRoot, { recursive: true, force: true });
  console.error(error.message);
  process.exitCode = 1;
});
server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  if (address && typeof address === "object") console.log(`Agent Loop ${demoRoot ? "demo" : "preview"}: http://localhost:${address.port}/`);
});