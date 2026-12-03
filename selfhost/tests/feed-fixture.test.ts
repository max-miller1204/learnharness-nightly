/**
 * The feed fixture (selfhost/scripts/feed-fixture.ts) that manual and e2e
 * checks of signed updates run against: each case gets the verdict its name
 * promises from the real verifier, and its HTTPS server serves the GitHub
 * release layout to curl, install.sh and Node.
 */
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, describe, it } from "node:test";
import { isFeedRefusal, loadFeedKeys, type FeedKey } from "../src/feed-signature.ts";
import { currentArch, fetchLatest, readProvenance, stageVersion, type LatestFeed } from "../src/release.ts";
import { publish, resolveDownload, serve, writeKeys, type FixtureCase } from "../scripts/feed-fixture.ts";
import { readTestKeys, trustedTestKeys, writeTestLauncher } from "../scripts/test-keys.ts";

const ARCH = currentArch();
const SKIP = ARCH ? false : "this platform has no self-hosted builds";
const A = "0.7.0-nightly.20261201.1";
const B = "0.7.0-nightly.20261201.2";
const C = "0.7.0-nightly.20261201.3";

let dir: string;
let keys: FeedKey[];
before(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-fixture-test-"));
	keys = loadFeedKeys(trustedTestKeys(writeKeys(dir)));
});
after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

/** curl, without blocking this process's event loop (the fixture server runs in it). */
const curl = (...args: string[]) => new Promise<{ code: number; stdout: Buffer }>((resolve) => {
	execFile("curl", args, { encoding: "buffer" }, (error, stdout) => resolve({ code: error ? 1 : 0, stdout }));
});

const fileBase = () => pathToFileURL(dir).href;
const feedUrl = (tag: string, base = fileBase()) => `${base}/releases/download/${tag}/latest.json`;

