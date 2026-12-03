/**
 * Signed self-host update feeds (docs/decisions/0001-signed-self-host-updates.md,
 * docs/invariants.md INV-UPDATE-1): every refusal the update panel and the CLI
 * name (no signature, unknown key, bad signature, hash mismatch, preview
 * version, malformed), the spare key, a stale feed, an oversize feed, the
 * verified-signature record a staged version carries (and its tolerant read),
 * and the rollback floor. Signed with throwaway keys (selfhost/scripts/test-keys.ts).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
	CLOCK_SKEW_MS,
	FEED_MAX_BYTES,
	FeedRefusal,
	keyIdOf,
	SIGNATURE_ASSET,
	signFeedBytes,
	STALE_FEED_MS,
	staleFeedWarning,
	trustedFeedKeys,
} from "../src/feed-signature.ts";
import { layout, receiptPath, versionPaths } from "../src/paths.ts";
import { FEED_SIGNATURES } from "../src/protocol.ts";
import {
	activationProblem,
	feedProvenance,
	fetchLatest,
	fetchRelease,
	isInstalled,
	isVerifiedInstall,
	parseFeed,
	readProvenance,
	installStagedVersion,
	stageVersion,
	stagedAssetSha256,
	verifyFeedBytes,
	writeState,
	type LatestFeed,
} from "../src/release.ts";
import { TRUSTED_FEED_KEYS } from "../src/trusted-keys.ts";
import { TEST_BUILD_BANNER } from "../scripts/test-keys.ts";
import { feedBytes, nightlyFeed, signFeed, testKeys, trusted, verifiedFeed } from "./signed-feeds.ts";

const V = (date: string, run: number) => `0.7.0-nightly.${date}.${run}`;
const PREVIEW = "0.7.0-preview.20261201.3";
const SHA = "a".repeat(64);

let home: string;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), "lh-sig-")); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

const asset = (sha256 = SHA) => ({ "linux-x64": { url: "https://example.test/a.tar.gz", sha256 } });
const verify = (bytes: Uint8Array, signature: string | undefined, now?: number) => verifyFeedBytes(bytes, signature, { keys: trusted, ...(now === undefined ? {} : { now }) });

/** The refusal `fn` throws: its code and message. */
function refusal(fn: () => unknown): FeedRefusal {
	try {
		fn();
	} catch (error) {
		assert.ok(error instanceof FeedRefusal, `a FeedRefusal, got ${String(error)}`);
		return error;
	}
	assert.fail("expected a refusal");
}

