/** Installed-version housekeeping: keep the newest few, never the ones in use. */
import * as fs from "node:fs";
import * as path from "node:path";
import { layout, versionDir } from "./paths.ts";
import { compareVersions, installedVersions, isExactVersion } from "./release.ts";

export const KEEP_VERSIONS = 3;

/** Remove installed versions beyond the newest `keep`, never touching `protect`. Also clears stale
 *  .tmp folders, .install-<pid> and .replaced-<pid> folders whose process has exited, receipts of
 *  versions no longer on disk, and receipt temp files whose writer has exited. A version's
 *  .receipt-nonce lives inside its folder and goes with it. */
export function pruneVersions(home: string, protect: readonly (string | undefined)[], keep: number = KEEP_VERSIONS): string[] {
	const keepSet = new Set(protect.filter((v): v is string => typeof v === "string"));
	const installed = installedVersions(home).sort(compareVersions);
	const removable = installed.filter((v) => !keepSet.has(v));
	const budget = Math.max(0, keep - keepSet.size);
	const doomed = removable.slice(0, Math.max(0, removable.length - budget));
	for (const version of doomed) fs.rmSync(versionDir(home, version), { recursive: true, force: true });
	// Leftovers from an interrupted extraction, or an installer run that stopped.
	try {
		for (const name of fs.readdirSync(layout(home).versions)) {
			const owned = /^(.+)\.(?:install|replaced)-(\d+)$/.exec(name);
			// An installer's copy, or a folder moved aside to be replaced, only once its process has exited.
			const base = name.endsWith(".tmp") ? name.slice(0, -4) : owned && !processAlive(Number(owned[2])) ? owned[1] : undefined;
			if (base !== undefined && isExactVersion(base)) {
				fs.rmSync(path.join(layout(home).versions, name), { recursive: true, force: true });
			}
		}
	} catch { /* no versions dir yet */ }
	// Receipts of versions no longer on disk, and temp files (writeFileDurably) whose writer exited.
	try {
		for (const name of fs.readdirSync(layout(home).receipts)) {
			const receipt = /^(.+)\.json$/.exec(name);
			const temp = /\.json\.(\d+)\.[0-9a-f]+\.tmp$/.exec(name);
			const doomedFile = receipt ? isExactVersion(receipt[1]!) && !fs.existsSync(versionDir(home, receipt[1]!)) : temp ? !processAlive(Number(temp[1])) : false;
			if (doomedFile) fs.rmSync(path.join(layout(home).receipts, name), { force: true });
		}
	} catch { /* no receipts yet */ }
	return doomed;
}

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}
