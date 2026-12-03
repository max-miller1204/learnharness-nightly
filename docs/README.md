# Documentation

## User guides

- [Getting started](getting-started.md) — connections, models, sessions, dictation, files, and notes imports.
- [Keyboard shortcuts](keyboard.md) — defaults, rebinding, and navigation.
- [Claude Code](claude-code.md) — use an installed CLI and troubleshoot its connection.
- [Custom and local models](custom-providers.md) — configure an OpenAI-compatible endpoint.
- [Context, caching, and costs](compaction-accounting.md) — understand the session meters and advanced cache preferences.
- [Self-hosting (nightly server)](self-hosting.md): install, updates, rollback, Tailscale access and the `lh` command.
- [Learning-data skill](../skills/learnharness/SKILL.md) — a read-only guide and standalone readers for local learning records.

## Development and maintenance

- [Development](development.md) — setup, configuration, safe local work, debugging, and checks.
- [Architecture](architecture.md) — runtime flows, storage, and integration boundaries.
- [Prompt composition](../src/agent/prompts/README.md) — source fragments and user overrides.
- [Tool-content recovery](tool-content-recovery.md) — display-only recovery of model-authored escaping defects.
- [Fork workflow](fork-workflow.md): the upstream Sync PR, importing upstream PRs, and repository setup.
- [Fork roadmap](fork-roadmap.md): work considered for this fork and deliberately deferred.
- [Decisions](decisions/): recorded design decisions, starting with [signed self-host updates](decisions/0001-signed-self-host-updates.md).
- [Invariants](invariants.md): properties every release must keep, and what enforces them.
- [Desktop builds and releases](desktop-release.md) — packaging, release gates, and updates.

## Teaching method

[The theory of learning and teaching](teaching-methodology.md) is the owner's theory underlying the teaching method. It is not a runtime specification or evidence of measured learning outcomes.

## About these docs

These guides follow the repository source. For a particular installed release, use the documentation at its Git tag and its release notes. Unmerged proposals are not documented as available features.
