/**
 * install.sh (docs/decisions/0001-signed-self-host-updates.md): stamped with
 * throwaway keys (selfhost/scripts/stamp-install.ts), it installs only a feed
 * whose Ed25519 signature verifies with them and an archive matching the
 * signed SHA-256, refuses everything else with its reason before unpacking
 * anything. It unpacks beside versions/<v> and hands the unpacked launcher
 * the feed, signature and archive: that launcher checks them again and only
 * then swaps the copy in and writes the version's receipt. Test archives carry
 * a real test-build launcher for `__install` and only record other commands
 * (`up` would install a service).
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

/** A version archive whose `lh` records its arguments and runs a test-build launcher (trusting
 *  `keys`) for `__install`; returns its URL and SHA-256. */
function stubArchive(version = VERSION, extra: (stage: string) => void = () => {}, keys = trustedTestKeys(testKeys)): { url: string; sha256: string } {
	const stage = fs.mkdtempSync(path.join(home, "stage-"));
	fs.writeFileSync(path.join(stage, "VERSION"), `${version}\n`);
	writeTestLauncher(path.join(stage, "selfhost"), keys);
	fs.writeFileSync(path.join(stage, "lh"), [
		"#!/bin/sh",
		`echo "$*" >> "${path.join(home, "calls")}"`,
		`case "$1" in __install) exec "${process.execPath}" --disable-warning=ExperimentalWarning "$(dirname "$0")/selfhost/lh.ts" "$@" ;; esac`,
		"",
	].join("\n"), { mode: 0o755 });
	extra(stage);
	const archive = path.join(home, `learnharness-${version}-${path.basename(stage)}.tar.gz`);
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

/** The installer's temporary folders under TMPDIR (mktemp -d names them tmp.*), and unpacked copies beside versions/. */
const leftovers = () => [
	...fs.readdirSync(home).filter((name) => name.startsWith("tmp.")),
	...(fs.existsSync(path.join(lhHome, "runtime", "versions")) ? fs.readdirSync(path.join(lhHome, "runtime", "versions")).filter((name) => name.includes(".install-")) : []),
];

describe("install.sh", { skip: SKIP }, () => {
	it("installs the signed feed's version (not a release-notes entry's); the unpacked launcher verifies, swaps it in and writes its receipt", () => {
		const notes = [{ version: VERSION, publishedAt: "now", items: ["new"] }, { version: "0.7.0-nightly.20261201.1", publishedAt: "then", items: ["old"] }];
		const asset = stubArchive();
		publish(nightlyFeed(VERSION, { [ARCH!]: asset }, { notes }));
		const result = install();
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stdout, /The feed's signature verifies \(key current [0-9a-f]{16}, checked with (openssl|node)\)\./);
		assert.match(result.stdout, new RegExp(`Installed LearnHarness ${VERSION.replaceAll(".", "\\.")}`));
		const [installCall, upCall] = calls();
		assert.match(installCall ?? "", /^__install --feed=\S+\/latest\.json --signature=\S+\/latest\.json\.sig --archive=\S+\/lh\.tar\.gz --staged=\S+\/versions\/\S+\.install-\d+$/);
		assert.equal(upCall, `up --yes --feed-url=${pathToFileURL(feedFile).href}`);
		assert.ok(fs.existsSync(path.join(versionDir(), "VERSION")));
		assert.ok(fs.existsSync(path.join(versionDir(), ".install-complete")));
		assert.equal(readProvenance(lhHome, VERSION)?.sha256, asset.sha256);
		assert.equal(readProvenance(lhHome, VERSION)?.keyName, "current");
		assert.equal(readState(lhHome)?.activeVersion, VERSION);
		assert.deepEqual(leftovers(), [], "the downloads and the unpacked copy are gone before `lh up` takes over");
	});

	it("accepts the spare key", () => {
		const feed = nightlyFeed(VERSION, { [ARCH!]: stubArchive() });
		publish(feed, signFeed(feed, testKeys.spare).signature);
		const result = install();
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stdout, /key spare/);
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

	it("an archive can't bring its own receipt", () => {
		const forged = (stage: string) => {
			fs.writeFileSync(path.join(stage, ".feed-verified"), JSON.stringify({ version: VERSION, sha256: "f".repeat(64) }));
			fs.mkdirSync(path.join(stage, "runtime", "feed-receipts"), { recursive: true });
			fs.writeFileSync(path.join(stage, "runtime", "feed-receipts", `${VERSION}.json`), "{}");
		};
		const asset = stubArchive(VERSION, forged);
		publish(nightlyFeed(VERSION, { [ARCH!]: asset }));
		assert.equal(install().status, 0);
		assert.equal(readProvenance(lhHome, VERSION)?.sha256, asset.sha256, "the receipt is the launcher's, outside the version's folder");
	});

	it("when the unpacked launcher refuses, versions/<v> is left exactly as it was", () => {
		fs.mkdirSync(versionDir(), { recursive: true });
		fs.writeFileSync(path.join(versionDir(), "planted"), "the copy already here");
		// A launcher that trusts other keys than this installer: its own check refuses the feed.
		publish(nightlyFeed(VERSION, { [ARCH!]: stubArchive(VERSION, () => {}, trustedTestKeys({ ...testKeys, current: testKeys.unknown, spare: testKeys.unknown })) }));
		const result = install();
		assert.equal(result.status, 1);
		assert.match(result.stderr, /lh: not installing: Update refused \(unknown key\)/);
		assert.match(result.stderr, /LearnHarness \S+ was not installed; nothing changed\./);
		assert.equal(fs.readFileSync(path.join(versionDir(), "planted"), "utf8"), "the copy already here");
		assert.equal(readProvenance(lhHome, VERSION), undefined);
		assert.deepEqual(leftovers(), []);
	});

	it("never touches a version that is either end of a pending switch: re-running it mid-trial leaves the trial's copy running", () => {
		const from = "0.7.0-nightly.20261201.1";
		for (const update of [{ fromVersion: from, targetVersion: VERSION }, { fromVersion: VERSION, targetVersion: "0.7.0-nightly.20261203.1" }]) {
			fs.rmSync(lhHome, { recursive: true, force: true });
			fs.mkdirSync(versionDir(), { recursive: true });
			fs.writeFileSync(path.join(versionDir(), ".install-complete"), `${VERSION}\n`);
			fs.writeFileSync(path.join(versionDir(), "planted"), "the trial runs from here");
			const active = update.targetVersion === VERSION ? from : update.targetVersion;
			fs.writeFileSync(path.join(lhHome, "runtime", "service-state.json"), JSON.stringify({ protocol: 1, activeVersion: active, badVersions: [], update: { id: "u", ...update, status: "pending", at: 1 } }));
			publish(nightlyFeed(VERSION, { [ARCH!]: stubArchive() }));
			const result = install();
			assert.equal(result.status, 1, JSON.stringify(update));
			assert.match(result.stderr, /a switch between \S+ and \S+ is under way\. Run the installer again once `lh status` shows it finished\./);
			assert.equal(fs.readFileSync(path.join(versionDir(), "planted"), "utf8"), "the trial runs from here");
			assert.deepEqual(leftovers(), []);
		}
	});

	it("replaces a copy unpacked without a verified signature, and leaves the running version alone", () => {
		fs.mkdirSync(versionDir(), { recursive: true });
		fs.writeFileSync(path.join(versionDir(), ".install-complete"), `${VERSION}\n`);
		fs.writeFileSync(path.join(versionDir(), "planted"), "from an unverified download");
		publish(nightlyFeed(VERSION, { [ARCH!]: stubArchive() }));
		assert.equal(install().status, 0);
		assert.equal(fs.existsSync(path.join(versionDir(), "planted")), false, "unpacked again from the verified archive");
		assert.match(calls()[0] ?? "", /^__install --feed=/);
		assert.ok(readProvenance(lhHome, VERSION));

		// Now it's the running version (the first install made it active): install.sh doesn't touch its folder or download anything.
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
		/** A Homebrew prefix for install.sh to look in, holding `openssl` as opt/openssl@3/bin/openssl
		 *  when given, so the machine's own Homebrew (a macOS runner has one) stays out of the test. */
		function brewPrefix(openssl?: string): string {
			const prefix = fs.mkdtempSync(path.join(home, "brew-"));
			if (openssl) {
				fs.mkdirSync(path.join(prefix, "opt", "openssl@3", "bin"), { recursive: true });
				fs.symlinkSync(openssl, path.join(prefix, "opt", "openssl@3", "bin", "openssl"));
			}
			return prefix;
		}

		/** An OpenSSL 3 or newer on this machine (PATH's, or Homebrew's), if any. */
		function openssl3(): string | undefined {
			const onPath = spawnSync("sh", ["-c", "command -v openssl"], { encoding: "utf8" }).stdout.trim();
			return [onPath, "/opt/homebrew/bin/openssl", "/opt/homebrew/opt/openssl@3/bin/openssl", "/usr/local/opt/openssl@3/bin/openssl"]
				.find((tool) => tool && /^OpenSSL ([3-9]|\d{2,})\./.test(spawnSync(tool, ["version"], { encoding: "utf8" }).stdout ?? ""));
		}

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
			const accepting = path.join(PATH, "openssl");
			const env = { PATH, HOMEBREW_PREFIX: brewPrefix(accepting) };
			publish(nightlyFeed(VERSION, { [ARCH!]: stubArchive() }));
			const good = install(env);
			assert.equal(good.status, 0, good.stderr);
			assert.match(good.stdout, /checked with node\)/, "neither PATH's openssl nor Homebrew's, both accepting anything");
			const feed = nightlyFeed(VERSION, { [ARCH!]: stubArchive() });
			publish(feed, signFeed(feed, testKeys.current).signature, Buffer.from(signFeed(feed).bytes.toString().replace("c0ffee", "decaf0")));
			assert.match(install(env).stderr, /Update refused \(bad signature\)/);
		});

		it("with neither OpenSSL 3 nor Node.js, says what to install and installs nothing", () => {
			publish(nightlyFeed(VERSION, { [ARCH!]: stubArchive() }));
			const result = install({ PATH: bin({ openssl: "exit 1" }, false), HOMEBREW_PREFIX: brewPrefix() });
			assert.equal(result.status, 1, result.stdout);
			assert.match(result.stderr, /checking the update signature needs OpenSSL 3 or Node\.js, and neither works here: (install OpenSSL 3|run `brew install openssl@3`)/);
			assert.equal(fs.existsSync(path.join(lhHome, "runtime")), false);
		});

		it("finds Homebrew's openssl@3 under HOMEBREW_PREFIX when PATH has no OpenSSL 3", (t) => {
			const real = openssl3();
			if (!real) return t.skip("no OpenSSL 3 or newer on this machine");
			const PATH = bin({ openssl: "exit 1" }, false);
			publish(nightlyFeed(VERSION, { [ARCH!]: stubArchive() }));
			const result = install({ PATH, HOMEBREW_PREFIX: brewPrefix(real) });
			assert.equal(result.status, 0, result.stderr);
			assert.match(result.stdout, /checked with openssl\)/);
			const feed = nightlyFeed(VERSION, { [ARCH!]: stubArchive() });
			publish(feed, signFeed(feed, testKeys.current).signature, Buffer.from(signFeed(feed).bytes.toString().replace("c0ffee", "decaf0")));
			assert.match(install({ PATH, HOMEBREW_PREFIX: brewPrefix(real) }).stderr, /Update refused \(bad signature\)/);
		});
	});
});
