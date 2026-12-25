import { lookup } from "node:dns/promises";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { BlockList, connect, isIP, type Socket } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";

// Host-side egress proxy for sandboxes without a network of their own. Sandboxes reach it through a Unix socket;
// it resolves names on the host, connects only to vetted addresses, and reports every request.

export type EgressRecord = {
  readonly type: "network";
  readonly at: string;
  readonly method: string;
  readonly host: string;
  readonly port: number;
  readonly address?: string;
  readonly allowed: boolean;
  readonly reason?: string;
  readonly status?: number;
  readonly bytesSent: number;
  readonly bytesReceived: number;
  readonly durationMs: number;
};

export type EgressProxyOptions = {
  // Extra addresses or CIDR ranges to refuse, e.g. hosts of the service that runs the agents.
  readonly denyCidrs?: readonly string[];
  // host:port targets reachable even when their address is denied, such as one site served by this machine.
  readonly allow?: readonly string[];
  readonly onRequest?: (record: EgressRecord) => void;
  readonly connectTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
};

const ALWAYS_DENIED: [string, number, "ipv4" | "ipv6"][] = [
  ["0.0.0.0", 8, "ipv4"],
  ["127.0.0.0", 8, "ipv4"],
  ["169.254.0.0", 16, "ipv4"],
  ["224.0.0.0", 4, "ipv4"],
  ["240.0.0.0", 4, "ipv4"],
  ["::", 128, "ipv6"],
  ["::1", 128, "ipv6"],
  ["fe80::", 10, "ipv6"],
  ["ff00::", 8, "ipv6"],
];

function buildBlockList(extra: readonly string[]): BlockList {
  const list = new BlockList();
  for (const [address, prefix, family] of ALWAYS_DENIED) list.addSubnet(address, prefix, family);
  // The host's own addresses: services listening on all interfaces must not be reachable from a sandbox.
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) list.addAddress(entry.address.split("%")[0]!, entry.family === "IPv6" ? "ipv6" : "ipv4");
  }
  for (const item of extra) {
    const [address, prefix] = item.split("/");
    const family = isIP(address ?? "") === 6 ? "ipv6" : "ipv4";
    if (!address || isIP(address) === 0) throw new TypeError(`invalid deny entry ${item}`);
    if (prefix === undefined) list.addAddress(address, family);
    else list.addSubnet(address, Number(prefix), family);
  }
  return list;
}

function unmapped(address: string): { address: string; family: "ipv4" | "ipv6" } {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return { address: mapped[1]!, family: "ipv4" };
  return { address, family: isIP(address) === 6 ? "ipv6" : "ipv4" };
}

export class EgressProxy {
  readonly #options: EgressProxyOptions;
  readonly #blocked: BlockList;
  #server: Server | undefined;
  #directory: string | undefined;
  readonly #sockets = new Set<Socket>();
  socketPath = "";

  constructor(options: EgressProxyOptions = {}) {
    this.#options = options;
    this.#blocked = buildBlockList(options.denyCidrs ?? []);
  }

