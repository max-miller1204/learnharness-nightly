/**
 * Print selfhost/install.sh with the trusted feed keys stamped in, for the
 * `nightly` release (docs/decisions/0001-signed-self-host-updates.md):
 *
 *   node selfhost/scripts/stamp-install.ts > install.sh
 *
 * The keys come from selfhost/src/trusted-keys.ts, the one place they live.
 * The unstamped install.sh in the repo refuses to run. Tests and the feed
 * fixture stamp throwaway keys through stampInstallScript.
 */
import { createPublicKey } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { keyIdOf } from "../src/feed-signature.ts";
import { TRUSTED_FEED_KEYS, type TrustedFeedKey } from "../src/trusted-keys.ts";

export const INSTALL_SCRIPT = path.join(import.meta.dirname, "..", "install.sh");
const BLOCK = /# >>> trusted keys\nTRUSTED_KEYS="[^"]*"\n# <<< trusted keys\n/;

/** install.sh's source with `keys` in its trusted-keys block. */
export function stampInstallScript(source: string, keys: readonly TrustedFeedKey[]): string {
	if (!BLOCK.test(source)) throw new Error("install.sh has no trusted-keys block to stamp.");
	if (keys.length === 0) throw new Error("no keys to stamp.");
	const lines = keys.map((entry) => {
		if (!/^[A-Za-z0-9_-]+$/.test(entry.name)) throw new Error(`key name ${JSON.stringify(entry.name)} is not a plain word.`);
		const key = createPublicKey(entry.publicKeyPem);
		if (key.asymmetricKeyType !== "ed25519") throw new Error(`key ${entry.name} is not an Ed25519 key.`);
		return `${keyIdOf(key)} ${entry.name} ${key.export({ type: "spki", format: "der" }).toString("base64")}`;
	});
	return source.replace(BLOCK, `# >>> trusted keys\nTRUSTED_KEYS="${lines.join("\n")}"\n# <<< trusted keys\n`);
}

if (import.meta.main) {
	process.stdout.write(stampInstallScript(fs.readFileSync(INSTALL_SCRIPT, "utf8"), TRUSTED_FEED_KEYS));
}
