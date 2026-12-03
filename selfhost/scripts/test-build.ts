/**
 * A test-key build of the self-host archive (docs/decisions/0001-signed-self-host-updates.md):
 * the same build as the nightly's bundle job, except that both the server and
 * the launcher trust throwaway test keys instead of the real ones.
 *
 *   node selfhost/scripts/test-build.ts --keys <test-keys.json> --version <V> --out <dir> [--node-dir <dir>]
 *
 * <test-keys.json> comes from `feed-fixture.ts keys`. The build swaps
 * selfhost/src/trusted-keys.ts for a copy that starts with TEST_BUILD_BANNER
 * (the server bundles it through release.ts, and the archive copies it), runs
 * `npm run build` with LH_VERSION=<V> (the version is inlined, so each version
 * is its own build), scripts/build-server.mjs and package-archive.ts, and puts
 * the real file back however the build ends. --node-dir is the Node runtime
 * the archive ships; by default, the one running this script.
 *
 * Shipped builds can't trust other keys at run time: no environment variable
 * or flag changes TRUSTED_FEED_KEYS.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { currentArch } from "../src/release.ts";
import { isExactVersion } from "../src/version-order.ts";
import { readTestKeys, renderTrustedKeysModule, TEST_BUILD_BANNER, trustedTestKeys } from "./test-keys.ts";

const REPO = path.resolve(import.meta.dirname, "..", "..");
export const TRUSTED_KEYS_FILE = path.join(REPO, "selfhost", "src", "trusted-keys.ts");

/** Run `build` with trusted-keys.ts swapped for one trusting `keysFile`'s test keys, then put it back. */
export function withTestKeys<T>(keysFile: string, build: () => T): T {
	const original = fs.readFileSync(TRUSTED_KEYS_FILE, "utf8");
	if (original.startsWith(TEST_BUILD_BANNER)) {
		throw new Error(`${TRUSTED_KEYS_FILE} is a test build's copy, left by a build that was killed. Restore it with \`git checkout selfhost/src/trusted-keys.ts\`.`);
	}
	fs.writeFileSync(TRUSTED_KEYS_FILE, renderTrustedKeysModule(trustedTestKeys(readTestKeys(keysFile))));
	const restore = () => fs.writeFileSync(TRUSTED_KEYS_FILE, original);
	const onSignal = (signal: NodeJS.Signals) => { restore(); process.kill(process.pid, signal); };
	process.once("SIGINT", onSignal);
	process.once("SIGTERM", onSignal);
	try {
		return build();
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		restore();
	}
}

function run(command: string, args: string[], env: NodeJS.ProcessEnv = process.env): void {
	process.stdout.write(`\n$ ${command} ${args.join(" ")}\n`);
	const result = spawnSync(command, args, { cwd: REPO, stdio: "inherit", env });
	if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed (${result.signal ?? `exit ${result.status}`})`);
}

if (import.meta.main) {
	const { values } = parseArgs({ options: { keys: { type: "string" }, version: { type: "string" }, out: { type: "string" }, "node-dir": { type: "string" } } });
	const version = values.version ?? "";
	if (!values.keys || !values.out) throw new Error("usage: test-build.ts --keys <test-keys.json> --version <V> --out <dir> [--node-dir <dir>]");
	if (!isExactVersion(version) || !version.includes("-nightly.")) throw new Error(`--version must be a nightly version like 0.7.0-nightly.20261201.1, got "${version}"`);
	const keys = path.resolve(values.keys);
	const out = path.resolve(values.out);
	const nodeDir = path.resolve(values["node-dir"] ?? path.dirname(path.dirname(process.execPath)));
	const arch = currentArch();
	if (!arch) throw new Error(`${process.platform}-${process.arch} has no self-hosted builds`);
	withTestKeys(keys, () => {
		run("npm", ["run", "build"], { ...process.env, LH_VERSION: version });
		run(process.execPath, ["scripts/build-server.mjs"]);
		run(process.execPath, ["selfhost/scripts/package-archive.ts", "--version", version, "--arch", arch, "--node-dir", nodeDir, "--standalone", ".next/standalone", "--out", out]);
	});
	process.stdout.write(`\nTest-key build of ${version}: ${path.join(out, `learnharness-${version}-${arch}.tar.gz`)}\n`);
}
