/**
 * `lh update` against a running server (docs/specs/t3-style-updates.md,
 * revision PR 5): without `--now` it only checks, and says how to download
 * an offered version; `--now` installs. A stand-in server answers health and
 * the update routes and records what was asked. With the server down, the
 * launcher reads the feed itself: a test build of it (trusting throwaway keys,
 * selfhost/scripts/test-keys.ts) refuses an unsigned feed and warns about a
 * stale one.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { writeConfig } from "../src/config.ts";
import { layout } from "../src/paths.ts";
import { writeState } from "../src/release.ts";
import { trustedTestKeys, writeTestLauncher } from "../scripts/test-keys.ts";
import { nightlyFeed, signFeed, testKeys } from "./signed-feeds.ts";

const build = fs.mkdtempSync(path.join(os.tmpdir(), "lh-test-build-"));
const LH = writeTestLauncher(build, trustedTestKeys(testKeys));
after(() => fs.rmSync(build, { recursive: true, force: true }));
const NEXT = "0.6.1-nightly.20261121.2";

let home: string;
let server: http.Server;
let posts: string[];
let answer: { status: string; version: string | null; message: string | null };
/** The HTTP status of the update routes' answers, and whether /api/health answers. */
let routeStatus = 200;
let healthy = true;
/** Whether the stand-in server says it checks update signatures (null: a server from before, which doesn't say). */
let serverChecks: boolean | null = true;
/** A refusal's body, as JSON text. */
let refusal = JSON.stringify({ error: "Cross-site requests to LearnHarness are not allowed." });
let feedFile: string;
/** Write the feed the launcher reads: signed with the current test key unless `signature` is null. */
const writeFeed = (feed: unknown, signature: string | null = signFeed(feed).signature) => {
	fs.writeFileSync(feedFile, signFeed(feed).bytes);
	fs.rmSync(`${feedFile}.sig`, { force: true });
	if (signature !== null) fs.writeFileSync(`${feedFile}.sig`, signature);
};

beforeEach(async () => {
	home = fs.mkdtempSync(path.join(os.tmpdir(), "lh-update-cmd-"));
	posts = [];
	routeStatus = 200;
	healthy = true;
	serverChecks = true;
	refusal = JSON.stringify({ error: "Cross-site requests to LearnHarness are not allowed." });
	server = http.createServer((request, response) => {
		response.setHeader("Content-Type", "application/json");
		if (request.url === "/api/health") {
			if (!healthy) { response.statusCode = 500; return response.end("{}"); }
			return response.end(JSON.stringify({ ok: true, selfhost: true, idle: true, version: "0.6.1-nightly.20261120.1", ...(serverChecks === null ? {} : { feedSignatures: serverChecks ? 1 : 0 }) }));
		}
		posts.push(`${request.method} ${request.url} ${/^Bearer \S+$/.test(request.headers.authorization ?? "") ? "bearer" : "none"}`);
		response.statusCode = routeStatus;
		response.end(routeStatus === 200 ? JSON.stringify(answer) : refusal);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	writeState(home, { protocol: 1, activeVersion: "0.6.1-nightly.20261120.1", badVersions: [] });
	// A signed feed offering NEXT, with no build for any platform: staging it would fail.
	feedFile = path.join(home, "latest.json");
	writeFeed(nightlyFeed(NEXT, {}));
	writeConfig(home, { port: (server.address() as AddressInfo).port, tailscale: { enabled: false, port: 8443 }, feedUrl: pathToFileURL(feedFile).href });
});
afterEach(async () => {
	await new Promise<void>((resolve) => server.close(() => resolve()));
	fs.rmSync(home, { recursive: true, force: true });
});

// Asynchronous, so the stand-in server in this process can answer.
const run = (...args: string[]) => new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
	execFile(process.execPath, [LH, ...args], { encoding: "utf8", env: { ...process.env, LH_HOME: home, LH_SERVICE_NAME: "lh-test-update-command" }, timeout: 60_000 }, (error, stdout, stderr) => {
		resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr });
	});
});
const lh = async (...args: string[]) => {
	const result = await run(...args);
	if (result.code !== 0) throw new Error(`lh ${args.join(" ")} exited ${result.code}\n${result.stderr}`);
	return result.stdout;
};

