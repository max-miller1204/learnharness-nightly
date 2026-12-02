/**
 * Write latest.json for a release (nightly.yml's feed job, PR previews):
 *
 *   node selfhost/scripts/make-feed.ts --version V --tag vV --sha <commit> \
 *     --repo owner/name --dir <folder with the .tar.gz.sha256 files> [--published-at ISO] \
 *     [--notes notes.json] [--previous previous-latest.json --previous-signature previous-latest.json.sig] > latest.json
 *
 * Asset URLs point at the per-version prerelease, so every install verifies
 * against the exact files of that release. The output is unsigned: the
 * nightly's signing job adds signedAt and track, recomputes every archive
 * hash and signs it (docs/decisions/0001-signed-self-host-updates.md).
 *
 * Notes: --notes is this release's entry ({ version, publishedAt, items },
 * plus T3's optional summary fields stats, intro and footer,
 * from scripts/generate-release-notes.ts or the commit-list fallback);
 * --previous is the `nightly` release's latest.json before this publish.
 * The feed's `notes` is this entry, then the previous feed's entries, newest
 * FEED_NOTES_KEEP kept (docs/specs/t3-style-updates.md). The previous
 * entries carry over only when --previous-signature verifies the previous
 * feed with this build's trusted keys; otherwise they are dropped.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import type { FeedKey } from "../src/feed-signature.ts";
import { LAUNCHER_PROTOCOL, MIN_LAUNCHER_PROTOCOL } from "../src/protocol.ts";
import { ARCHES, mergeFeedNotes, parseFeed, parseFeedNotes, verifyFeedBytes, type FeedNote, type LatestFeed } from "../src/release.ts";

/** The previous feed's notes, when its signature verifies; [] and the reason otherwise. */
export function verifiedPreviousNotes(previous: Uint8Array | undefined, signature: string | undefined, keys?: readonly FeedKey[]): { notes: FeedNote[]; dropped: string | null } {
	if (previous === undefined) return { notes: [], dropped: null };
	try {
		const feed = verifyFeedBytes(previous, signature, keys ? { keys } : {});
		return { notes: feed.notes ?? [], dropped: null };
	} catch (error) {
		return { notes: [], dropped: error instanceof Error ? error.message : String(error) };
	}
}

export interface MakeFeedInput {
	version: string;
	tag: string;
	sha: string;
	repo: string;
	/** Folder with learnharness-<version>-<arch>.tar.gz.sha256 files. */
	dir: string;
	publishedAt?: string;
	launcherProtocol?: number;
	minLauncherProtocol?: number;
	/** This release's notes entry (the parsed notes.json). */
	entry?: unknown;
	previousNotes?: readonly FeedNote[];
}

export function makeFeed(input: MakeFeedInput): LatestFeed {
	const assets: LatestFeed["assets"] = {};
	for (const arch of ARCHES) {
		const name = `learnharness-${input.version}-${arch}.tar.gz`;
		const shaFile = path.join(input.dir, `${name}.sha256`);
		if (!fs.existsSync(shaFile)) continue;
		const sha256 = fs.readFileSync(shaFile, "utf8").trim().split(/\s+/)[0] ?? "";
		assets[arch] = { url: `https://github.com/${input.repo}/releases/download/${input.tag}/${name}`, sha256 };
	}
	const previousNotes = parseFeedNotes(input.previousNotes ?? []);
	const [entry] = parseFeedNotes(input.entry === undefined ? [] : [input.entry]);
	const notes = entry ? mergeFeedNotes(entry, previousNotes) : previousNotes;
	const feed = parseFeed({
		version: input.version,
		tag: input.tag,
		sha: input.sha,
		publishedAt: input.publishedAt ?? new Date().toISOString(),
		launcherProtocol: input.launcherProtocol ?? LAUNCHER_PROTOCOL,
		minLauncherProtocol: input.minLauncherProtocol ?? MIN_LAUNCHER_PROTOCOL,
		assets,
		notes,
	});
	if (Object.keys(feed.assets).length === 0) throw new Error(`no archives for ${input.version} in ${input.dir}`);
	return feed;
}

function main(): void {
	const { values } = parseArgs({
		options: {
			version: { type: "string" },
			tag: { type: "string" },
			sha: { type: "string" },
			repo: { type: "string" },
			dir: { type: "string" },
			"published-at": { type: "string" },
			"launcher-protocol": { type: "string" },
			"min-launcher-protocol": { type: "string" },
			notes: { type: "string" },
			previous: { type: "string" },
			"previous-signature": { type: "string" },
		},
	});
	const readFile = (file: string | undefined): Buffer | undefined => (file && fs.existsSync(file) ? fs.readFileSync(file) : undefined);
	const readJson = (file: string | undefined): unknown => {
		const bytes = readFile(file);
		if (!bytes) return undefined;
		try { return JSON.parse(bytes.toString("utf8")); } catch { return undefined; }
	};
	const previous = verifiedPreviousNotes(readFile(values.previous), readFile(values["previous-signature"])?.toString("utf8"));
	if (previous.dropped) process.stderr.write(`make-feed: the previous feed's notes are dropped: ${previous.dropped}\n`);
	const feed = makeFeed({
		version: values.version ?? "",
		tag: values.tag ?? "",
		sha: values.sha ?? "",
		repo: values.repo ?? "",
		dir: path.resolve(values.dir ?? "."),
		...(values["published-at"] ? { publishedAt: values["published-at"] } : {}),
		...(values["launcher-protocol"] ? { launcherProtocol: Number(values["launcher-protocol"]) } : {}),
		...(values["min-launcher-protocol"] ? { minLauncherProtocol: Number(values["min-launcher-protocol"]) } : {}),
		entry: readJson(values.notes),
		previousNotes: previous.notes,
	});
	process.stdout.write(`${JSON.stringify(feed, null, 2)}\n`);
}

if (import.meta.main) main();
