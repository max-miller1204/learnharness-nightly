/**
 * The e2e fake model (#446): tests/e2e/support/fake-model.ts. A `times`
 * rule counts only once its scripted reply is sent, so an injected failure
 * (http500, broken-stream, hang) or a request that closes before its delayed
 * reply leaves the rule for the retry.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { startFakeModel, type FailMode } from "./e2e/support/fake-model.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-fake-model-"));
const scenario = path.join(root, "scenario.json");
fs.writeFileSync(scenario, JSON.stringify({
	rules: [
		{ id: "once", match: { lastIncludes: "goal" }, reply: { text: "zz-once" }, times: 1 },
		{ id: "slow", match: { lastIncludes: "slow" }, reply: { text: "zz-slow", delayMs: 300 }, times: 1 },
	],
	fallback: { text: "zz-fallback" },
}));

let fake: Awaited<ReturnType<typeof startFakeModel>>;
before(async () => { fake = await startFakeModel({ scenario, log: path.join(root, "model.jsonl") }); });
after(async () => {
	await fake.close();
	fs.rmSync(root, { recursive: true, force: true });
});
beforeEach(async () => {
	await fetch(`${fake.control}/__fake/fail?mode=none`, { method: "POST" });
	await fetch(`${fake.control}/__fake/reset`, { method: "POST" });
});

const failWith = (mode: FailMode) => fetch(`${fake.control}/__fake/fail?mode=${mode}`, { method: "POST" });
const ask = (text: string, init: { stream?: boolean; signal?: AbortSignal } = {}) =>
	fetch(`${fake.url}/chat/completions`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ model: "e2e-strong", stream: init.stream ?? false, messages: [{ role: "user", content: text }] }),
		signal: init.signal,
	});
const reply = async (text: string) => {
	const res = await ask(text);
	assert.equal(res.status, 200);
	return ((await res.json()) as { choices: Array<{ message: { content: string } }> }).choices[0]?.message.content;
};
// `delayMs` holds back streamed replies only.
const streamed = async (text: string) => {
	const res = await ask(text, { stream: true });
	assert.equal(res.status, 200);
	return (await res.text()).match(/zz-\w+/)?.[0];
};

describe("fake model times-limited rules", () => {
	it("fires a times: 1 rule once, then falls back", async () => {
		assert.equal(await reply("goal"), "zz-once");
		assert.equal(await reply("goal"), "zz-fallback");
	});

	it("keeps the rule after an injected http500", async () => {
		await failWith("http500");
		assert.equal((await ask("goal")).status, 500);
		await failWith("none");
		assert.equal(await reply("goal"), "zz-once");
		assert.equal(await reply("goal"), "zz-fallback");
	});

	it("keeps the rule after a broken stream", async () => {
		await failWith("broken-stream");
		await assert.rejects(ask("goal", { stream: true }).then((res) => res.text()));
		await failWith("none");
		assert.equal(await reply("goal"), "zz-once");
	});

	it("keeps the rule after a hang", async () => {
		await failWith("hang");
		const stop = new AbortController();
		const pending = ask("goal", { signal: stop.signal });
		await new Promise((resolve) => setTimeout(resolve, 100));
		stop.abort();
		await assert.rejects(pending);
		await failWith("none");
		assert.equal(await reply("goal"), "zz-once");
	});

	it("keeps the rule when the request closes before its delayed reply", async () => {
		const stop = new AbortController();
		const pending = ask("slow", { stream: true, signal: stop.signal });
		await new Promise((resolve) => setTimeout(resolve, 50));
		stop.abort();
		await assert.rejects(pending);
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.equal(await streamed("slow"), "zz-slow");
		assert.equal(await streamed("slow"), "zz-fallback");
	});

	it("does not give a pending rule to a request that arrives meanwhile", async () => {
		const first = streamed("slow");
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.equal(await streamed("slow"), "zz-fallback");
		assert.equal(await first, "zz-slow");
	});
});
