/**
 * Release feed, versions, staging and service state, shared by the `lh`
 * launcher and the LearnHarness server (src/server/self-update.ts), so the
 * logic exists once. The launcher needs it when the server is down
 * (install, `lh update --now`); the server uses it for in-app updates.
 *
 * Node built-ins only, erasable TypeScript only (see protocol.ts).
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
	checkSignedAt,
	checkUpdateTrack,
	FEED_MAX_BYTES,
	FeedRefusal,
	isFeedRefusal,
	SIGNATURE_MAX_BYTES,
	signatureUrl,
	trustedFeedKeys,
	UPDATE_TRACK,
	verifyFeedSignature,
	type FeedKey,
} from "./feed-signature.ts";
import { withFileLock } from "./file-lock.ts";
import { layout, receiptPath, versionDir, versionPaths } from "./paths.ts";
import { compareVersions, isExactVersion } from "./version-order.ts";

export const STATE_PROTOCOL = 1;

// Versions live in version-order.ts (no imports, so the web app can use it too).
export { compareVersions, isExactVersion };

// ---------------------------------------------------------------------------
// Platform

/** Every arch the nightly builds. Old launchers read only the keys they know, so adding one is safe. */
export const ARCHES = ["linux-x64", "linux-arm64", "darwin-arm64"] as const;
export type Arch = (typeof ARCHES)[number];

export function currentArch(platform: string = process.platform, arch: string = process.arch): Arch | undefined {
	if (platform === "linux" && arch === "x64") return "linux-x64";
	if (platform === "linux" && arch === "arm64") return "linux-arm64";
	if (platform === "darwin" && arch === "arm64") return "darwin-arm64";
	return undefined;
}

// ---------------------------------------------------------------------------
// Feed: latest.json on the fixed `nightly` release.

export const DEFAULT_FEED_URL = "https://github.com/max-miller1204/learnharness-nightly/releases/download/nightly/latest.json";

export interface FeedAsset {
	url: string;
	sha256: string;
}

/** One nightly's release notes in latest.json (docs/specs/t3-style-updates.md). */
export interface FeedNote {
	version: string;
	publishedAt: string;
	/** Plain sentences; `**Label.** detail` renders the label bold. */
	items: string[];
	/** The generated summary's counts, "12 changes from 2 contributors" (T3's release header). Optional: older feeds have none. */
	stats?: string;
	/** A summary paragraph, in place of items ("3 bug fixes." when no change got a highlight). */
	intro?: string;
	/** The summary's last line, "Plus 3 more bug fixes.". */
	footer?: string;
}

/** Bounds for the optional summary fields: longer ones are dropped. */
export const FEED_NOTE_LIMITS = { stats: 120, intro: 600, footer: 220 } as const;

function summaryField(value: unknown, limit: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const text = value.trim().replace(/\s+/g, " ");
	return text && text.length <= limit ? text : undefined;
}

/** latest.json keeps the notes of this many newest nightlies (the same 30 nightly.yml keeps). */
export const FEED_NOTES_KEEP = 30;

