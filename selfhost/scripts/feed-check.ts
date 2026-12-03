/**
 * feed-check.yml's decision (docs/decisions/0001-signed-self-host-updates.md):
 * which feed the `nightly` pointer should hold. Only a feed whose signature
 * verifies with this build's trusted keys is ever promoted, so a signed
 * pointer is never replaced by an unsigned one. Every candidate is checked,
 * in any order: the one promoted is the highest version named by a feed that
 * verifies, never one older than or the same as a pointer that verifies.
 *
 *   node selfhost/scripts/feed-check.ts --pointer <dir> [--candidate <tag>=<dir> ...]
 *
 * Each dir holds latest.json and, when there is one, latest.json.sig. Prints
 * one line, `promote <tag>` or `keep`, after the reasons; exits 1 when no
 * feed verifies at all.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import type { FeedKey } from "../src/feed-signature.ts";
import { compareVersions, verifyFeedBytes, type LatestFeed } from "../src/release.ts";

export interface FeedFiles {
	bytes: Uint8Array;
	signature: string | undefined;
}

export interface Candidate extends FeedFiles {
	tag: string;
}

export type FeedDecision =
	| { action: "promote"; tag: string; version: string; notes: string[] }
	| { action: "keep"; version: string; notes: string[] }
	| { action: "fail"; notes: string[] };

export function chooseFeed(pointer: FeedFiles | undefined, candidates: readonly Candidate[], options: { keys?: readonly FeedKey[]; now?: number } = {}): FeedDecision {
	const notes: string[] = [];
	const check = (files: FeedFiles): LatestFeed => verifyFeedBytes(files.bytes, files.signature, options);
	let current: LatestFeed | undefined;
	if (!pointer) notes.push("The nightly pointer has no latest.json.");
	else {
		try { current = check(pointer); } catch (error) { notes.push(`The nightly pointer doesn't verify: ${(error as Error).message}`); }
	}
	let chosen: { tag: string; feed: LatestFeed; files: Candidate } | undefined;
	for (const candidate of candidates) {
		try {
			const feed = check(candidate);
			if (feed.tag !== candidate.tag) throw new Error(`its feed names ${feed.tag}.`);
			if (!chosen || compareVersions(feed.version, chosen.feed.version) > 0) chosen = { tag: candidate.tag, feed, files: candidate };
		} catch (error) {
			notes.push(`${candidate.tag} is skipped: ${(error as Error).message}`);
		}
	}
	if (!chosen) {
		if (current) return { action: "keep", version: current.version, notes: [...notes, `No newer signed nightly; the pointer keeps ${current.version}.`] };
		return { action: "fail", notes: [...notes, "No signed nightly feed verifies."] };
	}
	if (current && pointer && compareVersions(current.version, chosen.feed.version) >= 0) {
		const same = Buffer.compare(Buffer.from(pointer.bytes), Buffer.from(chosen.files.bytes)) === 0;
		return { action: "keep", version: current.version, notes: [...notes, same ? `Feed is current: ${chosen.tag}.` : `The pointer's ${current.version} is not older than ${chosen.feed.version}.`] };
	}
	return { action: "promote", tag: chosen.tag, version: chosen.feed.version, notes: [...notes, `Feed points at ${current?.tag ?? "nothing valid"}; promoting ${chosen.tag}.`] };
}

function readFeedDir(dir: string): FeedFiles | undefined {
	const feed = path.join(dir, "latest.json");
	if (!fs.existsSync(feed)) return undefined;
	const sig = path.join(dir, "latest.json.sig");
	return { bytes: fs.readFileSync(feed), signature: fs.existsSync(sig) ? fs.readFileSync(sig, "utf8") : undefined };
}

if (import.meta.main) {
	const { values } = parseArgs({ options: { pointer: { type: "string" }, candidate: { type: "string", multiple: true } } });
	const candidates: Candidate[] = [];
	for (const spec of values.candidate ?? []) {
		const at = spec.indexOf("=");
		const tag = spec.slice(0, at);
		const files = readFeedDir(spec.slice(at + 1));
		if (at <= 0) throw new Error(`--candidate wants <tag>=<dir>, got ${spec}`);
		if (files) candidates.push({ tag, ...files });
		else process.stdout.write(`${tag} has no latest.json yet (still publishing?); skipped.\n`);
	}
	const decision = chooseFeed(values.pointer ? readFeedDir(values.pointer) : undefined, candidates);
	for (const note of decision.notes) process.stdout.write(`${note}\n`);
	process.stdout.write(decision.action === "promote" ? `promote ${decision.tag}\n` : `${decision.action}\n`);
	if (decision.action === "fail") process.exit(1);
}
