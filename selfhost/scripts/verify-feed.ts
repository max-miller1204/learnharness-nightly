/**
 * Check a signed feed with this build's trusted keys (CI: nightly.yml's
 * release job before it publishes, and feed-check.yml before it promotes):
 *
 *   node selfhost/scripts/verify-feed.ts latest.json latest.json.sig [--version V] [--tag vV]
 *
 * Prints what the signature vouches for as JSON and exits 0, or prints the
 * refusal ("Update refused (bad signature): ...") and exits 1. A missing
 * signature file is the "no signature" refusal.
 */
import * as fs from "node:fs";
import { parseArgs } from "node:util";
import { feedProvenance, verifyFeedBytes } from "../src/release.ts";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { version: { type: "string" }, tag: { type: "string" } } });
const [feedFile, signatureFile] = positionals;
if (!feedFile || !signatureFile) {
	process.stderr.write("usage: verify-feed.ts latest.json latest.json.sig [--version V] [--tag vV]\n");
	process.exit(2);
}
try {
	const signature = fs.existsSync(signatureFile) ? fs.readFileSync(signatureFile, "utf8") : undefined;
	const feed = verifyFeedBytes(fs.readFileSync(feedFile), signature);
	if (values.version !== undefined && feed.version !== values.version) throw new Error(`the feed names ${feed.version}, not ${values.version}.`);
	if (values.tag !== undefined && feed.tag !== values.tag) throw new Error(`the feed's tag is ${feed.tag}, not ${values.tag}.`);
	const provenance = feedProvenance(feed);
	process.stdout.write(`${JSON.stringify({ version: feed.version, tag: feed.tag, signedAt: feed.signedAt, keyName: provenance?.keyName, keyId: provenance?.keyId })}\n`);
} catch (error) {
	process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
	process.exit(1);
}
