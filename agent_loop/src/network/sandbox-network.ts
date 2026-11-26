import path from "node:path";
import { fileURLToPath } from "node:url";

// How a sandbox without network interfaces reaches the host egress proxy (see egress-proxy.ts).

export type SandboxEgress = {
  // Host path of the proxy's Unix socket.
  readonly socketPath: string;
  // Interpreter inside the sandbox that runs the forwarder.
  readonly python?: string;
};

export const EGRESS_PORT = 3128;
export const SANDBOX_EGRESS_DIRECTORY = "/opt/agent-egress";
export const SANDBOX_EGRESS_SOCKET = `${SANDBOX_EGRESS_DIRECTORY}/egress.sock`;
export const SANDBOX_EGRESS_FORWARDER = `${SANDBOX_EGRESS_DIRECTORY}/egress-forwarder.py`;

// Resolved on use, and not with new URL("./file", import.meta.url): bundlers rewrite that form into an asset URL.
export function egressForwarderSource(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "egress-forwarder.py");
}

// Standard proxy variables; Node needs NODE_USE_ENV_PROXY to honour them in fetch and http.
export function egressEnv(): Record<string, string> {
  const proxy = `http://127.0.0.1:${EGRESS_PORT}`;
  return {
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    http_proxy: proxy,
    https_proxy: proxy,
    NO_PROXY: "localhost,127.0.0.1,::1",
    no_proxy: "localhost,127.0.0.1,::1",
    NODE_USE_ENV_PROXY: "1",
  };
}

export function withEgressForwarder(argv: readonly string[], egress: SandboxEgress): string[] {
  return [egress.python ?? "python3", SANDBOX_EGRESS_FORWARDER, SANDBOX_EGRESS_SOCKET, String(EGRESS_PORT), "--", ...argv];
}
