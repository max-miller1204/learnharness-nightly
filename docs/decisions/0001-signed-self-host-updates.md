# 0001. Signed self-host updates

Decided 2026-12-02 (spec: [issue #454](https://github.com/max-miller1204/learnharness-nightly/issues/454)). Invariant: [INV-UPDATE-1](../invariants.md#inv-update-1).

## Context

A self-hosted install updates from `latest.json` on the fixed `nightly` GitHub release, and checks each archive against the SHA-256 that `latest.json` names. Both files live on GitHub releases, so anyone who can write releases (a token with Contents write) could replace an archive and its hash together and get new code onto every install. The trust anchor has to be a key that only the nightly's signing job holds, not a file on GitHub.

## Decision

Installs activate code only from a feed that carries a valid Ed25519 signature from a trusted key, and only an archive that matches the signed hash.

### The signature

- `latest.json.sig` sits next to `latest.json` on every release that has one: one line, `ed25519 <key id> <base64 signature>`. The key id is the first 16 hex digits of the SHA-256 of the key's SubjectPublicKeyInfo (DER).
- The signature covers the exact bytes of `latest.json`. The signing job adds two fields to the feed before signing: `signedAt` (when it signed) and `track` (`"nightly"`). Both sit before `assets`, so `install.sh` can read them without a JSON parser. Readers that don't know them, such as the desktop app's `electron/nightly-updater.cjs`, ignore them, and the pointer stays plain JSON with the signature as a separate asset.
- Verification uses `node:crypto`. A feed is refused, with the reason named, when it has no signature, is signed by a key the install doesn't trust, has a signature that doesn't match its bytes, names an archive whose bytes don't match the signed hash, names a preview, or is malformed: larger than 1 MiB (the signature: 1 KiB), not valid JSON, missing `signedAt` or `track`, an archive URL that isn't `https:` or `file:`, or `signedAt` more than 24 hours ahead of the install's clock. Refusals read `Update refused (<reason>): <detail>` in the update panel, `lh` and `install.sh`.
- Age never refuses a feed. When the newest valid feed was signed more than 7 days ago, the update panel and `lh update` warn that updates may be blocked.

### The keys

- Installs trust two keys, listed only in `selfhost/src/trusted-keys.ts`: `current`, which the nightly signs with, and `spare`, whose private half is kept offline. A feed signed with either is accepted.
- The current private key lives only in the `release-signing` GitHub environment (deployment branch `main`), as the secret `FEED_SIGNING_KEY` (PKCS#8 PEM), and in the owner's personal 1Password vault. The spare lives only in that vault.
- A shipped build has no way to trust other keys at run time: no environment variable or flag. A build that trusts throwaway test keys is made only by `selfhost/scripts/test-build.ts`, which swaps `trusted-keys.ts` while it builds and puts it back.
- Replacing a key ships the new public key in a release signed by a key the installs already trust. If the current private key is lost or exposed, the spare signs the release that replaces it.

### Signing in CI

`nightly.yml` splits publishing into three jobs:

1. **feed** builds the unsigned `latest.json` with `selfhost/scripts/make-feed.ts`. Notes from the previous feed carry over only if that feed's signature verifies; otherwise they are dropped.
2. **sign** runs in the `release-signing` environment with no token permissions. It checks out nothing and runs no repo or build code: its steps are artifact downloads, one inline Node script that uses only Node built-ins, and an artifact upload. It reads only this run's archives and unsigned feed, recomputes every archive's SHA-256, refuses a feed that lists an archive the run didn't build or leaves one out, adds `signedAt` and `track`, signs, and checks its own signature. `tests/nightly-workflow.test.ts` holds the job to this shape.
3. **release** verifies the signed feed with the trusted keys (`selfhost/scripts/verify-feed.ts`) before it touches any release, then publishes the archives, `latest.json` and `latest.json.sig`, and points `nightly` at them together with an `install.sh` stamped with the trusted keys.

`feed-check.yml` repairs the `nightly` pointer with `selfhost/scripts/feed-check.ts`, run from `main`: it checks every published nightly the release list returns (up to the workflow's `max_candidates`), promotes the highest signed version among the feeds that verify, whatever order the releases were published in, and never replaces a pointer that verifies with one that doesn't or with an older or the same version.

### What installs check

- **Every path that downloads code** (the server's background check, Download and Install, Update everything through `/api/updates/install-version` and each version's own `latest.json`, `lh update`) reads `latest.json` and `latest.json.sig` and verifies them before staging. The two assets are replaced one after the other, so a missing or non-matching signature is read again once before it is refused.
- **Receipts.** Staging writes a receipt, `runtime/feed-receipts/<v>.json` (the version, archive SHA-256, key id and name, `signedAt`, the feed's SHA-256 and when it was verified), only after the feed and archive verify and the version's folder is in place. Receipts live outside `versions/`, the only place any updater unpacks an archive, so no archive can supply one, including archives an older updater unpacked before this install checked signatures. A receipt holds a random nonce, written at the same time into the version's folder as `.receipt-nonce`, over any file of that name the archive brought. Every updater, older ones included, unpacks into a new folder and renames it into place, so a folder replaced later holds only what its archive brought, never a nonce nothing outside the install has seen. Nothing about the folder's place on disk (device, inode, birth time) counts, so receipts hold across reboots and remounts. A missing, unreadable or mismatched receipt or nonce reads as unverified, never as an error.
- **Replacing a version folder.** A folder is replaced, and the launcher checks a switch's target and records the switch as pending, only while holding `runtime/versions.lock`. Staging reads the state again under it, so a version that became active or either end of a pending switch while its archive downloaded is left as it is.
- **Activation.** The launcher refuses to switch to a version without a record, or to a preview: an update request, `lh use`, `lh rollback` and a pending trial at service start. A pending trial whose target is unverified is abandoned: the backup is restored and the active version starts. The active version always starts, so an install that took the first checking release the old way keeps running and enforces from then on.
- **Cached and pinned versions.** A version already on disk without a receipt is staged again from a verified feed before it is offered or installed. The running version, and either end of a pending switch, are never replaced in place.
- **Previews.** Normal updates refuse any version or feed off the `nightly` track. `lh preview N` still runs PR N's build, and says it is unverified code: previews are not signed.
- **Rollback floor.** `lh rollback` and `lh use` refuse a version with no record (one installed before installs checked signatures) unless given `--allow-unverified`, which prints a warning. The launcher's automatic rollback of a failed update is unchanged.
- **install.sh** carries the trusted keys, stamped in by `selfhost/scripts/stamp-install.ts` when the release is published; the copy in the repo carries none and refuses to run. It verifies the signature with OpenSSL 3 (`openssl pkeyutl -rawin`), using the first `openssl` on `PATH` or Homebrew's `openssl@3` (under `HOMEBREW_PREFIX`, or `/opt/homebrew` and `/usr/local` when it is unset), and falls back to Node.js. A tool is used only after it accepts a built-in probe signature and rejects it over a changed message, which rules out macOS's own LibreSSL and anything that accepts every signature. With neither, it stops and says what to install. It checks the track, version and archive hash before unpacking anything, and unpacks beside `versions/<v>`. The unpacked launcher's `__install` verifies the feed and archive again with its own keys, and only then replaces `versions/<v>` with the unpacked copy and writes the receipt; a refusal leaves `versions/<v>` as it was. It never replaces the running version or either end of a pending switch.

## Consequences

- A token that can only write releases can no longer get code onto an install: it can withhold updates (the stale warning shows that), but anything it publishes is refused.
- Signing does not protect against code that lands on `main`: the nightly builds and signs whatever passes CI there. Protecting `main` is separate work.
- A fresh install is trust on first use: `install.sh` itself is fetched from the release unauthenticated. Updates after that are verified.
- Windows and Linux desktop apps and the phone app's over-the-air updates are outside this decision; the Mac desktop app relies on Apple's code signing.
- Versions installed before installs checked signatures can't be activated by hand without `--allow-unverified`.
