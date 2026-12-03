/**
 * Throwaway Ed25519 keys for tests and test builds (docs/decisions/0001-signed-self-host-updates.md).
 * None of this ships: the archive holds selfhost/lh.ts, package.json and src/ only.
 *
 * A test build trusts test keys by replacing selfhost/src/trusted-keys.ts while
 * it builds (renderTrustedKeysModule, test-build.ts). The replacement starts
 * with TEST_BUILD_BANNER, which a test forbids in the committed file.
 *
 * Node built-ins only, erasable TypeScript only.
 */
import { generateKeyPairSync } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { TrustedFeedKey } from "../src/trusted-keys.ts";

export const TEST_BUILD_BANNER = "// TEST BUILD: trusts throwaway test keys. Never commit or ship this file.";

export interface TestKey {
	name: string;
	privateKeyPem: string;
	publicKeyPem: string;
}

/** The fixture's three keys: the two a test build trusts, and one it doesn't. */
export interface TestKeys {
	current: TestKey;
	spare: TestKey;
	unknown: TestKey;
}

export function generateTestKey(name: string): TestKey {
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	return {
		name,
		privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
		publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
	};
}

export function generateTestKeys(): TestKeys {
	return { current: generateTestKey("current"), spare: generateTestKey("spare"), unknown: generateTestKey("unknown") };
}

/** The keys a test build trusts: current and spare, never unknown. */
export const trustedTestKeys = (keys: TestKeys): TrustedFeedKey[] =>
	[keys.current, keys.spare].map(({ name, publicKeyPem }) => ({ name, publicKeyPem }));

export function readTestKeys(file: string): TestKeys {
	const value = JSON.parse(fs.readFileSync(file, "utf8")) as TestKeys;
	for (const name of ["current", "spare", "unknown"] as const) {
		if (typeof value[name]?.privateKeyPem !== "string" || typeof value[name]?.publicKeyPem !== "string") throw new Error(`${file} has no ${name} key`);
	}
	return value;
}

/** selfhost/src/trusted-keys.ts as a test build has it. */
export function renderTrustedKeysModule(keys: readonly TrustedFeedKey[]): string {
	return [
		TEST_BUILD_BANNER,
		"",
		"export interface TrustedFeedKey {",
		"\tname: string;",
		"\tpublicKeyPem: string;",
		"}",
		"",
		`export const TRUSTED_FEED_KEYS: readonly TrustedFeedKey[] = ${JSON.stringify(keys, null, "\t")};`,
		"",
	].join("\n");
}

const SELFHOST = path.resolve(import.meta.dirname, "..");

/** A copy of the launcher (lh.ts, package.json, src/) that trusts `keys`, as a test build's
 *  archive holds it. Returns the copied lh.ts. */
export function writeTestLauncher(dir: string, keys: readonly TrustedFeedKey[]): string {
	fs.mkdirSync(dir, { recursive: true });
	for (const entry of ["lh.ts", "package.json", "src"]) fs.cpSync(path.join(SELFHOST, entry), path.join(dir, entry), { recursive: true });
	fs.writeFileSync(path.join(dir, "src", "trusted-keys.ts"), renderTrustedKeysModule(keys));
	return path.join(dir, "lh.ts");
}
