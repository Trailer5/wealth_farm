import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ManagerStore } from "../../../../agent_loop/src/index.ts";
import { consoleServer } from "../../../ai_harness/manager/runtime/console.ts";
import { parseReviewResponse, REVIEW_VERSION, type ReviewRequest } from "../../../ai_harness/manager/review_contract/protocol.ts";

test("Linux owner review transports UTF-8 and rejects stale decisions", async (context) => {
	const temp = fileURLToPath(new URL("../../../../temp/", import.meta.url));
	await mkdir(temp, { recursive: true });
	const root = await mkdtemp(path.join(temp, "review-"));
	context.after(() => rm(root, { recursive: true, force: true }));
	const config = path.join(root, "manager.json");
	await writeFile(config, JSON.stringify({ dataDir: root, model: { model: "fixture", baseUrl: "http://127.0.0.1:1/v1" }, manager: { run: false } }));
	const store = new ManagerStore(path.join(root, "manager"));
	await store.init();
	await store.migrateToSQLite();
	const title = "\u5ba1\u9605 'quotes' & spaces";
	const { id } = await store.createReport({ now: new Date(), title, tasks: [], draft: { summary: title,
		decisions: [{ title: "Review", proposal: "Review the fixture" }] } });
	const entry = fileURLToPath(new URL("../../../ai_harness/manager/runtime/main.ts", import.meta.url));
	function request(payload: ReviewRequest) {
		const output = execFileSync(process.execPath, ["--experimental-strip-types", entry, "manager", "owner-review", "--config", config],
			{ input: JSON.stringify(payload), encoding: "utf8" });
		return parseReviewResponse(JSON.parse(output), payload.op);
	}
	const version = REVIEW_VERSION;
	const list = request({ version, op: "listReports", query: title, offset: 0, limit: 1 });
	assert.ok(list.ok && "reports" in list.data);
	assert.deepEqual(list.data.reports.map((report) => report.id), [id]);
	const loaded = request({ version, op: "getReport", id });
	assert.ok(loaded.ok && "tag" in loaded.data);
	const save: ReviewRequest = { version, op: "saveReview", id, tag: loaded.data.tag, decisions: [{ id: "D1", decision: "revise", comment: title }] };
	const saved = request(save);
	assert.ok(saved.ok && "report" in saved.data);
	assert.equal(saved.data.report.decisions[0]?.comment, title);
	const stale = request(save);
	assert.ok(!stale.ok && stale.error.code === "conflict");
	const server = consoleServer(config);
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	context.after(() => server.close());
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const origin = `http://127.0.0.1:${address.port}`;
	const post = (payload: ReviewRequest, source = origin) => fetch(`${origin}/api/review`, {
		method: "POST", headers: { origin: source, "content-type": "application/json" }, body: JSON.stringify(payload),
	});
	assert.equal((await post(save, "https://example.org")).status, 403);
	assert.equal((await post(save, "http://127.0.0.1")).status, 403);
	assert.equal((await post(save, "null")).status, 403);
	const conflict = parseReviewResponse(await (await post(save)).json(), "saveReview");
	assert.ok(!conflict.ok && conflict.error.code === "conflict");
	const latest = parseReviewResponse(await (await post({ version, op: "getReport", id })).json(), "getReport");
	assert.ok(latest.ok);
	const result = parseReviewResponse(await (await post({ ...save, tag: latest.data.tag, comment: "Reviewed online" })).json(), "saveReview");
	assert.equal(result.ok, true);
	const start = parseReviewResponse(await (await post({ version, op: "controlManager", action: "start" })).json(), "controlManager");
	assert.ok(!start.ok && start.error.code === "unavailable");
});