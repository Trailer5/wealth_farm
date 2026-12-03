import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { createLocalAgentBackend, readHostConfig } from "../node/backend.ts";
import { createAgentBackend, createAgentHttpHandler, jsonResponse, ManagerStore, type ModelAdapter } from "../src/index.ts";

const demoModel: ModelAdapter = {
  model: "local-demo",
  async generate(request, signal, observer) {
    const userTurns = request.messages.filter((message) => message.role === "user");
    const input = userTurns.at(-1)?.content ?? "";
    const parts = ["I received your message: ", `${input.slice(0, 360)}\n\n`,
      userTurns.length > 1 ? `This is turn ${userTurns.length} in the current conversation.` : "This is the first turn in this conversation.",
      " The local demo uses a scripted model and does not contact a provider."];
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
    ...shared, id: "T-0001", sessionId: "demo-task-1", title: "Validate the handoff workflow", status: "accepted",
    instructions: "Verify saved conversations, streamed results and report review using isolated fixtures.",
    runs: [{ runId: "demo-run-1", revision: 1, attempt: 1, startedAt: at, finishedAt: at, outcome: "completed", status: "completed", answer: "The standalone workflow passed. No external service or project data was used." }],
  });
  await store.writeTask({ ...shared, id: "T-0002", sessionId: "demo-task-2", title: "Collect integration feedback", status: "queued", instructions: "Collect feedback from the projects trying the reference interface.", runs: [] });
  await store.createReport({ now, tasks: ["T-0001"], title: "Reference interface ready for review", draft: {
    summary: "The isolated Chat and Manager workflows are ready for a first review. Conversation history, streamed responses and task results are available through the public backend.",
    decisions: [{ title: "Approve the handoff baseline", proposal: "Keep the initial rollout limited to local evaluation.", detail: "The handoff fixture exercised the public protocol without contacting a model provider or changing project data." }],
  } });
  await store.createReport({ now, tasks: ["T-0002"], title: "Integration feedback queue opened", draft: { summary: "Feedback will be collected before expanding the reference workflows." } });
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
  workers: values.worker, trace: true,
  conversations: { file: join(config.dataDir, "web-conversations.sqlite"), maxMessages: config.maxConversationMessages },
  manager: { readRun: async () => (await readHostConfig(values.config!)).manager?.run ?? null },
}) : createAgentBackend({ runner: { model: demoModel }, dataDir: demoRoot, manager: true });

const handleApi = createAgentHttpHandler(backend, {
  authorize: () => "local-preview",
  managerControl: "wake",
  ...(demoRoot ? { session: () => jsonResponse(200, { ...backend.session, demo: true }) } : {}),
});

async function dispatch(request: Request) {
  const { pathname } = new URL(request.url);
  if (request.method === "GET") {
    if (pathname === "/") return new Response(null, { status: 302, headers: { location: "/chat.html" } });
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