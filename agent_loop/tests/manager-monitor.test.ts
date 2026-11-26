import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { it } from "node:test";
import { HealthMonitor, type HealthResult, type HealthSource } from "../src/manager/monitor.ts";

it("keeps one health incident through repeated failures, an unknown result, and host restart", async (test) => {
  const root = await mkdtemp(path.join(tmpdir(), "manager-monitor-"));
  test.after(() => rm(root, { recursive: true, force: true }));
  const stop = new AbortController();
  let time = Date.parse("2026-11-20T00:00:00Z");
  let result: HealthResult | undefined = "healthy";
  const source: HealthSource = {
    id: "health", intervalMs: 100, timeoutMs: 50, staleAfterMs: 300,
    async check() {
      if (!result) throw new Error("sample unavailable");
      return result;
    },
  };
  const now = () => new Date(time);
  let monitor = new HealthMonitor(root, source, now);
  assert.equal((await monitor.status()).status, "unknown");
  assert.equal((await monitor.sample(stop.signal))?.status, "healthy");
  result = "unhealthy";
  time += 100;
  const opened = (await monitor.sample(stop.signal))?.incident;
  assert.ok(opened);
  monitor = new HealthMonitor(root, source, now);
  assert.deepEqual((await monitor.status()).incident, opened);
  time += 100;
  const repeated = (await monitor.sample(stop.signal))?.incident;
  assert.equal(repeated?.id, opened.id);
  assert.notEqual(repeated?.lastSeenAt, opened.lastSeenAt);
  result = undefined;
  time += 100;
  const unavailable = await monitor.sample(stop.signal);
  assert.equal(unavailable?.status, "unknown");
  assert.equal(unavailable?.stale, false);
  assert.equal(unavailable?.lastObservation?.result, "unhealthy");
  assert.deepEqual(unavailable?.incident, repeated);
  time += 300;
  assert.equal((await monitor.status()).stale, true);
  result = "healthy";
  assert.ok((await monitor.sample(stop.signal))?.incident?.recoveredAt);
  result = "unhealthy";
  assert.notEqual((await monitor.sample(stop.signal))?.incident?.id, opened.id);
});

it("bounds a hanging source without starting overlapping checks or saving a late result", async (test) => {
  const root = await mkdtemp(path.join(tmpdir(), "manager-monitor-timeout-"));
  test.after(() => rm(root, { recursive: true, force: true }));
  const keepAlive = setInterval(() => {}, 1_000);
  test.after(() => clearInterval(keepAlive));
  const stop = new AbortController();
  let calls = 0;
  let finish!: (value: HealthResult) => void;
  const monitor = new HealthMonitor(root, {
    id: "health", intervalMs: 100, timeoutMs: 20, staleAfterMs: 300,
    check: () => { calls += 1; return new Promise((resolve) => { finish = resolve; }); },
  });
  assert.equal((await monitor.sample(stop.signal))?.status, "unknown");
  assert.equal((await monitor.sample(stop.signal))?.status, "unknown");
  assert.equal(calls, 1);
  finish("unhealthy");
  assert.equal((await monitor.status()).incident, undefined);

  const sampling = monitor.sample(stop.signal);
  stop.abort();
  assert.equal(await sampling, undefined);
  assert.equal((await monitor.status()).incident, undefined);
});

it("resumes from private progress atomically saved with evidence, even for an unknown result", async (test) => {
  const root = await mkdtemp(path.join(tmpdir(), "manager-monitor-cursor-"));
  test.after(() => rm(root, { recursive: true, force: true }));
  const stop = new AbortController();
  let unavailable = false;
  const source: HealthSource = {
    id: "log", mode: "shadow", intervalMs: 100, timeoutMs: 50, staleAfterMs: 300,
    async check(_signal, previous) {
      const offset = Number(previous?.cursor?.offset ?? 0);
      assert.equal(previous?.evidence?.lines ?? 0, offset);
      if (unavailable) throw new Error("unavailable");
      return { result: "unknown", cursor: { offset: offset + 1 }, evidence: { lines: offset + 1 } };
    },
  };
  const first = await new HealthMonitor(root, source).sample(stop.signal);
  assert.equal(first?.lastEvidence?.data.lines, 1);
  assert.ok(first && !("cursor" in first));
  unavailable = true;
  const restarted = new HealthMonitor(root, source);
  const failed = await restarted.sample(stop.signal);
  assert.deepEqual(failed?.lastEvidence, first.lastEvidence);
  unavailable = false;
  const resumed = await restarted.sample(stop.signal);
  assert.equal(resumed?.lastEvidence?.data.lines, 2);
  assert.ok(!("cursor" in await restarted.status()));
});