export interface LatestFeed {
	version: string;
	tag: string;
	sha: string;
	publishedAt: string;
	/** When the nightly's signing job signed this feed (ISO time). Signed feeds only. */
	signedAt?: string;
	/** The release track the signature vouches for ("nightly"). Signed feeds only. */
	track?: string;
	launcherProtocol: number;
	minLauncherProtocol: number;
	assets: Partial<Record<Arch, FeedAsset>>;
	/** Newest first. Optional: older feeds have none, and old readers ignore it. */
	notes?: FeedNote[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export function parseFeed(value: unknown): LatestFeed {
	if (!isRecord(value)) throw new Error("latest.json is not an object");
	const { version, tag, sha, publishedAt, signedAt, track, launcherProtocol, minLauncherProtocol, assets, notes } = value;
	if (typeof version !== "string" || !isExactVersion(version)) throw new Error("latest.json has no valid version");
	if (typeof tag !== "string" || typeof sha !== "string" || typeof publishedAt !== "string") {
		throw new Error("latest.json is missing tag, sha or publishedAt");
	}
	if (!Number.isInteger(launcherProtocol) || !Number.isInteger(minLauncherProtocol)) {
		throw new Error("latest.json is missing launcher protocol numbers");
	}
	if (!isRecord(assets)) throw new Error("latest.json has no assets");
	const parsed: Partial<Record<Arch, FeedAsset>> = {};
	for (const arch of ARCHES) {
		const asset = assets[arch];
		if (asset === undefined) continue;
		if (!isRecord(asset) || typeof asset.url !== "string" || typeof asset.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(asset.sha256)) {
			throw new Error(`latest.json has an invalid ${arch} asset`);
		}
		parsed[arch] = { url: asset.url, sha256: asset.sha256 };
	}
	const feed: LatestFeed = {
		version,
		tag,
		sha,
		publishedAt,
		...(typeof signedAt === "string" ? { signedAt } : {}),
		...(typeof track === "string" ? { track } : {}),
		launcherProtocol: launcherProtocol as number,
		minLauncherProtocol: minLauncherProtocol as number,
		assets: parsed,
	};
	if (notes !== undefined) feed.notes = parseFeedNotes(notes);
	return feed;
}

/** Notes never break an update: malformed entries are dropped, not thrown. */
export function parseFeedNotes(value: unknown): FeedNote[] {
	if (!Array.isArray(value)) return [];
	const seen = new Set<string>();
	const notes: FeedNote[] = [];
	for (const entry of value) {
		if (!isRecord(entry) || typeof entry.version !== "string" || !isExactVersion(entry.version) || seen.has(entry.version)) continue;
		if (!Array.isArray(entry.items)) continue;
		seen.add(entry.version);
		const stats = summaryField(entry.stats, FEED_NOTE_LIMITS.stats);
		const intro = summaryField(entry.intro, FEED_NOTE_LIMITS.intro);
		const footer = summaryField(entry.footer, FEED_NOTE_LIMITS.footer);
		notes.push({
			version: entry.version,
			publishedAt: typeof entry.publishedAt === "string" ? entry.publishedAt : "",
			items: entry.items.filter((item): item is string => typeof item === "string" && item.trim() !== ""),
			...(stats ? { stats } : {}),
			...(intro ? { intro } : {}),
			...(footer ? { footer } : {}),
		});
	}
	return notes;
}

/** This release's entry first, then the previous feed's, deduped by version, newest FEED_NOTES_KEEP kept. */
export function mergeFeedNotes(entry: FeedNote, previous: readonly FeedNote[]): FeedNote[] {
	const merged = [entry, ...previous.filter((note) => note.version !== entry.version)];
	merged.sort((a, b) => compareVersions(b.version, a.version));
	return merged.slice(0, FEED_NOTES_KEEP);
}

/** Bytes received so far and the total from Content-Length (null when the server doesn't say). */
export type DownloadBytes = (received: number, total: number | null) => void;

/** The URL isn't there (HTTP 404, or no such file), as opposed to unreachable. */
class MissingUrl extends Error {}

interface ReadOptions {
	signal?: AbortSignal;
	onBytes?: DownloadBytes;
	/** Refuse (malformed) a body larger than this, without reading the rest. */
	maxBytes?: number;
}

const tooLarge = (url: string, maxBytes: number) => new FeedRefusal("malformed", `${url} is larger than ${maxBytes} bytes.`);

/** Read a URL (https: or file:) as bytes. */
async function readUrl(url: string, { signal, onBytes, maxBytes }: ReadOptions = {}): Promise<Buffer> {
	if (url.startsWith("file:")) {
		let bytes: Buffer;
		try {
			const file = fileURLToPath(url);
			if (maxBytes !== undefined && fs.statSync(file).size > maxBytes) throw tooLarge(url, maxBytes);
			bytes = await fsp.readFile(file);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new MissingUrl(`${url} does not exist`);
			throw error;
		}
		onBytes?.(bytes.length, bytes.length);
		return bytes;
	}
	const response = await fetch(url, { signal, redirect: "follow", headers: { "User-Agent": "learnharness-selfhost" } });
	if (response.status === 404) throw new MissingUrl(`GET ${url} failed: HTTP 404`);
	if (!response.ok) throw new Error(`GET ${url} failed: HTTP ${response.status}`);
	return readBody(response, onBytes, maxBytes === undefined ? undefined : { maxBytes, url });
}

/** A response's whole body, reporting each chunk as it arrives (the sidebar's download ring).
 *  With a limit, a body past `maxBytes` is refused as soon as it is known to be. */
export async function readBody(response: Response, onBytes?: DownloadBytes, limit?: { maxBytes: number; url: string }): Promise<Buffer> {
	// A compressed transfer's Content-Length counts the compressed bytes, not the ones read here.
	const encoded = (response.headers.get("content-encoding") ?? "identity").toLowerCase() !== "identity";
	const length = Number(response.headers.get("content-length"));
	const total = !encoded && Number.isSafeInteger(length) && length > 0 ? length : null;
	if (limit && total !== null && total > limit.maxBytes) {
		await response.body?.cancel().catch(() => {});
		throw tooLarge(limit.url, limit.maxBytes);
	}
	if (!limit && (!onBytes || !response.body)) return Buffer.from(await response.arrayBuffer());
	if (!response.body) return Buffer.alloc(0);
	const chunks: Uint8Array[] = [];
	let received = 0;
	onBytes?.(0, total);
	const reader = response.body.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
		received += value.byteLength;
		if (limit && received > limit.maxBytes) {
			await reader.cancel().catch(() => {});
			throw tooLarge(limit.url, limit.maxBytes);
		}
		onBytes?.(received, total);
	}
	return Buffer.concat(chunks);
}

/** What a verified feed's signature vouches for, kept beside the parsed feed (never on it, so a
 *  copied or hand-made feed object carries none). stageVersion records it for the version it stages. */
export interface FeedProvenance {
	keyId: string;
	keyName: string;
	signedAt: string;
	track: string;
	/** SHA-256 of the exact latest.json bytes that were signed. */
	feedSha256: string;
}

const provenanceOf = new WeakMap<LatestFeed, FeedProvenance>();

/** The provenance of a feed verifyFeedBytes returned, or undefined for any other feed object. */
export function feedProvenance(feed: LatestFeed): FeedProvenance | undefined {
	return provenanceOf.get(feed);
}

const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export interface VerifyOptions {
	/** The trusted keys; this build's (trusted-keys.ts) by default. */
	keys?: readonly FeedKey[];
	/** Epoch ms, for the clock-skew check. */
	now?: number;
}

/**
 * A signed feed: the signature over these exact bytes first, then the strict
 * schema (signedAt, track, https: or file: archive URLs), then the track
 * (nightly only). Throws a FeedRefusal naming the reason.
 */
export function verifyFeedBytes(bytes: Uint8Array, signature: string | undefined, options: VerifyOptions = {}): LatestFeed {
	if (bytes.byteLength > FEED_MAX_BYTES) throw new FeedRefusal("malformed", `latest.json is larger than ${FEED_MAX_BYTES} bytes.`);
	const key = verifyFeedSignature(bytes, signature, options.keys ?? trustedFeedKeys());
	let feed: LatestFeed;
	try {
		feed = parseFeed(JSON.parse(Buffer.from(bytes).toString("utf8")));
	} catch (error) {
		throw new FeedRefusal("malformed", error instanceof Error ? error.message : String(error));
	}
	const signedAt = checkSignedAt(feed.signedAt, options.now ?? Date.now());
	if (typeof feed.track !== "string") throw new FeedRefusal("malformed", "the update feed names no track.");
	checkUpdateTrack(feed.version, feed.track);
	for (const [arch, asset] of Object.entries(feed.assets)) {
		if (!/^(https|file):/.test(asset.url)) throw new FeedRefusal("malformed", `the ${arch} archive URL is not https: or file:.`);
	}
	provenanceOf.set(feed, { keyId: key.id, keyName: key.name, signedAt, track: feed.track, feedSha256: sha256Hex(bytes) });
	return feed;
}

export interface FetchFeedOptions extends VerifyOptions {
	signal?: AbortSignal;
	/** The nightly publish replaces latest.json and its signature one after the other: a missing or
	 *  mismatched signature is read again once, this long after (default 3 s). */
	retryDelayMs?: number;
}

/** A feed URL's latest.json and latest.json.sig, verified (verifyFeedBytes). */
export async function fetchLatest(feedUrl: string = DEFAULT_FEED_URL, options: FetchFeedOptions = {}): Promise<LatestFeed> {
	const { signal } = options;
	const attempt = async () => {
		const bytes = await readUrl(feedUrl, { signal, maxBytes: FEED_MAX_BYTES });
		let signature: string | undefined;
		try {
			signature = (await readUrl(signatureUrl(feedUrl), { signal, maxBytes: SIGNATURE_MAX_BYTES })).toString("utf8");
		} catch (error) {
			if (!(error instanceof MissingUrl)) throw error;
		}
		return verifyFeedBytes(bytes, signature, options);
	};
	try {
		return await attempt();
	} catch (error) {
		if (!isFeedRefusal(error) || (error.code !== "no-signature" && error.code !== "bad-signature")) throw error;
		await new Promise((resolve) => setTimeout(resolve, options.retryDelayMs ?? 3_000));
		return attempt();
	}
}

/** A feed nobody signed, parsed only: `lh preview` alone reads these, and says so. */
export async function fetchUnverifiedFeed(feedUrl: string, signal?: AbortSignal): Promise<LatestFeed> {
	const body = await readUrl(feedUrl, { signal, maxBytes: FEED_MAX_BYTES });
	return parseFeed(JSON.parse(body.toString("utf8")));
}

/** One exact nightly's own latest.json, uploaded beside its archives: the
 *  feed URL with the `nightly` tag swapped for `v<version>` (as previewFeedUrl does). */
export function releaseFeedUrl(version: string, nightlyFeedUrl: string = DEFAULT_FEED_URL): string {
	if (!isExactVersion(version)) throw new Error("The requested target is not an exact version.");
	const match = /^(.*\/)nightly\/latest\.json$/.exec(nightlyFeedUrl);
	if (!match) throw new Error(`Can't find version ${version} next to the feed ${nightlyFeedUrl}.`);
	return `${match[1]}v${version}/latest.json`;
}

/** Update everything pins one exact version: read that release's own signed feed, never the moving pointer. */
export async function fetchRelease(version: string, nightlyFeedUrl: string = DEFAULT_FEED_URL, options: FetchFeedOptions = {}): Promise<LatestFeed> {
	const feed = await fetchLatest(releaseFeedUrl(version, nightlyFeedUrl), options);
	if (feed.version !== version || feed.tag !== `v${version}`) throw new Error(`The release feed for ${version} names ${feed.version}.`);
	return feed;
}

// ---------------------------------------------------------------------------
// Durable writes (T3's replaceFileDurably): temp, fsync, rename, fsync dir.

export function writeFileDurably(file: string, contents: string): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const temp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
	const fd = fs.openSync(temp, "w", 0o600);
	try {
		fs.writeFileSync(fd, contents);
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	fs.renameSync(temp, file);
	try {
		const dir = fs.openSync(path.dirname(file), "r");
		try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
	} catch {
		/* directory fsync is best effort */
	}
}

// ---------------------------------------------------------------------------
// Service state (runtime/service-state.json). Only the launcher writes it.

export type UpdateStatus = "pending" | "committed" | "rolled-back" | "failed";

export interface UpdateRecord {
	id: string;
	fromVersion: string;
	targetVersion: string;
	status: UpdateStatus;
	reason?: string;
	/** Snapshot to restore if the trial fails. */
	backup?: string;
	/** `lh use --allow-unverified`: the target may lack a verified-signature record. */
	allowUnverified?: boolean;
	/** Epoch ms of the last status change. */
	at: number;
}

export interface ServiceState {
	protocol: number;
	activeVersion: string;
	previousVersion?: string;
	badVersions: string[];
	update?: UpdateRecord;
}

export function parseState(value: unknown): ServiceState {
	if (!isRecord(value)) throw new Error("service state is not an object");
	if (typeof value.activeVersion !== "string" || !isExactVersion(value.activeVersion)) {
		throw new Error("service state has no valid activeVersion");
	}
	const state: ServiceState = {
		protocol: typeof value.protocol === "number" ? value.protocol : STATE_PROTOCOL,
		activeVersion: value.activeVersion,
		badVersions: Array.isArray(value.badVersions) ? value.badVersions.filter((v): v is string => typeof v === "string") : [],
	};
	if (typeof value.previousVersion === "string" && isExactVersion(value.previousVersion)) state.previousVersion = value.previousVersion;
	const u = value.update;
	if (isRecord(u) && typeof u.id === "string" && typeof u.fromVersion === "string" && typeof u.targetVersion === "string"
		&& (u.status === "pending" || u.status === "committed" || u.status === "rolled-back" || u.status === "failed")) {
		state.update = {
			id: u.id,
			fromVersion: u.fromVersion,
			targetVersion: u.targetVersion,
			status: u.status,
			at: typeof u.at === "number" ? u.at : 0,
			...(typeof u.reason === "string" ? { reason: u.reason } : {}),
			...(typeof u.backup === "string" ? { backup: u.backup } : {}),
			...(u.allowUnverified === true ? { allowUnverified: true } : {}),
		};
	}
	return state;
}

export function readState(home: string): ServiceState | undefined {
	let raw: string;
	try {
		raw = fs.readFileSync(layout(home).state, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	return parseState(JSON.parse(raw));
}

export function writeState(home: string, state: ServiceState): void {
	writeFileDurably(layout(home).state, `${JSON.stringify({ ...state, protocol: STATE_PROTOCOL }, null, 2)}\n`);
}

// ---------------------------------------------------------------------------
// Installed versions

export function isInstalled(home: string, version: string): boolean {
	const p = versionPaths(home, version);
	try {
		return fs.readFileSync(p.complete, "utf8").trim() === version && fs.existsSync(p.serverEntry) && fs.existsSync(p.node);
	} catch {
		return false;
	}
}

/**
 * What vouched for a version: a receipt in runtime/feed-receipts/<v>.json,
 * written only by staging code here, after the signed feed and the archive
 * verify, and never inside versions/ (an archive unpacked by any updater,
 * older ones included, can only write there). The receipt holds a random
 * nonce, written at the same time into the version folder as .receipt-nonce
 * after the archive was unpacked there, over any file of that name the archive
 * brought. Every updater, older ones included, unpacks into a new folder and
 * renames it into place, so a folder replaced later (by an older updater, by
 * hand) holds only what its archive brought: never the nonce, which nothing
 * outside this install has seen. A missing, unreadable or mismatched receipt
 * or nonce reads as unverified, never as an error: the launcher won't switch
 * to that version without `--allow-unverified`, and staging it again from a
 * verified feed writes a new receipt.
 */
export interface ProvenanceRecord {
	version: string;
	/** The archive's SHA-256, as the signed feed named it. */
	sha256: string;
	keyId: string;
	keyName: string;
	signedAt: string;
	feedSha256: string;
	/** Epoch ms when it was staged. */
	verifiedAt: number;
}

interface Receipt extends ProvenanceRecord {
	/** 32 random bytes as hex, also in versions/<v>/.receipt-nonce. */
	nonce: string;
}

/** versions/<v>/.receipt-nonce, when it is a plain file holding a nonce. */
function folderNonce(home: string, version: string): string | undefined {
	const file = versionPaths(home, version).receiptNonce;
	try {
		if (!fs.lstatSync(file).isFile()) return undefined;
		const value = fs.readFileSync(file, "utf8").trim();
		return /^[0-9a-f]{64}$/.test(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

export function readProvenance(home: string, version: string): ProvenanceRecord | undefined {
	let value: unknown;
	try {
		value = JSON.parse(fs.readFileSync(receiptPath(home, version), "utf8"));
	} catch {
		return undefined;
	}
	if (!isRecord(value)) return undefined;
	const { sha256, keyId, keyName, signedAt, feedSha256, verifiedAt, nonce } = value;
	const hex = (v: unknown, length: number) => typeof v === "string" && new RegExp(`^[0-9a-f]{${length}}$`).test(v);
	if (value.version !== version || !hex(sha256, 64) || !hex(keyId, 16) || !hex(feedSha256, 64) || typeof keyName !== "string" || typeof signedAt !== "string") return undefined;
	if (!hex(nonce, 64) || folderNonce(home, version) !== nonce) return undefined;
	return { version, sha256: sha256 as string, keyId: keyId as string, keyName, signedAt, feedSha256: feedSha256 as string, verifiedAt: typeof verifiedAt === "number" ? verifiedAt : 0 };
}

/** Write the receipt for versions/<v> as it is now on disk: a fresh nonce into the folder, over
 *  whatever an archive put at that name, then the receipt holding the same nonce. */
function writeReceipt(home: string, record: ProvenanceRecord): void {
	const file = versionPaths(home, record.version).receiptNonce;
	const nonce = randomBytes(32).toString("hex");
	fs.rmSync(file, { recursive: true, force: true });
	// wx: a link put at this name after the rm is never followed.
	const fd = fs.openSync(file, "wx", 0o600);
	try {
		fs.writeSync(fd, `${nonce}\n`);
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	const receipt: Receipt = { ...record, nonce };
	writeFileDurably(receiptPath(home, record.version), `${JSON.stringify(receipt, null, 2)}\n`);
}

/** Run `fn` holding runtime/versions.lock: version folders are replaced, and the launcher checks a
 *  switch's target and records it as pending, only under it. */
export function withVersionsLock<T>(home: string, fn: () => T): T {
	const lock = layout(home).versionsLock;
	return withFileLock(lock, fn, { timedOut: () => new Error(`Another LearnHarness process is replacing a version or starting a switch (${lock} is held); try again.`) });
}

/**
 * Put `source` (an unpacked copy beside versions/) in place as versions/<v>, holding the versions
 * lock: the state is read again there, and a version that became active or either end of a
 * pending switch meanwhile is left as it is. The old folder is moved aside and removed after the
 * lock is let go. With a record, the receipt is written; with `complete`, .install-complete.
 */
function replaceVersionFolder(home: string, version: string, source: string, record: ProvenanceRecord | undefined, complete: boolean): void {
	const final = versionDir(home, version);
	const aside = `${final}.replaced-${process.pid}`;
	withVersionsLock(home, () => {
		const state = readStateTolerantly(home);
		if (fs.existsSync(final) && versionsInUse(state).has(version)) {
			throw new Error(state?.activeVersion === version
				? `${version} became the running version meanwhile; its folder is left as it is.`
				: `a switch between ${state?.update?.fromVersion} and ${state?.update?.targetVersion} started meanwhile, so ${version}'s folder is left as it is. Try again once \`lh status\` shows it finished.`);
		}
		// The old receipt goes first: a crash past this point leaves the version unverified.
		removeReceipt(home, version);
		fs.rmSync(aside, { recursive: true, force: true });
		if (fs.existsSync(final)) fs.renameSync(final, aside);
		fs.renameSync(source, final);
		if (record) writeReceipt(home, record);
		if (complete) writeFileDurably(versionPaths(home, version).complete, `${version}\n`);
	});
	fs.rmSync(aside, { recursive: true, force: true });
}

export function removeReceipt(home: string, version: string): void {
	fs.rmSync(receiptPath(home, version), { force: true });
}

/** Versions whose folders must not be replaced: the active one, and both ends of a pending switch. */
export function versionsInUse(state: ServiceState | undefined): Set<string> {
	const inUse = new Set<string>();
	if (!state) return inUse;
	inUse.add(state.activeVersion);
	if (state.update?.status === "pending") {
		inUse.add(state.update.fromVersion);
		inUse.add(state.update.targetVersion);
	}
	return inUse;
}

function readStateTolerantly(home: string): ServiceState | undefined {
	try { return readState(home); } catch { return undefined; }
}

/** Installed, with a verified-signature record: what the launcher may switch to. */
export function isVerifiedInstall(home: string, version: string): boolean {
	return isInstalled(home, version) && readProvenance(home, version) !== undefined;
}

/** Why the launcher must not switch to `version`, or undefined when it may: a preview, or no
 *  verified-signature record (staged before this install checked signatures, or never verified). */
export function activationProblem(home: string, version: string): string | undefined {
	try {
		checkUpdateTrack(version, UPDATE_TRACK);
	} catch (error) {
		return (error as Error).message;
	}
	if (readProvenance(home, version) === undefined) {
		return new FeedRefusal("no-signature", `version ${version} has no record of a verified update signature (it was installed before this install checked signatures, or never verified).`).message;
	}
	return undefined;
}

/** The SHA-256 of the archive `version` was staged from, when it was recorded. */
export function stagedAssetSha256(home: string, version: string): string | undefined {
	try {
		const value = fs.readFileSync(versionPaths(home, version).assetSha256, "utf8").trim();
		return /^[0-9a-f]{64}$/.test(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

export function installedVersions(home: string): string[] {
	let entries: string[];
	try {
		entries = fs.readdirSync(layout(home).versions);
	} catch {
		return [];
	}
	return entries.filter((v) => isExactVersion(v) && isInstalled(home, v)).sort(compareVersions);
}

const run = (file: string, args: string[]) =>
	new Promise<void>((resolve, reject) => {
		execFile(file, args, { maxBuffer: 16 * 1024 * 1024 }, (error, _stdout, stderr) => {
			if (error) reject(new Error(`${file} ${args.join(" ")} failed: ${stderr || error.message}`));
			else resolve();
		});
	});

export interface StageOptions {
	signal?: AbortSignal;
	/** Never install these (state.badVersions). */
	badVersions?: readonly string[];
	onProgress?: (phase: "downloading" | "verifying" | "extracting") => void;
	/** The archive's bytes as they arrive. */
	onBytes?: DownloadBytes;
	/** Stage again a version installed from another archive than the feed names (its recorded
	 *  SHA-256 differs), unless it is the active version. */
	replaceStale?: boolean;
	/** `lh preview` only: stage a feed nobody signed. It records no provenance, so the launcher
	 *  never switches to it. */
	allowUnverified?: boolean;
}

/**
 * Download the arch tarball, check its SHA-256 against the signed feed,
 * extract it into versions/<v>.tmp, check its VERSION file, rename it into
 * place, write the version's receipt (runtime/feed-receipts, readProvenance)
 * and .install-complete, recording the archive's SHA-256. `feed` must come
 * from verifyFeedBytes (fetchLatest, fetchRelease) unless allowUnverified,
 * which writes no receipt. Idempotent: an installed version with a valid
 * receipt returns at once, unless replaceStale finds it staged from another
 * archive. An installed copy without one (staged before this install checked
 * signatures, or by an older updater) is staged again from the verified feed.
 * The active version is never replaced, and neither end of a pending switch.
 */
export async function stageVersion(home: string, feed: LatestFeed, arch: Arch, options: StageOptions = {}): Promise<string> {
	const { version } = feed;
	if (options.badVersions?.includes(version)) throw new Error(`Version ${version} is marked bad on this install.`);
	const provenance = provenanceOf.get(feed);
	if (!provenance && !options.allowUnverified) throw new FeedRefusal("no-signature", `the feed naming ${version} was not verified against a trusted signature.`);
	const asset = feed.assets[arch];
	const state = readStateTolerantly(home);
	if (isInstalled(home, version)) {
		if (state?.activeVersion === version) return version;
		if (options.allowUnverified) {
			const recorded = stagedAssetSha256(home, version);
			const stale = options.replaceStale && !!asset && recorded !== undefined && recorded !== asset.sha256;
			if (!stale) return version;
		} else {
			const recorded = readProvenance(home, version);
			if (recorded && !(options.replaceStale && asset && recorded.sha256 !== asset.sha256)) return version;
		}
	}
	if (!asset) throw new Error(`Version ${version} has no ${arch} build.`);
	if (fs.existsSync(versionDir(home, version)) && versionsInUse(state).has(version)) {
		throw new Error(`Version ${version} is part of a switch under way, so its folder can't be replaced now.`);
	}
	const dirs = layout(home);
	fs.mkdirSync(dirs.downloads, { recursive: true });
	fs.mkdirSync(dirs.versions, { recursive: true });

	options.onProgress?.("downloading");
	const archive = path.join(dirs.downloads, `learnharness-${version}-${arch}.tar.gz`);
	const bytes = await readUrl(asset.url, { signal: options.signal, onBytes: options.onBytes });
	options.onProgress?.("verifying");
	const actual = sha256Hex(bytes);
	if (actual !== asset.sha256) {
		throw new FeedRefusal("hash-mismatch", `the ${arch} archive for ${version} doesn't match the ${provenance ? "signed " : ""}SHA-256 (expected ${asset.sha256}, got ${actual}).`);
	}
	fs.writeFileSync(archive, bytes);

	options.onProgress?.("extracting");
	const paths = versionPaths(home, version);
	const final = paths.dir;
	const temp = `${final}.tmp`;
	fs.rmSync(temp, { recursive: true, force: true });
	fs.mkdirSync(temp, { recursive: true });
	try {
		await run("tar", ["-xzf", archive, "-C", temp, "--no-same-owner"]);
		const declared = fs.readFileSync(path.join(temp, "VERSION"), "utf8").trim();
		if (declared !== version) throw new Error(`Archive declares version ${declared}, expected ${version}.`);
		fs.writeFileSync(path.join(temp, path.basename(paths.assetSha256)), `${asset.sha256}\n`);
		const record = provenance && { version, sha256: asset.sha256, keyId: provenance.keyId, keyName: provenance.keyName, signedAt: provenance.signedAt, feedSha256: provenance.feedSha256, verifiedAt: Date.now() };
		replaceVersionFolder(home, version, temp, record, true);
	} catch (error) {
		fs.rmSync(temp, { recursive: true, force: true });
		throw error;
	} finally {
		fs.rmSync(archive, { force: true });
	}
	return version;
}

/**
 * Put in place a version install.sh unpacked into `staged` (a folder beside
 * versions/<v>, from `lh __install --staged`), once the feed verifies, names
 * this version, and names this archive's SHA-256 for `arch`. Only then is
 * versions/<v> replaced, by a rename, and its receipt written. A version that
 * is active, or either end of a pending switch, is never replaced. On a
 * refusal, versions/<v> is untouched and `staged` is left for the caller to
 * remove.
 */
export function installStagedVersion(home: string, feed: LatestFeed, arch: Arch, archiveBytes: Uint8Array, staged: string): ProvenanceRecord {
	const provenance = provenanceOf.get(feed);
	if (!provenance) throw new FeedRefusal("no-signature", `the feed naming ${feed.version} was not verified against a trusted signature.`);
	const { version } = feed;
	const asset = feed.assets[arch];
	if (!asset) throw new Error(`Version ${version} has no ${arch} build.`);
	const actual = sha256Hex(archiveBytes);
	if (actual !== asset.sha256) throw new FeedRefusal("hash-mismatch", `the ${arch} archive for ${version} doesn't match the signed SHA-256 (expected ${asset.sha256}, got ${actual}).`);
	const dirs = layout(home);
	const source = path.resolve(staged);
	if (path.dirname(source) !== path.resolve(dirs.versions) || path.basename(source) === version) throw new Error(`${staged} is not an unpacked copy beside ${dirs.versions}.`);
	const declared = fs.readFileSync(path.join(source, "VERSION"), "utf8").trim();
	if (declared !== version) throw new Error(`The unpacked archive declares ${declared}, expected ${version}.`);
	const final = versionDir(home, version);
	const state = readStateTolerantly(home);
	if (state?.activeVersion === version) throw new Error(`${version} is the running version; its folder is left as it is.`);
	if (fs.existsSync(final) && versionsInUse(state).has(version)) {
		throw new Error(`a switch between ${state?.update?.fromVersion} and ${state?.update?.targetVersion} is under way. Run the installer again once \`lh status\` shows it finished.`);
	}
	fs.writeFileSync(path.join(source, path.basename(versionPaths(home, version).assetSha256)), `${asset.sha256}\n`);
	const record: ProvenanceRecord = { version, sha256: asset.sha256, keyId: provenance.keyId, keyName: provenance.keyName, signedAt: provenance.signedAt, feedSha256: provenance.feedSha256, verifiedAt: Date.now() };
	replaceVersionFolder(home, version, source, record, false);
	return record;
}