  // Resolves a name to one address that is allowed, or explains why there is none.
  async resolve(host: string, port?: number): Promise<{ address: string } | { reason: string }> {
    const name = host.replace(/^\[|\]$/g, "");
    const allowed = port !== undefined && (this.#options.allow ?? []).includes(`${name.toLowerCase()}:${port}`);
    let addresses: { address: string }[];
    try {
      addresses = isIP(name) ? [{ address: name }] : await lookup(name, { all: true, verbatim: true });
    } catch {
      return { reason: "name not resolved" };
    }
    if (addresses.length === 0) return { reason: "name not resolved" };
    if (allowed) return { address: unmapped(addresses[0]!.address).address };
    // Any denied address fails the whole name, so a mixed answer cannot be used to reach a denied host.
    for (const entry of addresses) {
      const { address, family } = unmapped(entry.address);
      if (this.#blocked.check(address, family)) return { reason: `address ${address} is not reachable from the sandbox` };
    }
    return { address: unmapped(addresses[0]!.address).address };
  }

  async start(): Promise<string> {
    if (this.#server) return this.socketPath;
    this.#directory = await mkdtemp(path.join(tmpdir(), "agent-egress-"));
    // Sandboxes run as an unprivileged user, so the directory and socket must be reachable for them.
    await chmod(this.#directory, 0o711);
    this.socketPath = path.join(this.#directory, "egress.sock");
    const server = createServer((request, response) => void this.#forwardHttp(request, response));
    this.attachTunnels(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.socketPath, () => resolve());
    });
    await chmod(this.socketPath, 0o666);
    this.#server = server;
    return this.socketPath;
  }

  attachTunnels(server: Server, destinations?: readonly string[]): void {
    const permitted = destinations && new Set(destinations.map(target => target.toLowerCase()));
    server.on("connect", (request: IncomingMessage, socket: Socket, head: Buffer) => {
      if (permitted && !permitted.has((request.url ?? "").toLowerCase())) {
        socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        return;
      }
      void this.#tunnel(request, socket, head);
    });
    server.on("connection", (socket: Socket) => {
      this.#sockets.add(socket);
      socket.on("close", () => this.#sockets.delete(socket));
    });
  }

  async close(): Promise<void> {
    const server = this.#server;
    this.#server = undefined;
    for (const socket of this.#sockets) socket.destroy();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (this.#directory) await rm(this.#directory, { recursive: true, force: true });
  }

  #report(record: Omit<EgressRecord, "type" | "at">): void {
    try {
      this.#options.onRequest?.({ type: "network", at: new Date().toISOString(), ...record });
    } catch {
      // Reporting never breaks a connection.
    }
  }

  async #tunnel(request: IncomingMessage, client: Socket, head: Buffer): Promise<void> {
    const started = performance.now();
    const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(request.url ?? "");
    const host = match?.[1] ?? "";
    const port = Number(match?.[2]);
    const base = { method: "CONNECT", host, port };
    if (!match || !(port > 0 && port < 65536)) {
      client.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      this.#report({ ...base, allowed: false, reason: "malformed CONNECT target", bytesSent: 0, bytesReceived: 0, durationMs: 0 });
      return;
    }
    const resolved = await this.resolve(host, port);
    if (client.destroyed) return;
    if ("reason" in resolved) {
      client.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\n${resolved.reason}\n`);
      this.#report({ ...base, allowed: false, reason: resolved.reason, bytesSent: 0, bytesReceived: 0, durationMs: Math.round(performance.now() - started) });
      return;
    }
    const upstream = connect({ host: resolved.address, port, timeout: this.#options.connectTimeoutMs ?? 15_000 });
    let sent = head.length;
    let received = 0;
    let reported = false;
    const finish = (reason?: string) => {
      if (reported) return;
      reported = true;
      this.#report({ ...base, address: resolved.address, allowed: true, ...(reason ? { reason } : {}), bytesSent: sent, bytesReceived: received, durationMs: Math.round(performance.now() - started) });
      client.destroy();
      upstream.destroy();
    };
    upstream.once("connect", () => {
      upstream.setTimeout(this.#options.idleTimeoutMs ?? 300_000);
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      client.on("data", (chunk: Buffer) => (sent += chunk.length));
      upstream.on("data", (chunk: Buffer) => (received += chunk.length));
      client.pipe(upstream);
      upstream.pipe(client);
    });
    upstream.once("timeout", () => {
      if (!upstream.connecting) return finish("idle timeout");
      client.end("HTTP/1.1 504 Gateway Timeout\r\n\r\n");
      finish("connect timeout");
    });
    upstream.once("error", (error) => {
      if (upstream.connecting) client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      finish(error.message);
    });
    upstream.once("close", () => finish());
    client.once("error", () => finish());
    client.once("close", () => finish());
  }

  async #forwardHttp(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const started = performance.now();
    let target: URL;
    try {
      target = new URL(request.url ?? "");
      if (target.protocol !== "http:") throw new Error("only absolute http:// URLs are proxied; use CONNECT for https");
    } catch (error) {
      response.writeHead(400, { "Content-Type": "text/plain" }).end(`${(error as Error).message}\n`);
      this.#report({ method: request.method ?? "?", host: "", port: 0, allowed: false, reason: "not an absolute http URL", bytesSent: 0, bytesReceived: 0, durationMs: 0 });
      return;
    }
    const port = Number(target.port || 80);
    const base = { method: request.method ?? "GET", host: target.hostname, port };
    const resolved = await this.resolve(target.hostname, port);
    if ("reason" in resolved) {
      response.writeHead(403, { "Content-Type": "text/plain" }).end(`${resolved.reason}\n`);
      this.#report({ ...base, allowed: false, reason: resolved.reason, bytesSent: 0, bytesReceived: 0, durationMs: Math.round(performance.now() - started) });
      return;
    }
    const headers = { ...request.headers };
    delete headers["proxy-connection"];
    delete headers["proxy-authorization"];
    let sent = 0;
    let received = 0;
    const upstream = httpRequest(
      { host: resolved.address, port, method: request.method, path: `${target.pathname}${target.search}`, headers, setHost: false, timeout: this.#options.idleTimeoutMs ?? 300_000 },
      (reply) => {
        response.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.on("data", (chunk: Buffer) => (received += chunk.length));
        reply.pipe(response);
        reply.on("end", () =>
          this.#report({ ...base, address: resolved.address, allowed: true, status: reply.statusCode ?? 0, bytesSent: sent, bytesReceived: received, durationMs: Math.round(performance.now() - started) }),
        );
      },
    );
    upstream.on("error", (error) => {
      if (!response.headersSent) response.writeHead(502, { "Content-Type": "text/plain" });
      response.end();
      this.#report({ ...base, address: resolved.address, allowed: true, reason: error.message, bytesSent: sent, bytesReceived: received, durationMs: Math.round(performance.now() - started) });
    });
    upstream.on("timeout", () => upstream.destroy(new Error("idle timeout")));
    request.on("data", (chunk: Buffer) => (sent += chunk.length));
    request.pipe(upstream);
  }
}
