/**
 * install.sh (docs/decisions/0001-signed-self-host-updates.md): stamped with
 * throwaway keys (selfhost/scripts/stamp-install.ts), it installs only a feed
 * whose Ed25519 signature verifies with them and an archive matching the
 * signed SHA-256, refuses everything else with its reason before unpacking
 * anything, and hands the launcher the feed, signature and archive so it
 * records that the version verified. Stub archives record how the installer
 * called their `lh`; one carries a real test-build launcher.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, it } from "node:test";
import { currentArch, readProvenance, readState } from "../src/release.ts";
import { INSTALL_SCRIPT, stampInstallScript } from "../scripts/stamp-install.ts";
import { trustedTestKeys, writeTestLauncher } from "../scripts/test-keys.ts";
import { TRUSTED_FEED_KEYS } from "../src/trusted-keys.ts";
import { nightlyFeed, signFeed, testKeys } from "./signed-feeds.ts";

const VERSION = "0.7.0-nightly.20261202.4";
const ARCH = currentArch();
const SKIP = ARCH ? false : "this platform has no self-hosted builds";

let home: string;
let lhHome: string;
let installer: string;
let feedFile: string;
beforeEach(() => {
	home = fs.mkdtempSync(path.join(os.tmpdir(), "lh-install-"));
	lhHome = path.join(home, "lhhome");
	installer = path.join(home, "install.sh");
	fs.writeFileSync(installer, stampInstallScript(fs.readFileSync(INSTALL_SCRIPT, "utf8"), trustedTestKeys(testKeys)));
	feedFile = path.join(home, "latest.json");
});
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

const calls = () => (fs.existsSync(path.join(home, "calls")) ? fs.readFileSync(path.join(home, "calls"), "utf8").trim().split("\n") : []);
const versionDir = (version = VERSION) => path.join(lhHome, "runtime", "versions", version);

/** A stub version archive whose `lh` records its arguments; returns its URL and SHA-256. */
function stubArchive(version = VERSION, extra: (stage: string) => void = () => {}): { url: string; sha256: string } {
	const stage = fs.mkdtempSync(path.join(home, "stage-"));
	fs.writeFileSync(path.join(stage, "VERSION"), `${version}\n`);
	fs.writeFileSync(path.join(stage, "lh"), `#!/bin/sh\necho "$*" >> "${path.join(home, "calls")}"\n`, { mode: 0o755 });
	extra(stage);
	const archive = path.join(home, `learnharness-${version}.tar.gz`);
	execFileSync("tar", ["-czf", archive, "-C", stage, "."]);
	return { url: pathToFileURL(archive).href, sha256: createHash("sha256").update(fs.readFileSync(archive)).digest("hex") };
}

/** Publish latest.json, and latest.json.sig unless `signature` is null. */
function publish(feed: unknown, signature: string | null = signFeed(feed).signature, bytes = signFeed(feed).bytes) {
	fs.writeFileSync(feedFile, bytes);
	fs.rmSync(`${feedFile}.sig`, { force: true });
	if (signature !== null) fs.writeFileSync(`${feedFile}.sig`, signature);
}

function install(env: Record<string, string> = {}, script = installer) {
	return spawnSync("/bin/sh", [script], {
		encoding: "utf8",
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, LH_HOME: lhHome, LH_FEED_URL: pathToFileURL(feedFile).href, LH_YES: "1", NODE_ENV: "test", TMPDIR: home, ...env },
	});
}

/** The installer's temporary folders under TMPDIR (mktemp -d names them tmp.*). */
const leftovers = () => fs.readdirSync(home).filter((name) => name.startsWith("tmp."));

