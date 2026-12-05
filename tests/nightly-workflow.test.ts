/**
 * The nightly's feed signing (docs/decisions/0001-signed-self-host-updates.md,
 * invariant I2): parses .github/workflows/nightly.yml and holds the signing
 * job to running no repo or build code and reading no release data, then runs
 * its inline script for real with a throwaway key: it recomputes every archive
 * hash from this run's archives before it signs, and refuses a feed that
 * doesn't match them.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { feedProvenance, verifyFeedBytes } from "../selfhost/src/release.ts";
import { testKeys, trusted } from "../selfhost/tests/signed-feeds.ts";

const require = createRequire(import.meta.url);
const yaml = require("js-yaml") as { load(source: string): unknown };

type Step = { name?: string; uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, string>; shell?: string; "working-directory"?: string };
type Job = { name?: string; needs?: string[]; if?: string; environment?: unknown; permissions?: unknown; steps: Step[]; env?: Record<string, string>; defaults?: unknown; container?: unknown; services?: unknown; uses?: string };
type Workflow = { jobs: Record<string, Job>; env?: Record<string, string>; defaults?: unknown };

const REPO = path.resolve(import.meta.dirname, "..");
const workflowText = (name: string) => fs.readFileSync(path.join(REPO, ".github", "workflows", name), "utf8");
const nightly = yaml.load(workflowText("nightly.yml")) as Workflow;
const sign = nightly.jobs.sign!;

/** The signing step's script: the heredoc body of its `node <<'EOF'` run. */
function signingScript(): string {
	const runs = sign.steps.filter((step) => step.run !== undefined);
	assert.equal(runs.length, 1, "one run step");
	const lines = runs[0]!.run!.split("\n");
	assert.equal(lines[0], "node <<'EOF'", "the script is inline, read by node from stdin");
	const end = lines.indexOf("EOF");
	assert.ok(end > 0, "the heredoc ends");
	assert.ok(lines.slice(end + 1).every((line) => line.trim() === ""), "nothing runs after the script");
	return lines.slice(1, end).join("\n");
}

