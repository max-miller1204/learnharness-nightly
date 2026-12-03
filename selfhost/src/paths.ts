/**
 * The ~/.learnharness layout (mirrors T3 Code's ~/.t3/{runtime,userdata}).
 * LH_HOME overrides the root, which is how the tests and the CI self-test
 * run against a throwaway directory.
 */
import * as os from "node:os";
import * as path from "node:path";

export const DEFAULT_PORT = 3774;
export const DEFAULT_TAILSCALE_PORT = 8443;

export function lhHome(env: NodeJS.ProcessEnv = process.env): string {
	const fromEnv = env.LH_HOME;
	return fromEnv && fromEnv.length > 0 ? path.resolve(fromEnv) : path.join(os.homedir(), ".learnharness");
}

/** systemd unit name (without .service). LH_SERVICE_NAME lets tests use their own unit. */
export function serviceName(env: NodeJS.ProcessEnv = process.env): string {
	const fromEnv = env.LH_SERVICE_NAME;
	return fromEnv && /^[A-Za-z0-9_.-]+$/.test(fromEnv) ? fromEnv : "learnharness";
}

export function layout(home: string) {
	const runtime = path.join(home, "runtime");
	const userdata = path.join(home, "userdata");
	const logs = path.join(userdata, "logs");
	return {
		home,
		serviceEnv: path.join(home, "service.env"),
		runtime,
		state: path.join(runtime, "service-state.json"),
		launcherLock: path.join(runtime, "service-launcher.lock"),
		stopMarker: path.join(runtime, ".service-stopping"),
		restartPending: path.join(runtime, ".restart-pending"),
		updateRequest: path.join(runtime, "update-request.json"),
		versions: path.join(runtime, "versions"),
		/** One verification receipt per version (release.ts readProvenance), outside versions/ so
		 *  no archive, unpacked by any updater, can supply one. */
		receipts: path.join(runtime, "feed-receipts"),
		/** Held while a version folder is replaced, and while the launcher checks a switch's target
		 *  and records the switch as pending (release.ts withVersionsLock), so the two never interleave. */
		versionsLock: path.join(runtime, "versions.lock"),
		downloads: path.join(runtime, "downloads"),
		userdata,
		config: path.join(userdata, "config.json"),
		data: path.join(userdata, "data"),
		auth: path.join(userdata, "auth.json"),
		backups: path.join(userdata, "backups"),
		logs,
		serviceLog: path.join(logs, "service.log"),
		serverLog: path.join(logs, "server.log"),
		updateLog: path.join(logs, "update.log"),
	};
}

export type Layout = ReturnType<typeof layout>;

export function versionDir(home: string, version: string): string {
	return path.join(layout(home).versions, version);
}

/** The verification receipt of `version` (release.ts readProvenance). */
export function receiptPath(home: string, version: string): string {
	return path.join(layout(home).receipts, `${version}.json`);
}

export function versionPaths(home: string, version: string) {
	const dir = versionDir(home, version);
	return {
		dir,
		complete: path.join(dir, ".install-complete"),
		/** The SHA-256 of the archive this version was staged from (versions staged before it was recorded have none). */
		assetSha256: path.join(dir, ".asset-sha256"),
		/** A random value written when the version's receipt is, and kept in the receipt too: the
		 *  receipt vouches only for the folder holding the same value (release.ts readProvenance). */
		receiptNonce: path.join(dir, ".receipt-nonce"),
		node: path.join(dir, "node", "bin", "node"),
		serverDir: path.join(dir, "server"),
		serverEntry: path.join(dir, "server", "server.js"),
		lh: path.join(dir, "lh"),
		versionFile: path.join(dir, "VERSION"),
	};
}