describe("install.sh", { skip: SKIP }, () => {
	it("installs the signed feed's version (not a release-notes entry's), and hands the launcher what it verified", () => {
		const notes = [{ version: VERSION, publishedAt: "now", items: ["new"] }, { version: "0.7.0-nightly.20261201.1", publishedAt: "then", items: ["old"] }];
		publish(nightlyFeed(VERSION, { [ARCH!]: stubArchive() }, { notes }));
		const result = install();
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stdout, /The feed's signature verifies \(key current [0-9a-f]{16}, checked with (openssl|node)\)\./);
		assert.ok(fs.existsSync(path.join(versionDir(), "VERSION")));
		const [installCall, upCall] = calls();
		assert.match(installCall ?? "", /^__install --feed=\S+\/latest\.json --signature=\S+\/latest\.json\.sig --archive=\S+\/lh\.tar\.gz$/);
		assert.equal(upCall, `up --yes --feed-url=${pathToFileURL(feedFile).href}`);
		assert.deepEqual(leftovers(), [], "the downloads are gone before `lh up` takes over");
	});

	it("accepts the spare key", () => {
		const feed = nightlyFeed(VERSION, { [ARCH!]: stubArchive() });
		publish(feed, signFeed(feed, testKeys.spare).signature);
		const result = install();
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stdout, /key spare/);
	});

	it("with a test-build launcher, records that the version verified", () => {
		const keys = trustedTestKeys(testKeys);
		const asset = stubArchive(VERSION, (stage) => {
			writeTestLauncher(path.join(stage, "selfhost"), keys);
			// The real launcher for __install; `up` (a service install) is only recorded.
			fs.writeFileSync(path.join(stage, "lh"), [
				"#!/bin/sh",
				`case "$1" in __install) exec "${process.execPath}" --disable-warning=ExperimentalWarning "$(dirname "$0")/selfhost/lh.ts" "$@" ;; esac`,
				`echo "$*" >> "${path.join(home, "calls")}"`,
				"",
			].join("\n"), { mode: 0o755 });
		});
		publish(nightlyFeed(VERSION, { [ARCH!]: asset }));
		const result = install();
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stdout, new RegExp(`Installed LearnHarness ${VERSION.replaceAll(".", "\\.")}`));
		assert.equal(readProvenance(lhHome, VERSION)?.sha256, asset.sha256);
		assert.equal(readProvenance(lhHome, VERSION)?.keyName, "current");
		assert.equal(readState(lhHome)?.activeVersion, VERSION);
		assert.ok(fs.existsSync(path.join(versionDir(), ".install-complete")));
	});

	const refusals: [string, () => void, RegExp][] = [
		["an unsigned feed", () => publish(nightlyFeed(VERSION, { [ARCH!]: stubArchive() }), null), /Update refused \(no signature\): the update feed has no latest\.json\.sig\./],
		["a feed signed by an unknown key", () => { const feed = nightlyFeed(VERSION, { [ARCH!]: stubArchive() }); publish(feed, signFeed(feed, testKeys.unknown).signature); }, /Update refused \(unknown key\): the update feed is signed by key [0-9a-f]{16}, which this installer doesn't trust\./],
		["a feed changed after signing", () => { const feed = nightlyFeed(VERSION, { [ARCH!]: stubArchive() }); const { bytes, signature } = signFeed(feed); publish(feed, signature, Buffer.from(bytes.toString().replace('"sha": "c0ffee"', '"sha": "decaf0"'))); }, /Update refused \(bad signature\): the update feed's signature doesn't match its contents \(key current [0-9a-f]{16}\)\./],
		["a signature that isn't one", () => publish(nightlyFeed(VERSION, { [ARCH!]: stubArchive() }), "ed25519 nonsense\n"), /Update refused \(malformed\): latest\.json\.sig is not an Ed25519 feed signature\./],
		["an archive that doesn't match the signed hash", () => publish(nightlyFeed(VERSION, { [ARCH!]: { ...stubArchive(), sha256: "0".repeat(64) } })), /Update refused \(hash mismatch\): the \S+ archive for \S+ doesn't match the signed SHA-256\./],
		["a signed preview", () => publish(nightlyFeed("0.7.0-preview.20261202.4", { [ARCH!]: stubArchive("0.7.0-preview.20261202.4") }, { track: "preview" })), /Update refused \(preview version\): 0\.7\.0-preview\.20261202\.4 \(track "preview"\) is not a nightly/],
		["a nightly on another track", () => publish(nightlyFeed(VERSION, { [ARCH!]: stubArchive() }, { track: "preview" })), /Update refused \(preview version\)/],
		["a feed with a version that isn't one", () => publish(nightlyFeed("../../evil", { [ARCH!]: stubArchive() })), /Update refused \(malformed\): latest\.json names no version\./],
	];
	for (const [label, setup, expected] of refusals) {
		it(`refuses ${label}, before unpacking or running anything`, () => {
			setup();
			const result = install();
			assert.equal(result.status, 1);
			assert.match(result.stderr, expected);
			assert.match(result.stderr, /Not installing\.\n$/);
			assert.equal(fs.existsSync(path.join(lhHome, "runtime", "versions")), false);
			assert.deepEqual(calls(), []);
			assert.deepEqual(leftovers(), []);
		});
	}

	it("refuses to run unstamped: the repo's copy carries no keys", () => {
		publish(nightlyFeed(VERSION, { [ARCH!]: stubArchive() }));
		const result = install({}, INSTALL_SCRIPT);
		assert.equal(result.status, 1);
		assert.match(result.stderr, /this copy of install\.sh carries no trusted keys\. Use the one from the nightly release/);
	});

	it("the release stamps exactly the trusted keys", () => {
		const stamped = stampInstallScript(fs.readFileSync(INSTALL_SCRIPT, "utf8"), TRUSTED_FEED_KEYS);
		const block = /TRUSTED_KEYS="([^"]*)"/.exec(stamped)?.[1] ?? "";
		assert.deepEqual(block.split("\n").map((line) => line.split(" ").slice(0, 2).join(" ")), ["c4a45f00459e06c6 current", "ddac3b035e931859 spare"]);
	});

	it("an archive can't bring its own verification record", () => {
		publish(nightlyFeed(VERSION, { [ARCH!]: stubArchive(VERSION, (stage) => fs.writeFileSync(path.join(stage, ".feed-verified"), "{}")) }));
		assert.equal(install().status, 0);
		assert.equal(fs.existsSync(path.join(versionDir(), ".feed-verified")), false);
	});

	it("replaces a copy unpacked without a verified signature, and leaves the running version alone", () => {
		fs.mkdirSync(versionDir(), { recursive: true });
		fs.writeFileSync(path.join(versionDir(), ".install-complete"), `${VERSION}\n`);
		fs.writeFileSync(path.join(versionDir(), "planted"), "from an unverified download");
		publish(nightlyFeed(VERSION, { [ARCH!]: stubArchive() }));
		assert.equal(install().status, 0);
		assert.equal(fs.existsSync(path.join(versionDir(), "planted")), false, "unpacked again from the verified archive");
		assert.match(calls()[0] ?? "", /^__install --feed=/);

		// Now it's the running version: install.sh doesn't touch its folder or download anything.
		fs.writeFileSync(path.join(versionDir(), ".install-complete"), `${VERSION}\n`);
		fs.mkdirSync(path.join(lhHome, "runtime"), { recursive: true });
		fs.writeFileSync(path.join(lhHome, "runtime", "service-state.json"), JSON.stringify({ protocol: 1, activeVersion: VERSION, badVersions: [] }));
		fs.writeFileSync(path.join(versionDir(), "planted"), "running");
		fs.rmSync(path.join(home, "calls"));
		publish(nightlyFeed(VERSION, { [ARCH!]: { url: pathToFileURL(path.join(home, "missing.tar.gz")).href, sha256: "1".repeat(64) } }));
		const again = install();
		assert.equal(again.status, 0, again.stderr);
		assert.match(again.stdout, /is already installed\./);
		assert.equal(fs.existsSync(path.join(versionDir(), "planted")), true);
		assert.deepEqual(calls(), ["__install", `up --yes --feed-url=${pathToFileURL(feedFile).href}`]);
	});

	describe("checking signatures", () => {
		/** A bin folder with only the tools install.sh needs, plus `extra` scripts. */
		function bin(extra: Record<string, string>, withNode: boolean): string {
			const dir = fs.mkdtempSync(path.join(home, "bin-"));
			const tools = ["uname", "systemctl", "sysctl", "launchctl", "curl", "tar", "gzip", "awk", "grep", "sed", "tr", "wc", "cut", "cat", "cp", "mkdir", "rm", "mv", "mktemp", "sha256sum", "shasum", "sleep", "dirname", "env"];
			for (const tool of [...tools, ...(withNode ? ["node"] : [])]) {
				const found = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
				if (found) fs.symlinkSync(tool === "node" ? process.execPath : found, path.join(dir, tool));
			}
			for (const [name, body] of Object.entries(extra)) fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
			return dir;
		}

		it("doesn't trust a tool that accepts any signature, and checks with Node.js instead", () => {
			const PATH = bin({ openssl: "exit 0" }, true);
			publish(nightlyFeed(VERSION, { [ARCH!]: stubArchive() }));
			const good = install({ PATH });
			assert.equal(good.status, 0, good.stderr);
			assert.match(good.stdout, /checked with node\)/);
			const feed = nightlyFeed(VERSION, { [ARCH!]: stubArchive() });
			publish(feed, signFeed(feed, testKeys.current).signature, Buffer.from(signFeed(feed).bytes.toString().replace("c0ffee", "decaf0")));
			assert.match(install({ PATH }).stderr, /Update refused \(bad signature\)/);
		});

		it("with neither OpenSSL 3 nor Node.js, says what to install and installs nothing", () => {
			publish(nightlyFeed(VERSION, { [ARCH!]: stubArchive() }));
			const result = install({ PATH: bin({ openssl: "exit 1" }, false) });
			assert.equal(result.status, 1);
			assert.match(result.stderr, /checking the update signature needs OpenSSL 3 or Node\.js, and neither works here: (install OpenSSL 3|run `brew install openssl@3`)/);
			assert.equal(fs.existsSync(path.join(lhHome, "runtime")), false);
		});
	});
});
