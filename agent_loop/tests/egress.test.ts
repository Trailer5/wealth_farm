import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { connect, createServer as tcpServer } from "node:net";
import { once } from "node:events";
import { networkInterfaces } from "node:os";
import { after, before, describe, it } from "node:test";
import { EgressProxy, type EgressRecord } from "../src/network/egress-proxy.ts";

const hostAddress = Object.values(networkInterfaces())
  .flat()
  .find((entry) => entry && entry.family === "IPv4" && !entry.internal)?.address;

describe("egress proxy policy", () => {
  const proxy = new EgressProxy({ denyCidrs: ["203.0.113.0/24"] });

  it("refuses loopback, link-local, this host and configured ranges, and allows other addresses", async () => {
    for (const target of ["127.0.0.1", "::1", "169.254.169.254", "0.0.0.0", "203.0.113.7", "::ffff:127.0.0.1", "localhost"]) {
      assert.ok("reason" in (await proxy.resolve(target)), target);
    }
    if (hostAddress) assert.ok("reason" in (await proxy.resolve(hostAddress)), `own address ${hostAddress}`);
    for (const target of ["8.8.8.8", "10.20.30.40", "2001:4860:4860::8888"]) {
      assert.deepEqual(await proxy.resolve(target), { address: target }, target);
    }
    assert.ok("reason" in (await proxy.resolve("name.invalid")));
    assert.throws(() => new EgressProxy({ denyCidrs: ["not-an-ip"] }), /invalid deny entry/);
  });

  it("reaches an allowed host:port of a denied address, and only that port", async () => {
    const allowing = new EgressProxy({ allow: ["localhost:443"] });
    assert.ok("address" in (await allowing.resolve("LOCALHOST", 443)));
    assert.ok("reason" in (await allowing.resolve("localhost", 27017)));
    assert.ok("reason" in (await allowing.resolve("127.0.0.1", 443)));
  });
});

describe("egress proxy protocol", () => {
  it("attaches a restricted tunnel to an existing HTTP server", async context => {
    const endpoint = tcpServer(socket => socket.on("data", data => socket.write(data)));
    const server = createServer();
    context.after(() => { server.close(); endpoint.close(); });
    endpoint.listen(0, "127.0.0.1");
    await once(endpoint, "listening");
    const address = endpoint.address();
    assert.ok(address && typeof address !== "string");
    const target = `127.0.0.1:${address.port}`;
    const tunnels = new EgressProxy({ allow: [target] });
    context.after(() => tunnels.close());
    tunnels.attachTunnels(server, [target]);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const local = server.address();
    assert.ok(local && typeof local !== "string");
    const request = httpRequest({ host: "127.0.0.1", port: local.port, method: "CONNECT", path: target, agent: false });
    request.end();
    const [response, socket] = await once(request, "connect");
    assert.equal(response.statusCode, 200);
    socket.write("ok");
    const [reply] = await once(socket, "data");
    assert.equal(reply.toString(), "ok");
    socket.destroy();
  });

  const records: EgressRecord[] = [];
  const proxy = new EgressProxy({ onRequest: (record) => records.push(record) });
  let socketPath = "";

  before(async () => {
    socketPath = await proxy.start();
  });
  after(() => proxy.close());

  it("answers CONNECT to a refused address with 403 and records it", async () => {
    const reply = await new Promise<string>((resolve, reject) => {
      const socket = connect(socketPath, () => socket.write("CONNECT 127.0.0.1:22 HTTP/1.1\r\nHost: 127.0.0.1:22\r\n\r\n"));
      let data = "";
      socket.on("data", (chunk) => (data += chunk.toString()));
      socket.on("end", () => resolve(data));
      socket.on("error", reject);
    });
    assert.match(reply, /^HTTP\/1\.1 403 Forbidden/);
    assert.deepEqual(
      { method: records[0]?.method, host: records[0]?.host, port: records[0]?.port, allowed: records[0]?.allowed },
      { method: "CONNECT", host: "127.0.0.1", port: 22, allowed: false },
    );
  });

  it("answers plain http requests to refused hosts with 403 and rejects non-proxy requests", async () => {
    const status = (path: string) =>
      new Promise<number>((resolve, reject) => {
        const request = httpRequest({ socketPath, path, method: "GET", headers: { Host: "localhost" } }, (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        });
        request.on("error", reject);
        request.end();
      });
    assert.equal(await status("http://localhost:2345/api/health"), 403);
    assert.equal(await status("/relative"), 400);
    assert.ok(records.some((record) => record.method === "GET" && record.host === "localhost" && !record.allowed));
  });
});
