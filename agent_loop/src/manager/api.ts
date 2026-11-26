import { chmod, rm } from "node:fs/promises";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export type HostApiTarget = {
  status(): Promise<Record<string, unknown>>;
  wake(reason: string, delayed?: boolean): void;
};

const MAX_BODY_BYTES = 4096;

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("body too large"));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        resolve(value && typeof value === "object" && !Array.isArray(value) ? value : {});
      } catch {
        reject(new Error("invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

// Local control channel of a manager host: GET /status and POST /wake. Only processes that can open the socket file reach it.
export async function serveHostApi(socketPath: string, target: HostApiTarget): Promise<Server> {
  await rm(socketPath, { force: true });
  const server = createServer((req, res) => {
    void (async () => {
      try {
        if (req.method === "GET" && req.url === "/status") return send(res, 200, await target.status());
        if (req.method === "POST" && req.url === "/wake") {
          const body = await readBody(req);
          const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim().slice(0, 200) : "requested";
          target.wake(`requested: ${reason}`, false);
          return send(res, 202, { ok: true });
        }
        send(res, 404, { error: "not found" });
      } catch (error) {
        if (!res.headersSent) send(res, 500, { error: error instanceof Error ? error.message : String(error) });
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  if (process.platform !== "win32") await chmod(socketPath, 0o600);
  return server;
}

export function callHostApi(socketPath: string, method: "GET" | "POST", path: string, body?: object, timeoutMs = 3_000): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : undefined;
    const req = request(
      { socketPath, method, path, timeout: timeoutMs, headers: payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {} },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null });
          } catch {
            resolve({ status: res.statusCode ?? 0, body: text });
          }
        });
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error(`manager host did not answer within ${timeoutMs} ms`)));
    req.on("error", reject);
    req.end(payload);
  });
}