describe("the nightly's signing job", () => {
	it("is its own job in the release-signing environment, with no token permissions, after this run's bundle and feed entry", () => {
		assert.ok(sign, "nightly.yml has a `sign` job");
		assert.equal(sign.environment, "release-signing");
		assert.deepEqual(sign.permissions, {});
		assert.deepEqual([...(sign.needs ?? [])].sort(), ["bundle", "feed", "meta"]);
		assert.match(sign.if ?? "", /needs\.meta\.outputs\.skip != 'true'/);
		assert.match(sign.if ?? "", /!inputs\.dry_run/);
		for (const key of ["uses", "container", "services", "defaults", "env"] as const) assert.equal(sign[key], undefined, `no ${key}`);
		assert.equal(nightly.defaults, undefined, "no workflow-wide defaults reach it");
	});

	it("runs no repo or build code: no checkout, only artifact actions, one inline node script", () => {
		const allowed = /^actions\/(download|upload)-artifact@v\d+$/;
		for (const step of sign.steps) {
			assert.ok((step.uses === undefined) !== (step.run === undefined), "each step either uses an action or runs a script");
			if (step.uses !== undefined) assert.match(step.uses, allowed, `only artifact actions, not ${step.uses}`);
			assert.equal(step.shell, undefined, "the default shell");
			assert.equal(step["working-directory"], undefined);
		}
		const script = signingScript();
		for (const forbidden of [/\bnpm\b/, /\bnpx\b/, /\bgit\b/, /\bgh\b/, /\bcurl\b/, /\bwget\b/, /require\(["']\.\.?\//, /\bimport\s*\(/, /selfhost\//, /scripts\//, /\bchild_process\b/, /\bfetch\(/, /https?\.request|require\("node:https?"\)/]) {
			assert.doesNotMatch(script, forbidden, `the signing script has no ${forbidden}`);
		}
		const requires = [...script.matchAll(/require\("([^"]+)"\)/g)].map((match) => match[1]).sort();
		assert.deepEqual(requires, ["node:crypto", "node:fs", "node:path"], "Node built-ins only");
	});

	it("reads no release data: its only inputs are this run's selfhost archives and feed entry", () => {
		const downloads = sign.steps.filter((step) => step.uses?.startsWith("actions/download-artifact@"));
		assert.deepEqual(downloads.map((step) => step.with), [
			{ pattern: "selfhost-*", "merge-multiple": true, path: "archives" },
			{ name: "feed-unsigned", path: "unsigned" },
		], "no github-token, run-id or repository: this run's artifacts only");
		const uploads = sign.steps.filter((step) => step.uses?.startsWith("actions/upload-artifact@"));
		assert.equal(uploads.length, 1);
		assert.equal(uploads[0]!.with?.name, "feed-signed");
		assert.equal(uploads[0]!.with?.path, "signed/");
		const run = sign.steps.find((step) => step.run !== undefined)!;
		assert.deepEqual(Object.keys(run.env ?? {}).sort(), ["FEED_SIGNING_KEY", "REPOSITORY", "SHA", "TAG", "VERSION"]);
		assert.equal(run.env?.FEED_SIGNING_KEY, "${{ secrets.FEED_SIGNING_KEY }}");
	});

	it("is the only job, and the only workflow, that names FEED_SIGNING_KEY", () => {
		for (const [id, job] of Object.entries(nightly.jobs)) {
			if (id !== "sign") assert.doesNotMatch(JSON.stringify(job), /FEED_SIGNING_KEY/, `job ${id}`);
		}
		for (const file of fs.readdirSync(path.join(REPO, ".github", "workflows"))) {
			// Temporary: the one-time sealed copy to studenify (slack-agent#42), removed with its workflow.
			if (file !== "nightly.yml" && file !== "ops-sealed-secret-copy.yml") assert.doesNotMatch(workflowText(file), /FEED_SIGNING_KEY|release-signing/, file);
		}
		const script = signingScript();
		assert.match(script, /const \{ VERSION, TAG, SHA, REPOSITORY, FEED_SIGNING_KEY \} = process\.env;/, "the script reads it from its own step's env");
	});

	it("publishes only the signed feed, after the trusted keys verify it, and the pointer carries its signature", () => {
		const release = nightly.jobs.release!;
		assert.ok(release.needs?.includes("sign"));
		const names = release.steps.map((step) => step.name ?? step.uses ?? "");
		const verify = names.indexOf("The signed feed verifies with the trusted keys");
		const firstRelease = release.steps.findIndex((step) => /\bgh release\b/.test(step.run ?? ""));
		assert.ok(verify >= 0 && verify < firstRelease, "verified before any release is touched");
		assert.match(release.steps[verify]!.run ?? "", /verify-feed\.ts dist-selfhost\/latest\.json dist-selfhost\/latest\.json\.sig --version "\$VERSION" --tag "\$TAG"/);
		const signed = release.steps.find((step) => step.with?.name === "feed-signed");
		assert.equal(signed?.with?.path, "dist-selfhost", "the signed latest.json and its signature go up with the archives");
		const pointer = release.steps.find((step) => step.name === "Point the `nightly` feed at it")!;
		assert.match(pointer.run ?? "", /gh release upload nightly pointer\/latest\.json pointer\/latest\.json\.sig pointer\/install\.sh --clobber/);
		assert.match(pointer.run ?? "", /stamp-install\.ts > pointer\/install\.sh/);
		const feedJob = JSON.stringify(nightly.jobs.feed);
		assert.doesNotMatch(feedJob, /feed-signed|gh release (upload|create|edit)/, "the feed job never handles the signed feed or a release");
	});

	it("feed-check promotes only what feed-check.ts chooses, signature included", () => {
		const text = workflowText("feed-check.yml");
		assert.match(text, /node selfhost\/scripts\/feed-check\.ts/);
		assert.match(text, /gh release upload nightly "\$dir\/latest\.json" "\$dir\/latest\.json\.sig"/);
		assert.doesNotMatch(text, /\.sha256/, "a release's own checksum files vouch for nothing");
	});

	it("feed-check weighs every nightly the release list returns, not the few published last", () => {
		const text = workflowText("feed-check.yml");
		assert.match(text, /gh release list -R "\$GITHUB_REPOSITORY" --limit 1000 --exclude-drafts/);
		const bound = Number(/^\s*max_candidates=(\d+)$/m.exec(text)?.[1]);
		const kept = Number(/Prune beyond the newest (\d+) nightlies/.exec(workflowText("nightly.yml"))?.[1]);
		assert.ok(kept > 0 && bound >= 3 * kept, `a bound (${bound}) well above the nightlies nightly.yml keeps (${kept})`);
		assert.match(text, /head -n "\$max_candidates" "\$work\/tags"/);
		assert.doesNotMatch(text, /publishedAt/, "when a release was published decides nothing: feed-check.ts orders by signed version");
		assert.doesNotMatch(text, /\.\[:\d+\]/, "no cut to the newest few");
	});
});

describe("the signing script", () => {
	const VERSION = "0.7.0-nightly.20261202.9";
	const TAG = `v${VERSION}`;
	const SHA = "c".repeat(40);
	const REPOSITORY = "owner/repo";
	let dir: string;
	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-sign-"));
		fs.mkdirSync(path.join(dir, "archives"));
		fs.mkdirSync(path.join(dir, "unsigned"));
	});
	afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

	const archive = (arch: string, contents: string) => {
		const name = `learnharness-${VERSION}-${arch}.tar.gz`;
		fs.writeFileSync(path.join(dir, "archives", name), contents);
		fs.writeFileSync(path.join(dir, "archives", `${name}.sha256`), "ignored: the job recomputes\n");
		return { url: `https://github.com/${REPOSITORY}/releases/download/${TAG}/${name}`, sha256: createHash("sha256").update(contents).digest("hex") };
	};
	const entry = (assets: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
		version: VERSION, tag: TAG, sha: SHA, publishedAt: "2026-12-02T00:00:00Z", launcherProtocol: 1, minLauncherProtocol: 1, assets,
		notes: [{ version: VERSION, publishedAt: "2026-12-02T00:00:00Z", items: ["**New.** thing"] }], ...extra,
	});
	const runScript = (feed: unknown, key = testKeys.current.privateKeyPem) => {
		fs.writeFileSync(path.join(dir, "unsigned", "latest.json"), JSON.stringify(feed, null, 2));
		return spawnSync(process.execPath, [], {
			cwd: dir, input: signingScript(), encoding: "utf8",
			env: { PATH: process.env.PATH ?? "", NODE_ENV: "test", FEED_SIGNING_KEY: key, VERSION, TAG, SHA, REPOSITORY },
		});
	};

	it("signs the feed with signedAt and track added, verifiable with the trusted keys", () => {
		const assets = { "linux-x64": archive("linux-x64", "x64 build"), "linux-arm64": archive("linux-arm64", "arm64 build"), "darwin-arm64": archive("darwin-arm64", "mac build") };
		const result = runScript(entry(assets, { stray: "dropped", signedAt: "1999-01-01T00:00:00Z", track: "preview" }));
		assert.equal(result.status, 0, result.stdout + result.stderr);
		assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE KEY/, "the key is never printed");
		const bytes = fs.readFileSync(path.join(dir, "signed", "latest.json"));
		const feed = verifyFeedBytes(bytes, fs.readFileSync(path.join(dir, "signed", "latest.json.sig"), "utf8"), { keys: trusted });
		assert.equal(feed.version, VERSION);
		assert.equal(feed.track, "nightly");
		assert.ok(Math.abs(Date.parse(feed.signedAt ?? "") - Date.now()) < 60_000, "signed now");
		assert.equal(feedProvenance(feed)?.keyName, "current");
		assert.deepEqual(feed.notes?.map((note) => note.version), [VERSION]);
		const json = JSON.parse(bytes.toString()) as Record<string, unknown>;
		assert.equal(json.stray, undefined, "only the known fields are signed");
		assert.ok(Object.keys(json).indexOf("track") < Object.keys(json).indexOf("assets"), "install.sh reads the top-level fields before assets");
	});

	for (const [label, setup, expected] of [
		["a hash that isn't what this run built", () => entry({ "linux-x64": { ...archive("linux-x64", "x64 build"), sha256: "0".repeat(64) } }), /latest\.json names 0{64}, but this run built/],
		["an archive this run didn't build", () => entry({ "linux-x64": archive("linux-x64", "x64"), "linux-arm64": { url: `https://github.com/${REPOSITORY}/releases/download/${TAG}/learnharness-${VERSION}-linux-arm64.tar.gz`, sha256: "1".repeat(64) } }), /was not built in this run/],
		["an archive this run built that the feed leaves out", () => { archive("linux-arm64", "arm64"); return entry({ "linux-x64": archive("linux-x64", "x64") }); }, /does not list it/],
		["an archive URL outside this release", () => entry({ "linux-x64": { ...archive("linux-x64", "x64"), url: "https://evil.example/a.tar.gz" } }), /unexpected archive URL/],
		["another version", () => entry({ "linux-x64": archive("linux-x64", "x64") }, { version: "0.7.0-nightly.20261202.8" }), /does not name this run's version/],
		["no archives", () => entry({}), /lists no archives/],
	] as const) {
		it(`refuses ${label}, and signs nothing`, () => {
			const result = runScript(setup());
			assert.equal(result.status, 1);
			assert.match(result.stdout, expected);
			assert.equal(fs.existsSync(path.join(dir, "signed")), false);
		});
	}

	it("refuses a key that isn't Ed25519, and a missing one", () => {
		const assets = { "linux-x64": archive("linux-x64", "x64") };
		const rsa = (require("node:crypto") as typeof import("node:crypto")).generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
		assert.match(runScript(entry(assets), rsa).stdout, /not an Ed25519 key/);
		assert.match(runScript(entry(assets), "").stdout, /FEED_SIGNING_KEY is not set/);
	});
});
