# Invariants

Properties that must hold in every release. Each names where it is enforced and what proves it. Changing one is a decision of its own, recorded in [docs/decisions](decisions/).

## INV-UPDATE-1

**No self-host install activates code whose feed lacks a valid trusted signature.**

Decision: [0001. Signed self-host updates](decisions/0001-signed-self-host-updates.md).

Enforced by:

- `selfhost/src/feed-signature.ts` and `verifyFeedBytes` in `selfhost/src/release.ts`: the signature, the trusted keys (`selfhost/src/trusted-keys.ts`), the track and the feed's shape.
- `stageVersion` and `installStagedVersion` in `selfhost/src/release.ts`: a version folder is put in place only from an archive that matches the signed hash, and its receipt (`runtime/feed-receipts/<v>.json`, outside anything an archive unpacks into, bound to that folder by a nonce written into it after unpacking) is written only then. `readProvenance` reads a missing, unreadable or mismatched receipt as unverified.
- `activationProblem` in `selfhost/src/release.ts`, checked by the launcher's supervisor (`selfhost/src/supervisor.ts`) before every switch, including a pending trial at service start, and by `lh use` and `lh rollback` (`selfhost/lh.ts`). Only `--allow-unverified`, typed by the person at the machine, gets past it.
- `selfhost/install.sh`, stamped with the trusted keys by `selfhost/scripts/stamp-install.ts`.
- The nightly's `sign` job in `.github/workflows/nightly.yml`, and `selfhost/scripts/feed-check.ts`, which never promotes an unsigned feed.

Proved by:

- `selfhost/tests/feed-signature.test.ts`, `selfhost/tests/install-script.test.ts`, `selfhost/tests/supervisor.test.ts`, `selfhost/tests/update-command.test.ts`, `selfhost/tests/feed-publishing.test.ts`, `tests/self-update.test.ts` and `tests/nightly-workflow.test.ts`.
- By hand, against a test-key build and the feed fixture: [self-hosting: testing signed updates](self-hosting.md#testing-signed-updates).
