import assert from "node:assert/strict";
import { test } from "node:test";
import { REVIEW_VERSION } from "../../../ai_harness/manager/review_contract/protocol.ts";
import { fixtureProvider, reviewReader } from "../lib/provider.ts";

test("fixture reader validates the common protocol and exposes no write path", async () => {
  const reader = reviewReader(fixtureProvider("sample"));
  const list = await reader.list({ version: REVIEW_VERSION, op: "listReports", query: "暂缓归档", status: "awaiting-review" });
  assert.ok(list.ok);
  assert.equal(list.data.reports.length, 1);
  const detail = await reader.get({ version: REVIEW_VERSION, op: "getReport", id: list.data.reports[0].id });
  assert.ok(detail.ok);
  assert.equal(detail.data.revision, 1);
  assert.ok(detail.data.evidence.some(({ commit }) => commit?.length === 40));
  const denied = await reader.get({ version: REVIEW_VERSION, op: "saveReview", id: detail.data.id, tag: detail.data.tag, decisions: [{ id: "D1", decision: "approve" }] });
  assert.ok(!denied.ok && denied.error.code === "invalid_request");
  const again = await reader.get({ version: REVIEW_VERSION, op: "getReport", id: detail.data.id });
  assert.deepEqual(again, detail);
  const empty = await reviewReader(fixtureProvider("empty")).list({ version: REVIEW_VERSION, op: "listReports" });
  assert.ok(empty.ok && !empty.data.reports.length);
  const failure = await reviewReader(fixtureProvider("error")).list({ version: REVIEW_VERSION, op: "listReports" });
  assert.ok(!failure.ok && failure.error.code === "unavailable");
});