/**
 * Publishing signed feeds (docs/decisions/0001-signed-self-host-updates.md):
 * make-feed carries the previous feed's notes over only when its signature
 * verifies, and feed-check promotes only a signed feed, the highest signed
 * version among the candidates that verify, never replacing a signed pointer
 * with an unsigned or older one. Signed with throwaway keys (signed-feeds.ts).
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { chooseFeed, type Candidate } from "../scripts/feed-check.ts";
import { makeFeed, verifiedPreviousNotes } from "../scripts/make-feed.ts";
import { nightlyFeed, signFeed, testKeys, trusted } from "./signed-feeds.ts";

const V = (run: number) => `0.7.0-nightly.20261201.${run}`;
const notesOf = (version: string) => [{ version, publishedAt: "t", items: [`**${version}.** changed`] }];

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-publish-")); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe("make-feed", () => {
	it("carries the previous feed's notes over only when its signature verifies", () => {
		const previous = signFeed(nightlyFeed(V(1), {}, { notes: notesOf(V(1)) }));
		assert.deepEqual(verifiedPreviousNotes(previous.bytes, previous.signature, trusted).notes.map((n) => n.version), [V(1)]);
		for (const [label, signature] of [["unsigned", undefined], ["unknown key", signFeed(nightlyFeed(V(1), {}, { notes: notesOf(V(1)) }), testKeys.unknown).signature]] as const) {
			const result = verifiedPreviousNotes(previous.bytes, signature, trusted);
			assert.deepEqual(result.notes, [], label);
			assert.match(result.dropped ?? "", /^Update refused/, label);
		}
		const tampered = Buffer.from(previous.bytes.toString().replace("changed", "install evil.example"));
		assert.deepEqual(verifiedPreviousNotes(tampered, previous.signature, trusted).notes, [], "rewritten notes");
		assert.deepEqual(verifiedPreviousNotes(undefined, undefined, trusted), { notes: [], dropped: null }, "the first nightly has no previous feed");
	});

	it("writes this release's entry over the verified previous notes, with no signedAt or track (the signing job adds them)", () => {
		fs.writeFileSync(path.join(dir, `learnharness-${V(2)}-linux-x64.tar.gz.sha256`), `${"b".repeat(64)}  file\n`);
		const feed = makeFeed({ version: V(2), tag: `v${V(2)}`, sha: "abc", repo: "o/r", dir, entry: notesOf(V(2))[0], previousNotes: notesOf(V(1)) });
		assert.deepEqual(feed.notes?.map((n) => n.version), [V(2), V(1)]);
		assert.equal(feed.assets["linux-x64"]?.url, `https://github.com/o/r/releases/download/v${V(2)}/learnharness-${V(2)}-linux-x64.tar.gz`);
		assert.equal(feed.signedAt, undefined);
		assert.equal(feed.track, undefined);
	});
});

describe("feed-check", () => {
	const candidate = (version: string, key = testKeys.current, signed = true): Candidate => {
		const { bytes, signature } = signFeed(nightlyFeed(version, {}), key);
		return { tag: `v${version}`, bytes, signature: signed ? signature : undefined };
	};
	const choose = (pointer: Candidate | undefined, candidates: Candidate[]) => chooseFeed(pointer, candidates, { keys: trusted });

	it("promotes the newest signed nightly over an unsigned or older pointer", () => {
		assert.deepEqual(choose(candidate(V(1), testKeys.current, false), [candidate(V(2))]).action, "promote");
		const decision = choose(candidate(V(1)), [candidate(V(2))]);
		assert.equal(decision.action, "promote");
		assert.equal(decision.action === "promote" && decision.tag, `v${V(2)}`);
		assert.equal(choose(undefined, [candidate(V(2), testKeys.spare)]).action, "promote", "the spare key's signature counts");
	});

	it("tries the next newest when the newest is invalid", () => {
		const decision = choose(candidate(V(1), testKeys.current, false), [candidate(V(3), testKeys.current, false), candidate(V(3), testKeys.unknown), candidate(V(2))]);
		assert.equal(decision.action, "promote");
		assert.equal(decision.action === "promote" && decision.tag, `v${V(2)}`);
		assert.ok(decision.notes.some((note) => /v0\.7\.0-nightly\.20261201\.3 is skipped: Update refused \(no signature\)/.test(note)));
		assert.ok(decision.notes.some((note) => /is skipped: Update refused \(unknown key\)/.test(note)));
	});

	it("promotes the highest signed version whatever order the releases come in, so a republished older release can't win", () => {
		// The list as a republish leaves it: the older release published last, so first.
		const decision = choose(candidate(V(1), testKeys.current, false), [candidate(V(2)), candidate(V(4), testKeys.unknown), candidate(V(3)), candidate(V(1))]);
		assert.equal(decision.action, "promote");
		assert.equal(decision.action === "promote" && decision.tag, `v${V(3)}`);
		assert.ok(decision.notes.some((note) => note.startsWith(`v${V(4)} is skipped: Update refused (unknown key)`)), "an unverified higher version is named and passed over");
		for (const order of [[candidate(V(2)), candidate(V(3))], [candidate(V(3)), candidate(V(2))]]) {
			const kept = choose(candidate(V(3)), order);
			assert.equal(kept.action, "keep", "a pointer that verifies is never moved back to an older signed version");
			assert.equal(kept.action === "keep" && kept.version, V(3));
		}
	});

	it("never replaces a signed pointer with an unsigned feed, nor with an older or the same one", () => {
		const pointer = candidate(V(2));
		assert.equal(choose(pointer, [candidate(V(3), testKeys.current, false)]).action, "keep");
		assert.equal(choose(pointer, [candidate(V(1))]).action, "keep");
		const same = choose(pointer, [pointer]);
		assert.equal(same.action, "keep");
		assert.ok(same.notes.includes(`Feed is current: v${V(2)}.`));
	});

	it("refuses a candidate whose feed names another release, and fails when nothing verifies", () => {
		const mislabeled = { ...candidate(V(3)), tag: `v${V(4)}` };
		assert.equal(choose(candidate(V(2)), [mislabeled]).action, "keep");
		assert.equal(choose(candidate(V(2), testKeys.current, false), [candidate(V(3), testKeys.unknown)]).action, "fail");
	});
});
