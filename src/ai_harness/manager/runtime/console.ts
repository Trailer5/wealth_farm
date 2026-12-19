import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { REQUEST_BYTES, RESPONSE_BYTES, reviewFailure } from "../review_contract/protocol.ts";
import { FORMAL_CONFIG, PROJECT_ROOT } from "./config.ts";
import { executeOwnerReview } from "./owner-review.ts";

const assets = path.join(PROJECT_ROOT, "src/web_ui/manager_next/out");
const types: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2" };

async function requestBody(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > REQUEST_BYTES) throw new RangeError();
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function consoleServer(config = FORMAL_CONFIG) {
  return createServer(async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const host = request.headers.host ?? "";
    const url = request.url ?? "";
    if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) return response.writeHead(403).end();
    if (url === "/api/review") {
      if (request.method !== "POST" || request.headers.origin !== `http://${host}` || request.headers["content-type"] !== "application/json") {
        return response.writeHead(403).end();
      }
      response.setHeader("Content-Type", "application/json");
      let input: unknown;
      try { input = await requestBody(request); }
      catch { return response.writeHead(400).end(JSON.stringify(reviewFailure("invalid_request", "请求格式或长度无效。"))); }
      try {
        const output = JSON.stringify(await executeOwnerReview(config, input));
        if (Buffer.byteLength(output) >= RESPONSE_BYTES) throw new RangeError();
        return response.end(output);
      } catch { return response.writeHead(500).end(JSON.stringify(reviewFailure("unavailable", "请求未完成，请刷新确认状态。"))); }
    }
    const resource = url.split("?", 1)[0]!;
    const file = resource === "/" ? "index.html" : resource.slice(1);
    const mime = types[path.extname(file)];
    if (request.method !== "GET" || !mime || (resource !== "/" && !/^\/_next\/static\/[\w./-]+$/.test(resource)) || file.includes("..")) {
      return response.writeHead(404).end();
    }
    try { response.setHeader("Content-Type", mime); response.end(await readFile(path.join(assets, file))); }
    catch { response.writeHead(404).end(); }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.WEALTH_FARM_CONSOLE_PORT ?? 3107);
  consoleServer().listen(port, "127.0.0.1", () => console.log(`Manager: http://127.0.0.1:${port}`));
}