describe("feed fixture", { skip: SKIP }, () => {
	const verdicts: [FixtureCase, string, string | null][] = [
		["signed", A, null],
		["spare", B, null],
		["stale", C, null],
		["unsigned", A, "no-signature"],
		["unknown-key", A, "unknown-key"],
		["hash-rewritten", A, "bad-signature"],
		["preview", "0.7.0-preview.20261201.9", "preview-version"],
	];
	for (const [kind, version, refusal] of verdicts) {
		it(`${kind}: ${refusal ? `refused (${refusal})` : "verifies"}`, async () => {
			publish({ dir, version, case: kind, baseUrl: fileBase() });
			const reading = fetchLatest(feedUrl(`v${version}`), { keys, retryDelayMs: 0 });
			if (refusal) {
				await assert.rejects(reading, (error: unknown) => isFeedRefusal(error) && error.code === refusal);
				return;
			}
			const feed = await reading;
			assert.equal(feed.version, version);
			if (kind === "stale") assert.ok(Date.now() - Date.parse(feed.signedAt ?? "") > 7 * 24 * 60 * 60 * 1000);
		});
	}

	it("versions A < B < C stage from their launcher-only archives; a swapped archive is refused", async () => {
		const home = fs.mkdtempSync(path.join(dir, "home-"));
		for (const version of [A, B, C]) {
			publish({ dir, version, case: "signed", baseUrl: fileBase() });
			const feed: LatestFeed = await fetchLatest(feedUrl(`v${version}`), { keys });
			await stageVersion(home, feed, ARCH!);
			assert.equal(readProvenance(home, version)?.keyName, "current");
			assert.equal(fs.readFileSync(path.join(home, "runtime", "versions", version, "VERSION"), "utf8").trim(), version);
		}
		const swapped = "0.7.0-nightly.20261201.4";
		publish({ dir, version: swapped, case: "archive-swapped", baseUrl: fileBase() });
		const feed = await fetchLatest(feedUrl(`v${swapped}`), { keys });
		await assert.rejects(stageVersion(home, feed, ARCH!), (error: unknown) => isFeedRefusal(error) && error.code === "hash-mismatch");
	});

	it("only serves release downloads under its folder", () => {
		publish({ dir, version: A, case: "signed", pointer: true, baseUrl: fileBase() });
		assert.equal(resolveDownload(dir, "/fixture/learnharness/releases/download/nightly/latest.json"), path.join(dir, "releases", "download", "nightly", "latest.json"));
		for (const bad of ["/fixture/learnharness/releases/download/nightly/../../../test-keys.json", "/fixture/learnharness/releases/download/%2e%2e/test-keys.json", "/test-keys.json", "/a/b/releases/download/nightly/missing"]) {
			assert.equal(resolveDownload(dir, bad), undefined, bad);
		}
	});

	describe("over HTTPS", () => {
		let base: string;
		let certFile: string;
		let server: ReturnType<typeof serve>;
		before(async () => {
			server = serve(dir, 0, () => {});
			await new Promise<void>((resolve) => server.once("listening", resolve));
			base = `https://localhost:${(server.address() as AddressInfo).port}/fixture/learnharness`;
			certFile = path.join(dir, "tls", "cert.pem");
		});
		after(() => { server.close(); });

		it("serves the pointer to curl, and 404s what isn't there", async () => {
			publish({ dir, version: A, case: "signed", pointer: true, baseUrl: base });
			const { stdout } = await curl("-fsS", "--cacert", certFile, feedUrl("nightly", base));
			assert.deepEqual(stdout, fs.readFileSync(path.join(dir, "releases", "download", "nightly", "latest.json")));
			assert.notEqual((await curl("-fsS", "--cacert", certFile, `${base}/releases/download/nightly/missing.json`)).code, 0);
		});

		it("Node verifies the feed through it with NODE_EXTRA_CA_CERTS", async () => {
			publish({ dir, version: B, case: "spare", pointer: true, baseUrl: base });
			const script = [
				`import { fetchLatest } from ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, "..", "src", "release.ts")).href)};`,
				`import { loadFeedKeys } from ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, "..", "src", "feed-signature.ts")).href)};`,
				`import { readTestKeys, trustedTestKeys } from ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, "..", "scripts", "test-keys.ts")).href)};`,
				`const feed = await fetchLatest(${JSON.stringify(feedUrl("nightly", base))}, { keys: loadFeedKeys(trustedTestKeys(readTestKeys(${JSON.stringify(path.join(dir, "test-keys.json"))}))) });`,
				"process.stdout.write(feed.version);",
			].join("\n");
			const output = await new Promise<string>((resolve, reject) => {
				execFile(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, NODE_EXTRA_CA_CERTS: certFile }, encoding: "utf8" }, (error, stdout, stderr) => (error ? reject(new Error(stderr)) : resolve(stdout)));
			});
			assert.equal(output, B);
		});

		it("the stamped install.sh installs from it", async () => {
			// In place of a test build: a test-key launcher for `__install`; other commands (`up`
			// would install a service) are only recorded.
			const archives = fs.mkdtempSync(path.join(dir, "archives-"));
			const stage = fs.mkdtempSync(path.join(dir, "stage-"));
			fs.writeFileSync(path.join(stage, "VERSION"), `${C}\n`);
			writeTestLauncher(path.join(stage, "selfhost"), trustedTestKeys(readTestKeys(path.join(dir, "test-keys.json"))));
			fs.writeFileSync(path.join(stage, "lh"), [
				"#!/bin/sh",
				`echo "$*" >> "${path.join(dir, "calls")}"`,
				`case "$1" in __install) exec "${process.execPath}" --disable-warning=ExperimentalWarning "$(dirname "$0")/selfhost/lh.ts" "$@" ;; esac`,
				"",
			].join("\n"), { mode: 0o755 });
			execFileSync("tar", ["-czf", path.join(archives, `learnharness-${C}-${ARCH}.tar.gz`), "-C", stage, "."]);
			publish({ dir, version: C, case: "signed", pointer: true, archives, baseUrl: base });
			const installer = path.join(dir, "install.sh");
			assert.equal((await curl("-fsS", "--cacert", certFile, "-o", installer, `${base}/releases/download/nightly/install.sh`)).code, 0);
			const lhHome = path.join(dir, "lhhome");
			const result = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
				execFile("/bin/sh", [installer], {
					env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, LH_HOME: lhHome, LH_FEED_URL: feedUrl("nightly", base), LH_YES: "1", CURL_CA_BUNDLE: certFile, NODE_ENV: "test" },
					encoding: "utf8",
				}, (error, _stdout, stderr) => resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stderr }));
			});
			assert.equal(result.code, 0, result.stderr);
			const archive = fs.readFileSync(path.join(dir, "releases", "download", `v${C}`, `learnharness-${C}-${ARCH}.tar.gz`));
			assert.equal(createHash("sha256").update(archive).digest("hex"), JSON.parse(fs.readFileSync(path.join(dir, "releases", "download", "nightly", "latest.json"), "utf8")).assets[ARCH!].sha256);
			assert.match(fs.readFileSync(path.join(dir, "calls"), "utf8"), /^__install --feed=/);
			assert.equal(readProvenance(lhHome, C)?.keyName, "current", "installed, with its receipt");
		});
	});
});