describe("lh update", () => {
	it("only checks, and says how to download an offered version", async () => {
		answer = { status: "available", version: NEXT, message: null };
		const output = await lh("update");
		assert.deepEqual(posts, ["POST /api/updates/check bearer"], "a check, never a download or an install");
		assert.deepEqual(output.trimEnd().split("\n"), [
			`available ${NEXT}`,
			"Download it with Download in the app (the update button or Settings → General), or run `lh update --now` to download and install it now.",
		]);
	});

	it("says how to install a version that is already downloaded, and nothing more when up to date", async () => {
		answer = { status: "downloaded", version: NEXT, message: null };
		assert.match(await lh("update"), /It installs when you click Install in the app, or run `lh update --now`\./);
		answer = { status: "up-to-date", version: null, message: null };
		assert.equal(await lh("update"), "up-to-date\n");
		assert.deepEqual(posts, ["POST /api/updates/check bearer", "POST /api/updates/check bearer"]);
	});

	it("with the server not answering, it still only checks: nothing staged, requested or restarted", async () => {
		healthy = false;
		const output = await lh("update");
		assert.deepEqual(output.trimEnd().split("\n"), [
			"The server isn't answering; checking the feed from the launcher.",
			`available ${NEXT}`,
			"Run `lh update --now` to download and install it through the launcher.",
		]);
		assert.equal(fs.existsSync(layout(home).updateRequest), false, "no update request for the launcher");
		assert.deepEqual(posts, []);
	});

	it("a refusal from the server is an error, not a success", async () => {
		routeStatus = 403;
		const result = await run("update", "--now");
		assert.notEqual(result.code, 0);
		assert.equal(result.stdout, "");
		assert.match(result.stderr, /the server refused the update install \(HTTP 403\): Cross-site requests to LearnHarness are not allowed\./);
		const check = await run("update");
		assert.notEqual(check.code, 0, "a refused check too");
		assert.match(check.stderr, /refused the update check \(HTTP 403\)/);
	});

	it("with the server not answering, a version marked bad is not offered", async () => {
		healthy = false;
		writeState(home, { protocol: 1, activeVersion: "0.6.1-nightly.20261120.1", badVersions: [NEXT] });
		const output = await lh("update");
		assert.deepEqual(output.trimEnd().split("\n"), [
			"The server isn't answering; checking the feed from the launcher.",
			`up-to-date: Version ${NEXT} failed to start earlier and is skipped.`,
		]);
	});

	it("a refusal with any body (null, an array, not JSON) still names its HTTP status", async () => {
		routeStatus = 502;
		for (const body of ["null", "[]", "Bad Gateway", "{\"error\":7}"]) {
			refusal = body;
			const result = await run("update", "--now");
			assert.equal(result.code, 1, body);
			assert.equal(result.stderr, "lh: the server refused the update install (HTTP 502)\n", body);
		}
	});

	it("--now installs (the server re-checks and downloads first)", async () => {
		answer = { status: "downloaded", version: NEXT, message: `Restarting to install version ${NEXT}…` };
		const output = await lh("update", "--now");
		assert.deepEqual(posts, ["POST /api/updates/install bearer"]);
		assert.equal(output, `downloaded ${NEXT}: Restarting to install version ${NEXT}…\n`);
	});

	it("prints the server's stale-feed warning", async () => {
		const warning = "The newest signed update feed is 9 days old (signed 2026-11-20T00:00:00Z). Updates may be blocked: no newer signed nightly has reached this install.";
		answer = { status: "up-to-date", version: null, message: null, feedWarning: warning } as typeof answer;
		assert.deepEqual((await lh("update")).trimEnd().split("\n"), ["up-to-date", `Warning: ${warning}`]);
	});

	it("prints a refused feed even while the server keeps an earlier offer, and no hint to install it", async () => {
		const refused = "Update refused (unknown key): latest.json.sig is signed by key 0123456789abcdef, which this install doesn't trust.";
		answer = { status: "available", version: NEXT, message: null, feedRefusal: refused } as typeof answer;
		assert.deepEqual((await lh("update")).trimEnd().split("\n"), [`available ${NEXT}`, refused]);
	});

	it("with the server not answering, an unsigned feed is refused with its reason", async () => {
		healthy = false;
		writeFeed(nightlyFeed(NEXT, {}), null);
		const result = await run("update");
		assert.equal(result.code, 1);
		assert.match(result.stderr, /^lh: Update refused \(no signature\): the update feed has no latest\.json\.sig\./);
		writeFeed(nightlyFeed(NEXT, {}), signFeed(nightlyFeed(NEXT, {}), testKeys.unknown).signature);
		assert.match((await run("update")).stderr, /Update refused \(unknown key\)/);
	});

	it("with the server not answering, a feed signed more than a week ago is still offered, with a warning", async () => {
		healthy = false;
		writeFeed(nightlyFeed(NEXT, {}, { signedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString() }));
		const lines = (await lh("update")).trimEnd().split("\n");
		assert.match(lines[1] ?? "", /^Warning: The newest signed update feed is 8 days old/);
		assert.equal(lines[2], `available ${NEXT}`);
	});
});

describe("lh status", () => {
	it("says whether the server and the launcher check update signatures, and which keys the launcher trusts", async () => {
		const lines = (await lh("status")).split("\n");
		const server = lines.findIndex((line) => line.startsWith("Server:"));
		assert.equal(lines[server + 1], "           checks update signatures");
		const launcher = lines.find((line) => line.startsWith("Signatures:")) ?? "";
		assert.match(launcher, /^Signatures: this launcher checks update signatures; it trusts current \([0-9a-f]{16}\) and spare \([0-9a-f]{16}\)\.$/);
		serverChecks = null;
		assert.ok((await lh("status")).includes("           doesn't check update signatures (a version from before they were checked)"));
	});
});
