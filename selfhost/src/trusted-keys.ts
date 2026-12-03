/**
 * The Ed25519 public keys trusted to sign the self-host update feed
 * (docs/decisions/0001-signed-self-host-updates.md): the current key, held by
 * the nightly's `release-signing` environment, and a spare whose private half
 * is kept offline. A feed signed with either is accepted.
 *
 * This list is the one place the keys live. install.sh is stamped from it when
 * it is published (selfhost/scripts/stamp-install.ts). A test build replaces
 * this file while it builds (selfhost/scripts/test-build.ts); a shipped build
 * has no other way to trust a key: no environment variable and no flag.
 *
 * Node built-ins only, erasable TypeScript only (see protocol.ts).
 */

export interface TrustedFeedKey {
	/** "current" or "spare": shown in logs and provenance records. */
	name: string;
	/** SubjectPublicKeyInfo PEM, as `openssl pkey -pubout` prints it. */
	publicKeyPem: string;
}

export const TRUSTED_FEED_KEYS: readonly TrustedFeedKey[] = [
	{
		name: "current",
		publicKeyPem: "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAHO9UB1RAFnnqk2ielNzT3k1oBINtBX1ybOVAkUuGJYY=\n-----END PUBLIC KEY-----\n",
	},
	{
		name: "spare",
		publicKeyPem: "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAxl2qVi12GU4sesC6POR8FtS7Jj89+mpDB96zzm2cbGg=\n-----END PUBLIC KEY-----\n",
	},
];