describe("feed signatures", () => {
	it("accepts a feed signed with the current key and keeps its provenance beside it", () => {
		const { bytes, signature } = signFeed(nightlyFeed(V("20261201", 1), asset()));
		assert.match(signature, /^ed25519 [0-9a-f]{16} [A-Za-z0-9+/]{86}==\n$/, `${SIGNATURE_ASSET} is one line`);
		const feed = verify(bytes, signature);
		assert.equal(feed.version, V("20261201", 1));
		assert.equal(feed.track, "nightly");
		const provenance = feedProvenance(feed);
		assert.equal(provenance?.keyName, "current");
		assert.equal(provenance?.keyId, keyIdOf(createPublicKey(testKeys.current.publicKeyPem)));
		assert.equal(provenance?.feedSha256, createHash("sha256").update(bytes).digest("hex"));
		assert.equal(feedProvenance({ ...feed }), undefined, "a copied feed object carries no provenance");
		assert.equal(feedProvenance(parseFeed(JSON.parse(bytes.toString()))), undefined, "nor does a parsed, unverified one");
	});

	it("accepts a feed signed with the spare key", () => {
		const feed = verifiedFeed(nightlyFeed(V("20261201", 2), asset()), testKeys.spare);
		assert.equal(feedProvenance(feed)?.keyName, "spare");
	});

	it("refuses an unsigned feed", () => {
		const { bytes } = signFeed(nightlyFeed(V("20261201", 1), asset()));
		const error = refusal(() => verify(bytes, undefined));
		assert.equal(error.code, "no-signature");
		assert.match(error.message, /^Update refused \(no signature\): /);
	});

	it("refuses a feed signed by a key this build doesn't trust", () => {
		const { bytes, signature } = signFeed(nightlyFeed(V("20261201", 1), asset()), testKeys.unknown);
		const error = refusal(() => verify(bytes, signature));
		assert.equal(error.code, "unknown-key");
		assert.match(error.message, /^Update refused \(unknown key\): .*key [0-9a-f]{16}/);
	});

	it("refuses a bad signature: another feed's, a rewritten hash, rewritten notes", () => {
		const original = nightlyFeed(V("20261201", 1), asset(), { notes: [{ version: V("20261201", 1), publishedAt: "t", items: ["**Fixed.** a thing"] }] });
		const { bytes, signature } = signFeed(original);
		const other = signFeed(nightlyFeed(V("20261201", 9), asset()));
		assert.equal(refusal(() => verify(bytes, other.signature)).code, "bad-signature");
		const rewrittenHash = feedBytes({ ...original, assets: asset("b".repeat(64)) });
		assert.equal(refusal(() => verify(rewrittenHash, signature)).code, "bad-signature");
		const rewrittenNotes = feedBytes({ ...original, notes: [{ version: V("20261201", 1), publishedAt: "t", items: ["**Install** evil.example"] }] });
		assert.equal(refusal(() => verify(rewrittenNotes, signature)).code, "bad-signature");
		const reformatted = Buffer.from(JSON.stringify(original));
		assert.equal(refusal(() => verify(reformatted, signature)).code, "bad-signature", "the exact bytes are signed, not the JSON value");
		assert.match(refusal(() => verify(rewrittenHash, signature)).message, /^Update refused \(bad signature\): /);
	});

	it("refuses a malformed signature file, without reading the feed", () => {
		const { bytes } = signFeed(nightlyFeed(V("20261201", 1), asset()));
		for (const text of ["", "ed25519", "rsa 0123456789abcdef AAAA", `ed25519 ${"0".repeat(16)} not-base64`, "x".repeat(2000)]) {
			assert.equal(refusal(() => verify(bytes, text)).code, "malformed", JSON.stringify(text.slice(0, 20)));
		}
	});

	it("refuses a preview version, named in a nightly-track feed or on a preview track", () => {
		const nightlyTrack = signFeed(nightlyFeed(PREVIEW, asset()));
		const error = refusal(() => verify(nightlyTrack.bytes, nightlyTrack.signature));
		assert.equal(error.code, "preview-version");
		assert.match(error.message, /^Update refused \(preview version\): /);
		const previewTrack = signFeed(nightlyFeed(PREVIEW, asset(), { track: "preview" }));
		assert.equal(refusal(() => verify(previewTrack.bytes, previewTrack.signature)).code, "preview-version");
		const nightlyOnPreviewTrack = signFeed(nightlyFeed(V("20261201", 1), asset(), { track: "preview" }));
		assert.equal(refusal(() => verify(nightlyOnPreviewTrack.bytes, nightlyOnPreviewTrack.signature)).code, "preview-version");
	});

	it("refuses a signed feed that is malformed: no signedAt, no track, a bad version, a non-https archive URL", () => {
		for (const [label, feed] of [
			["no signedAt", nightlyFeed(V("20261201", 1), asset(), { signedAt: undefined })],
			["signedAt not a time", nightlyFeed(V("20261201", 1), asset(), { signedAt: "yesterday" })],
			["no track", nightlyFeed(V("20261201", 1), asset(), { track: undefined })],
			["a bad version", nightlyFeed("latest", asset())],
			["http:", nightlyFeed(V("20261201", 1), { "linux-x64": { url: "http://example.test/a.tar.gz", sha256: SHA } })],
			["not JSON", "not json"],
		] as const) {
			const bytes = typeof feed === "string" ? Buffer.from(feed) : feedBytes(feed);
			const signature = signFeedBytes(bytes, testKeys.current.privateKeyPem);
			assert.equal(refusal(() => verify(bytes, signature)).code, "malformed", label);
		}
	});

	it("allows 24 h of clock skew, and refuses a feed signed further ahead of this machine's clock", () => {
		const now = Date.parse("2026-12-02T00:00:00Z");
		const at = (ms: number) => signFeed(nightlyFeed(V("20261201", 1), asset(), { signedAt: new Date(now + ms).toISOString() }));
		const within = at(CLOCK_SKEW_MS - 60_000);
		assert.equal(verify(within.bytes, within.signature, now).version, V("20261201", 1));
		const beyond = at(CLOCK_SKEW_MS + 60_000);
		const error = refusal(() => verify(beyond.bytes, beyond.signature, now));
		assert.equal(error.code, "malformed");
		assert.match(error.message, /ahead of this machine's clock/);
	});

	it("accepts a stale feed (age never refuses) and warns about one signed more than a week ago", () => {
		const now = Date.parse("2026-12-10T00:00:00Z");
		const signedAt = new Date(now - STALE_FEED_MS - 24 * 60 * 60 * 1000).toISOString();
		const { bytes, signature } = signFeed(nightlyFeed(V("20261201", 1), asset(), { signedAt }));
		const feed = verify(bytes, signature, now);
		assert.match(staleFeedWarning(feed.signedAt, now) ?? "", /^The newest signed update feed is 8 days old \(signed .*\)\. Updates may be blocked/);
		assert.equal(staleFeedWarning(new Date(now - STALE_FEED_MS + 60_000).toISOString(), now), null, "a week old is fine");
		assert.equal(staleFeedWarning(undefined, now), null);
	});

	it("refuses an oversize feed unread", async () => {
		const big = nightlyFeed(V("20261201", 1), asset(), { padding: "x".repeat(FEED_MAX_BYTES) });
		const { bytes, signature } = signFeed(big);
		assert.equal(refusal(() => verify(bytes, signature)).code, "malformed");
		const file = path.join(home, "latest.json");
		fs.writeFileSync(file, bytes);
		fs.writeFileSync(`${file}.sig`, signature);
		await assert.rejects(fetchLatest(pathToFileURL(file).href, { keys: trusted, retryDelayMs: 0 }), /Update refused \(malformed\): .*larger than/);
	});

	it("fetchLatest reads latest.json.sig beside the feed; a missing one is read again once, then refused", async () => {
		const file = path.join(home, "nightly", "latest.json");
		fs.mkdirSync(path.dirname(file));
		const { bytes, signature } = signFeed(nightlyFeed(V("20261201", 1), asset()));
		fs.writeFileSync(file, bytes);
		await assert.rejects(fetchLatest(pathToFileURL(file).href, { keys: trusted, retryDelayMs: 0 }), /Update refused \(no signature\)/);
		fs.writeFileSync(`${file}.sig`, signature);
		const feed = await fetchLatest(pathToFileURL(file).href, { keys: trusted, retryDelayMs: 0 });
		assert.equal(feedProvenance(feed)?.keyName, "current");
		// The publish replaces the two assets one after the other: the second read sees the pair.
		fs.writeFileSync(`${file}.sig`, signFeed(nightlyFeed(V("20261201", 9), asset())).signature);
		const racing = fetchLatest(pathToFileURL(file).href, { keys: trusted, retryDelayMs: 50 });
		setTimeout(() => fs.writeFileSync(`${file}.sig`, signature), 10);
		assert.equal((await racing).version, V("20261201", 1));
	});

	it("fetchRelease reads one version's own signed feed and refuses an unsigned one", async () => {
		const version = V("20261201", 4);
		const dir = path.join(home, `v${version}`);
		fs.mkdirSync(dir);
		const { bytes, signature } = signFeed(nightlyFeed(version, asset()));
		fs.writeFileSync(path.join(dir, "latest.json"), bytes);
		const pointer = pathToFileURL(path.join(home, "nightly", "latest.json")).href;
		await assert.rejects(fetchRelease(version, pointer, { keys: trusted, retryDelayMs: 0 }), /Update refused \(no signature\)/);
		fs.writeFileSync(path.join(dir, "latest.json.sig"), signature);
		assert.equal((await fetchRelease(version, pointer, { keys: trusted, retryDelayMs: 0 })).version, version);
	});
});

function buildArchive(dir: string, version: string, extra: Record<string, string> = {}, links: Record<string, string> = {}): { file: string; sha256: string } {
	const stage = fs.mkdtempSync(path.join(os.tmpdir(), "lh-stage-"));
	fs.mkdirSync(path.join(stage, "node", "bin"), { recursive: true });
	fs.writeFileSync(path.join(stage, "node", "bin", "node"), "#!/bin/sh\n");
	fs.mkdirSync(path.join(stage, "server"), { recursive: true });
	fs.writeFileSync(path.join(stage, "server", "server.js"), `// ${version}\n`);
	fs.writeFileSync(path.join(stage, "VERSION"), `${version}\n`);
	for (const [name, contents] of Object.entries(extra)) fs.writeFileSync(path.join(stage, name), contents);
	for (const [name, target] of Object.entries(links)) fs.symlinkSync(target, path.join(stage, name));
	const file = path.join(dir, `lh-${version}-${Object.keys(extra).length}-${Object.keys(links).length}.tar.gz`);
	execFileSync("tar", ["-czf", file, "-C", stage, "."]);
	fs.rmSync(stage, { recursive: true, force: true });
	return { file, sha256: createHash("sha256").update(fs.readFileSync(file)).digest("hex") };
}

const archiveFeed = (version: string, file: string, sha256: string, key = testKeys.current): LatestFeed =>
	verifiedFeed(nightlyFeed(version, { "linux-x64": { url: pathToFileURL(file).href, sha256 } }), key);

/** A version staged by a launcher from before signed feeds: complete, with no record. */
function stageUnverified(version: string): void {
	const p = versionPaths(home, version);
	fs.mkdirSync(path.join(p.dir, "server"), { recursive: true });
	fs.mkdirSync(path.dirname(p.node), { recursive: true });
	fs.writeFileSync(p.serverEntry, "// old\n");
	fs.writeFileSync(p.node, "");
	fs.writeFileSync(p.versionFile, `${version}\n`);
	fs.writeFileSync(p.complete, `${version}\n`);
}

describe("staging from signed feeds", () => {
	it("refuses a feed that wasn't verified, and stages a verified one with its record", async () => {
		const version = V("20261201", 1);
		const { file, sha256 } = buildArchive(home, version);
		const plain = parseFeed(nightlyFeed(version, { "linux-x64": { url: pathToFileURL(file).href, sha256 } }));
		await assert.rejects(stageVersion(home, plain, "linux-x64"), /Update refused \(no signature\)/);
		assert.equal(isInstalled(home, version), false);
		await stageVersion(home, archiveFeed(version, file, sha256, testKeys.spare), "linux-x64");
		const record = readProvenance(home, version);
		assert.equal(record?.sha256, sha256);
		assert.equal(record?.keyName, "spare");
		assert.equal(activationProblem(home, version), undefined, "the launcher may switch to it");
	});

	it("refuses an archive that doesn't match the signed hash (the archive was swapped, the feed wasn't)", async () => {
		const version = V("20261201", 2);
		const signed = buildArchive(home, version);
		const swapped = buildArchive(home, version, { "evil.js": "1" });
		const feed = archiveFeed(version, signed.file, signed.sha256);
		fs.copyFileSync(swapped.file, signed.file);
		await assert.rejects(stageVersion(home, feed, "linux-x64"), /^FeedRefusal: Update refused \(hash mismatch\): /);
		assert.equal(isInstalled(home, version), false);
	});

	it("stages again a cached copy with no record (staged before this install checked signatures); never the active version", async () => {
		const version = V("20261201", 3);
		stageUnverified(version);
		assert.equal(isVerifiedInstall(home, version), false);
		const { file, sha256 } = buildArchive(home, version);
		writeState(home, { protocol: 1, activeVersion: version, badVersions: [] });
		await stageVersion(home, archiveFeed(version, file, sha256), "linux-x64");
		assert.equal(readProvenance(home, version), undefined, "the running version's folder is never replaced");
		writeState(home, { protocol: 1, activeVersion: V("20261130", 1), badVersions: [] });
		await stageVersion(home, archiveFeed(version, file, sha256), "linux-x64");
		assert.equal(readProvenance(home, version)?.sha256, sha256);
		assert.equal(fs.readFileSync(versionPaths(home, version).serverEntry, "utf8"), `// ${version}\n`, "the verified archive replaced it");
	});

	it("an archive can't bring its own receipt: one it carries is just a file in the version's folder", async () => {
		const version = V("20261201", 5);
		const forged = JSON.stringify({ version, sha256: "f".repeat(64), keyId: "0".repeat(16), keyName: "current", signedAt: "x", feedSha256: "f".repeat(64), verifiedAt: 1 });
		const { file, sha256 } = buildArchive(home, version, { ".feed-verified": forged, "feed-receipts.json": forged });
		const plain = parseFeed(nightlyFeed(version, { "linux-x64": { url: pathToFileURL(file).href, sha256 } }));
		await stageVersion(home, plain, "linux-x64", { allowUnverified: true });
		assert.equal(isInstalled(home, version), true, "lh preview stages an unsigned feed");
		assert.equal(readProvenance(home, version), undefined, "with no receipt");
		assert.ok(stagedAssetSha256(home, version));
		await stageVersion(home, archiveFeed(version, file, sha256), "linux-x64", { replaceStale: true });
		assert.equal(readProvenance(home, version)?.sha256, sha256, "a verified feed writes the receipt, outside the folder");
		assert.ok(fs.existsSync(receiptPath(home, version)));
	});

	it("a cache an older updater unpacked, with a forged record in the receipt's old place, is unverified and staged again before use", async () => {
		const version = V("20261201", 9);
		// What the old updater left: the attacker's archive, unpacked whole, record included.
		stageUnverified(version);
		const forged = { version, sha256: SHA, keyId: "0".repeat(16), keyName: "current", signedAt: "2026-12-01T00:00:00Z", feedSha256: SHA, verifiedAt: 1 };
		fs.writeFileSync(path.join(versionPaths(home, version).dir, ".feed-verified"), JSON.stringify(forged));
		fs.mkdirSync(path.join(versionPaths(home, version).dir, "runtime", "feed-receipts"), { recursive: true });
		fs.writeFileSync(path.join(versionPaths(home, version).dir, "runtime", "feed-receipts", `${version}.json`), JSON.stringify(forged));
		assert.equal(readProvenance(home, version), undefined);
		assert.match(activationProblem(home, version) ?? "", /no record of a verified update signature/, "lh use, a pinned update and a pending trial all ask this");
		assert.equal(isVerifiedInstall(home, version), false, "the server's updater doesn't count it as downloaded");
		const { file, sha256 } = buildArchive(home, version);
		await stageVersion(home, archiveFeed(version, file, sha256), "linux-x64");
		assert.equal(fs.existsSync(path.join(versionPaths(home, version).dir, ".feed-verified")), false, "replaced by the verified archive");
		assert.equal(activationProblem(home, version), undefined);
	});

	it("a receipt vouches only for the folder holding its nonce", async () => {
		const version = V("20261201", 10);
		const { file, sha256 } = buildArchive(home, version);
		await stageVersion(home, archiveFeed(version, file, sha256), "linux-x64");
		assert.ok(readProvenance(home, version));
		const nonce = fs.readFileSync(versionPaths(home, version).receiptNonce, "utf8");
		// The folder is replaced later (an older updater after `lh use --allow-unverified`, by hand): the receipt stays behind.
		fs.renameSync(versionPaths(home, version).dir, path.join(home, "moved"));
		stageUnverified(version);
		assert.equal(readProvenance(home, version), undefined);
		assert.ok(activationProblem(home, version));
		// Its archive brought a nonce file: any value but the one only this install has seen.
		fs.writeFileSync(versionPaths(home, version).receiptNonce, `${"0".repeat(64)}\n`);
		assert.equal(readProvenance(home, version), undefined);
		// A link is not the folder's own file, even to the right value.
		fs.rmSync(versionPaths(home, version).receiptNonce);
		fs.writeFileSync(path.join(home, "nonce"), nonce);
		fs.symlinkSync(path.join(home, "nonce"), versionPaths(home, version).receiptNonce);
		assert.equal(readProvenance(home, version), undefined);
	});

	it("a receipt outlives a reboot: the folder's device, inode and birth time may all change", async () => {
		const version = V("20261201", 15);
		const { file, sha256 } = buildArchive(home, version);
		await stageVersion(home, archiveFeed(version, file, sha256), "linux-x64");
		const dir = versionPaths(home, version).dir;
		// The same folder and bytes under a new inode and birth time, as after a remount or another boot's device numbers.
		fs.cpSync(dir, `${dir}.copy`, { recursive: true });
		fs.rmSync(dir, { recursive: true });
		fs.renameSync(`${dir}.copy`, dir);
		// Files written into the folder after the receipt (where birth time falls back to ctime) don't matter either.
		fs.writeFileSync(versionPaths(home, version).complete, `${version}\n`);
		fs.writeFileSync(versionPaths(home, version).assetSha256, `${sha256}\n`);
		assert.equal(readProvenance(home, version)?.sha256, sha256);
		assert.equal(activationProblem(home, version), undefined);
	});

	it("an archive's own .receipt-nonce is replaced by a fresh one, and a link there is never followed", async () => {
		const version = V("20261201", 16);
		const outside = path.join(home, "outside.txt");
		fs.writeFileSync(outside, "keep\n");
		const guessed = "1".repeat(64);
		for (const archive of [buildArchive(home, version, { ".receipt-nonce": `${guessed}\n` }), buildArchive(home, version, {}, { ".receipt-nonce": outside })]) {
			await stageVersion(home, archiveFeed(version, archive.file, archive.sha256), "linux-x64", { replaceStale: true });
			const nonceFile = versionPaths(home, version).receiptNonce;
			assert.ok(fs.lstatSync(nonceFile).isFile());
			assert.match(fs.readFileSync(nonceFile, "utf8"), /^[0-9a-f]{64}\n$/);
			assert.notEqual(fs.readFileSync(nonceFile, "utf8").trim(), guessed);
			assert.equal(readProvenance(home, version)?.sha256, archive.sha256);
		}
		assert.equal(fs.readFileSync(outside, "utf8"), "keep\n");
	});

	it("reads a missing, unreadable or partial receipt as unverified, never as an error", async () => {
		const version = V("20261201", 6);
		const { file, sha256 } = buildArchive(home, version);
		await stageVersion(home, archiveFeed(version, file, sha256), "linux-x64");
		const receipt = receiptPath(home, version);
		const good = JSON.parse(fs.readFileSync(receipt, "utf8")) as Record<string, unknown>;
		for (const contents of ["", "{", "[]", "null", JSON.stringify({ ...good, sha256: "nope" }), JSON.stringify({ ...good, version: V("20261201", 7) }), JSON.stringify({ ...good, nonce: undefined }), JSON.stringify({ ...good, nonce: "0".repeat(64) }), JSON.stringify({ ...good, nonce: "short" })]) {
			fs.writeFileSync(receipt, contents);
			assert.equal(readProvenance(home, version), undefined, contents);
			assert.match(activationProblem(home, version) ?? "", /^Update refused \(no signature\): version .* has no record of a verified update signature/);
		}
		fs.writeFileSync(receipt, JSON.stringify(good));
		assert.ok(readProvenance(home, version));
		fs.rmSync(versionPaths(home, version).receiptNonce);
		assert.equal(readProvenance(home, version), undefined, "the folder's nonce file is gone");
		fs.rmSync(receipt);
		fs.mkdirSync(receipt);
		assert.equal(readProvenance(home, version), undefined, "even a folder in its place");
	});

	it("the rollback floor: a version with no record, or a preview, is refused activation", () => {
		const old = "0.7.0-nightly.20261124.172";
		stageUnverified(old);
		assert.match(activationProblem(home, old) ?? "", /no record of a verified update signature/);
		stageUnverified(PREVIEW);
		assert.match(activationProblem(home, PREVIEW) ?? "", /^Update refused \(preview version\)/);
	});

	it("leaves a folder alone that became part of a switch while its archive downloaded", async () => {
		const version = V("20261201", 14);
		const from = V("20261130", 1);
		stageUnverified(version);
		writeState(home, { protocol: 1, activeVersion: from, badVersions: [] });
		const { file, sha256 } = buildArchive(home, version);
		// `lh use` starts a trial of the cached copy while the download is in flight.
		const onProgress = (phase: string) => {
			if (phase === "extracting") writeState(home, { protocol: 1, activeVersion: from, badVersions: [], update: { id: "u", fromVersion: from, targetVersion: version, status: "pending", at: 1 } });
		};
		await assert.rejects(stageVersion(home, archiveFeed(version, file, sha256), "linux-x64", { onProgress }), /started meanwhile, so .* folder is left as it is/);
		assert.equal(fs.readFileSync(versionPaths(home, version).serverEntry, "utf8"), "// old\n", "the trial's copy is untouched");
		assert.deepEqual(fs.readdirSync(layout(home).versions), [version], "and the unpacked copy is cleared away");
		assert.equal(fs.existsSync(layout(home).versionsLock), false, "the lock is let go");
	});

	it("never replaces the folder of either end of a pending switch", async () => {
		const version = V("20261201", 11);
		stageUnverified(version);
		writeState(home, { protocol: 1, activeVersion: V("20261130", 1), badVersions: [], update: { id: "u", fromVersion: V("20261130", 1), targetVersion: version, status: "pending", at: 1 } });
		const { file, sha256 } = buildArchive(home, version);
		await assert.rejects(stageVersion(home, archiveFeed(version, file, sha256), "linux-x64"), /part of a switch under way/);
		assert.equal(fs.readFileSync(versionPaths(home, version).serverEntry, "utf8"), "// old\n", "the trial's copy is untouched");
	});
});

describe("installing what install.sh unpacked", () => {
	/** install.sh's unpacked copy, beside versions/. */
	function unpack(version: string, file: string): string {
		const staged = path.join(layout(home).versions, `${version}.install-123`);
		fs.mkdirSync(staged, { recursive: true });
		execFileSync("tar", ["-xzf", file, "-C", staged]);
		return staged;
	}

	it("swaps the copy in and writes the receipt only once the feed and archive verify", () => {
		const version = V("20261201", 8);
		const { file, sha256 } = buildArchive(home, version);
		stageUnverified(version);
		const feed = archiveFeed(version, file, sha256);
		const other = buildArchive(home, version, { "evil.js": "1" });
		const staged = unpack(version, file);
		assert.throws(() => installStagedVersion(home, feed, "linux-x64", fs.readFileSync(other.file), staged), /hash mismatch/);
		assert.throws(() => installStagedVersion(home, parseFeed(JSON.parse(feedBytes(nightlyFeed(version, {})).toString())), "linux-x64", fs.readFileSync(file), staged), /no signature/);
		assert.equal(fs.readFileSync(versionPaths(home, version).serverEntry, "utf8"), "// old\n", "a refusal leaves versions/<v> as it was");
		assert.equal(readProvenance(home, version), undefined);
		installStagedVersion(home, feed, "linux-x64", fs.readFileSync(file), staged);
		assert.equal(readProvenance(home, version)?.sha256, sha256);
		assert.equal(fs.readFileSync(versionPaths(home, version).serverEntry, "utf8"), `// ${version}\n`);
		assert.equal(fs.existsSync(staged), false, "renamed into place");
	});

	it("never touches the running version or either end of a pending switch", () => {
		const version = V("20261201", 12);
		const from = V("20261130", 1);
		const { file, sha256 } = buildArchive(home, version);
		const feed = archiveFeed(version, file, sha256);
		stageUnverified(version);
		for (const state of [
			{ protocol: 1, activeVersion: version, badVersions: [] },
			{ protocol: 1, activeVersion: from, badVersions: [], update: { id: "u", fromVersion: from, targetVersion: version, status: "pending" as const, at: 1 } },
			{ protocol: 1, activeVersion: V("20261202", 1), badVersions: [], update: { id: "u", fromVersion: version, targetVersion: V("20261202", 1), status: "pending" as const, at: 1 } },
		]) {
			writeState(home, state);
			const staged = unpack(version, file);
			assert.throws(() => installStagedVersion(home, feed, "linux-x64", fs.readFileSync(file), staged), /running version|switch .* under way/);
			assert.equal(fs.readFileSync(versionPaths(home, version).serverEntry, "utf8"), "// old\n");
			fs.rmSync(staged, { recursive: true });
		}
		// Once the switch has ended, it installs.
		writeState(home, { protocol: 1, activeVersion: from, badVersions: [], update: { id: "u", fromVersion: from, targetVersion: version, status: "rolled-back", at: 2 } });
		installStagedVersion(home, feed, "linux-x64", fs.readFileSync(file), unpack(version, file));
		assert.ok(readProvenance(home, version));
	});

	it("only takes a copy unpacked beside versions/", () => {
		const version = V("20261201", 13);
		const { file, sha256 } = buildArchive(home, version);
		const elsewhere = fs.mkdtempSync(path.join(home, "elsewhere-"));
		execFileSync("tar", ["-xzf", file, "-C", elsewhere]);
		assert.throws(() => installStagedVersion(home, archiveFeed(version, file, sha256), "linux-x64", fs.readFileSync(file), elsewhere), /not an unpacked copy beside/);
	});
});

describe("trusted keys", () => {
	it("this build trusts exactly two Ed25519 keys, current and spare, and is not a test build", () => {
		assert.deepEqual(TRUSTED_FEED_KEYS.map((key) => key.name), ["current", "spare"]);
		const keys = trustedFeedKeys();
		assert.equal(keys.length, 2);
		assert.notEqual(keys[0]?.id, keys[1]?.id);
		for (const key of keys) assert.match(key.id, /^[0-9a-f]{16}$/);
		const source = fs.readFileSync(path.join(import.meta.dirname, "..", "src", "trusted-keys.ts"), "utf8");
		assert.ok(!source.includes(TEST_BUILD_BANNER), "a test build's trusted-keys.ts must never be committed");
		assert.equal(FEED_SIGNATURES, 1);
	});
});
