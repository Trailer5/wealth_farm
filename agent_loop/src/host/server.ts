import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { RunRegistry, RunRequestError, runStream, type HostedRun } from "./runs.ts";

export type StartRunRequest<P> = {
  readonly principal: P;
  readonly runId: string;
  readonly body: unknown;
  readonly signal: AbortSignal;
};

export type RunServerOptions<P extends { readonly id: string }> = {
  // Returns null for missing or invalid credentials; throwing means the identity service is unavailable.
  authenticate(headers: IncomingHttpHeaders): Promise<P | null>;
  startRun(request: StartRunRequest<P>): Promise<HostedRun>;
  readonly maxBodyBytes?: number;
  onError?(error: unknown, context: string): void;
};

export type RunServer = {
  readonly server: Server;
  readonly runs: RunRegistry;
  // Cancels every active run, waits for their cleanup, then closes the server.
  shutdown(): Promise<void>;
};

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  if (response.headersSent) return;
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}

async function readJsonBody(request: IncomingMessage, maxBytes: number): Promise<unknown> {
  const type = request.headers["content-type"] ?? "";
  if (!type.toLowerCase().startsWith("application/json")) throw new RunRequestError(415, "Content-Type must be application/json");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new RunRequestError(413, "request body is too large");
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RunRequestError(400, "request body is not valid JSON");
  }
}

// Optional standalone transport for the run protocol; the same registry and stream are used by framework routes.
export function createRunServer<P extends { readonly id: string }>(options: RunServerOptions<P>): RunServer {
  const maxBodyBytes = options.maxBodyBytes ?? 256 * 1024;
  const runs = new RunRegistry();
  const report = (error: unknown, context: string) => options.onError?.(error, context);

  async function createRun(principal: P, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readJsonBody(request, maxBodyBytes);
    const ticket = runs.open(principal.id);
    response.on("close", () => {
      if (!response.writableFinished) ticket.abort(new Error("client disconnected"));
    });
    try {
      let run: HostedRun;
      try {
        run = await options.startRun({ principal, runId: ticket.runId, body, signal: ticket.signal });
      } catch (error) {
        if (error instanceof RunRequestError) return sendJson(response, error.status, { error: error.message });
        report(error, "start run");
        return sendJson(response, 503, { error: "run could not be started" });
      }
      response.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
      for await (const line of runStream(run, ticket.runId, { onError: report })) {
        if (!response.destroyed && !response.writableEnded) response.write(`${JSON.stringify(line)}\n`);
      }
      response.end();
    } finally {
      ticket.close();
    }
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (request.method === "GET" && url.pathname === "/v1/health") return sendJson(response, 200, { ok: true });

    let principal: P | null;
    try {
      principal = await options.authenticate(request.headers);
    } catch (error) {
      report(error, "authenticate");
      return sendJson(response, 503, { error: "authentication is unavailable" });
    }
    if (!principal) return sendJson(response, 401, { error: "authentication is required" });

    if (url.pathname === "/v1/runs") {
      if (request.method === "POST") return createRun(principal, request, response);
      if (request.method === "GET") return sendJson(response, 200, { runs: runs.list(principal.id) });
      return sendJson(response, 405, { error: "method not allowed" });
    }
    const cancel = /^\/v1\/runs\/([^/]+)\/cancel$/.exec(url.pathname);
    if (cancel && request.method === "POST") {
      // Other principals' runs are indistinguishable from unknown ones.
      if (!runs.cancel(principal.id, decodeURIComponent(cancel[1] as string))) return sendJson(response, 404, { error: "run not found" });
      return sendJson(response, 202, { cancelled: true });
    }
    return sendJson(response, 404, { error: "not found" });
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      if (error instanceof RunRequestError) return sendJson(response, error.status, { error: error.message });
      report(error, "request");
      if (!response.headersSent) sendJson(response, 500, { error: "internal error" });
      else response.destroy();
    });
  });

  return {
    server,
    runs,
    async shutdown() {
      await runs.abortAll("host is shutting down");
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    },
  };
}
