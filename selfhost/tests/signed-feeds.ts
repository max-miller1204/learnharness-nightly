/**
 * Signed feeds for tests, with throwaway keys made per test process
 * (selfhost/scripts/test-keys.ts). Not a test file itself.
 */
import { loadFeedKeys, signFeedBytes } from "../src/feed-signature.ts";
import { verifyFeedBytes, type LatestFeed } from "../src/release.ts";
import { generateTestKeys, trustedTestKeys, type TestKey } from "../scripts/test-keys.ts";

export const testKeys = generateTestKeys();
/** What a test build trusts: the current and spare test keys. */
export const trusted = loadFeedKeys(trustedTestKeys(testKeys));

/** A nightly feed as the signing job writes it: signed now, on the nightly track. */
export function nightlyFeed(version: string, assets: LatestFeed["assets"], extra: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		version, tag: `v${version}`, sha: "c0ffee", publishedAt: "2026-12-01T00:00:00Z", signedAt: new Date().toISOString(), track: "nightly",
		launcherProtocol: 1, minLauncherProtocol: 1, assets, notes: [], ...extra,
	};
}

export const feedBytes = (feed: unknown): Buffer => Buffer.from(`${JSON.stringify(feed, null, 2)}\n`);

/** latest.json's bytes and latest.json.sig's text. */
export function signFeed(feed: unknown, key: TestKey = testKeys.current): { bytes: Buffer; signature: string } {
	const bytes = feedBytes(feed);
	return { bytes, signature: signFeedBytes(bytes, key.privateKeyPem) };
}

/** A feed object as fetchLatest returns it: verified, with its provenance. */
export function verifiedFeed(feed: unknown, key: TestKey = testKeys.current): LatestFeed {
	const { bytes, signature } = signFeed(feed, key);
	return verifyFeedBytes(bytes, signature, { keys: trusted });
}
