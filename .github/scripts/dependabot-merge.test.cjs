const assert = require("node:assert/strict");
const test = require("node:test");
const { decide, parseUpdates, updateTypeFor } = require("./dependabot-merge.cjs");

// Commit messages copied from this repo's Dependabot PRs.
const SINGLE = `Bump cross-spawn from 7.0.6 to 7.1.2 in /apps/mobile

Bumps [cross-spawn](https://github.com/moxystudio/node-cross-spawn) from 7.0.6 to 7.1.2.
- [Release notes](https://github.com/moxystudio/node-cross-spawn/releases)
- [Changelog](https://github.com/moxystudio/node-cross-spawn/blob/master/CHANGELOG.md)
- [Commits](https://github.com/moxystudio/node-cross-spawn/compare/v7.0.6...v7.1.2)

---
updated-dependencies:
- dependency-name: cross-spawn
  dependency-version: 7.1.2
  dependency-type: indirect
...

Signed-off-by: dependabot[bot] <support@github.com>`;

const GROUPED = `chore(deps): bump zod and puppeteer-core

Bumps [zod](https://github.com/colinhacks/zod) and [puppeteer-core](https://github.com/puppeteer/puppeteer). These dependencies needed to be updated together.

Updates \`zod\` from 4.4.3 to 4.6.7
- [Release notes](https://github.com/colinhacks/zod/releases)
- [Commits](https://github.com/colinhacks/zod/compare/v4.4.3...v4.6.7)

Updates \`puppeteer-core\` from 25.8.0 to 25.18.1
- [Release notes](https://github.com/puppeteer/puppeteer/releases)
- [Changelog](https://github.com/puppeteer/puppeteer/blob/main/CHANGELOG.md)
- [Commits](https://github.com/puppeteer/puppeteer/compare/puppeteer-core-v25.8.0...puppeteer-core-v25.18.1)

---
updated-dependencies:
- dependency-name: zod
  dependency-version: 4.6.7
  dependency-type: direct:production
- dependency-name: puppeteer-core
  dependency-version: 25.18.1
  dependency-type: direct:production
...

Signed-off-by: dependabot[bot] <support@github.com>`;

const QUOTED = `chore(deps): bump @hono/node-server from 2.1.5 to 2.1.9

Bumps [@hono/node-server](https://github.com/honojs/node-server) from 2.1.5 to 2.1.9.
- [Release notes](https://github.com/honojs/node-server/releases)
- [Commits](https://github.com/honojs/node-server/compare/v2.1.5...v2.1.9)

---
updated-dependencies:
- dependency-name: "@hono/node-server"
  dependency-version: 2.1.9
  dependency-type: indirect
...

Signed-off-by: dependabot[bot] <support@github.com>`;

const message = (from, to, name = "left-pad", extra = "") => `Bump ${name} from ${from} to ${to}

Bumps [${name}](https://example.test) from ${from} to ${to}.

---
updated-dependencies:
- dependency-name: ${name.startsWith("@") ? `"${name}"` : name}
  dependency-version: ${to}
  dependency-type: direct:production
${extra}...

Signed-off-by: dependabot[bot] <support@github.com>`;

test("update types follow fetch-metadata", () => {
	assert.equal(updateTypeFor("7.0.6", "7.1.2"), "version-update:semver-minor");
	assert.equal(updateTypeFor("8.22.1", "8.22.4"), "version-update:semver-patch");
	assert.equal(updateTypeFor("v4.1.0", "v5.0.0"), "version-update:semver-major");
	assert.equal(updateTypeFor("", "1.0.0"), "");
	assert.equal(updateTypeFor("1.0.0", "1.0.0"), "");
});

test("a single update reads its versions from the Bumps line", () => {
	assert.deepEqual(parseUpdates(SINGLE), [{ name: "cross-spawn", updateType: "version-update:semver-minor" }]);
});

test("a grouped update reads each dependency's Updates line", () => {
	assert.deepEqual(parseUpdates(GROUPED), [
		{ name: "zod", updateType: "version-update:semver-minor" },
		{ name: "puppeteer-core", updateType: "version-update:semver-minor" },
	]);
});

test("a quoted scoped name is unquoted", () => {
	assert.deepEqual(parseUpdates(QUOTED), [{ name: "@hono/node-server", updateType: "version-update:semver-patch" }]);
});

test("an update-type in the block wins over the versions", () => {
	const msg = message("1.0.0", "1.0.1", "left-pad", "  update-type: version-update:semver-major\n");
	assert.deepEqual(parseUpdates(msg), [{ name: "left-pad", updateType: "version-update:semver-major" }]);
});

test("a message without a readable block gives null", () => {
	assert.equal(parseUpdates("Bump x from 1.0.0 to 1.0.1"), null);
	assert.equal(parseUpdates(message("1.0.0", "1.0.1").replace("updated-dependencies:", "other:")), null);
	assert.equal(parseUpdates(message("1.0.0", "1.0.1").replace("  dependency-type", "    nested: [a]\n  dependency-type")), null);
	assert.equal(parseUpdates(message("1.0.0", "1.0.1").replace("- dependency-name: left-pad", "- dependency-name: @bad/unquoted")), null);
});

// A finished CI run on a Dependabot PR, as the API returns it.
const SHA = "54a73e1e77c2d7288dfbfb15b21c105a4f0da770";
const REPO = "max-miller1204/learnharness-nightly";
const run = (over = {}) => ({
	id: 47156134850,
	status: "completed",
	conclusion: "success",
	event: "pull_request",
	path: ".github/workflows/ci.yml",
	head_sha: SHA,
	head_branch: "dependabot/npm_and_yarn/apps/mobile/cross-spawn-7.1.2",
	head_repository: { full_name: REPO },
	actor: { login: "dependabot[bot]" },
	...over,
});
const pr = (over = {}) => ({
	number: 463,
	node_id: "PR_node",
	title: "Bump cross-spawn from 7.0.6 to 7.1.2 in /apps/mobile",
	user: { login: "dependabot[bot]" },
	base: { ref: "main" },
	head: { sha: SHA },
	auto_merge: null,
	...over,
});
const commit = (msg = SINGLE, over = {}) => ({
	author: { login: "dependabot[bot]" },
	commit: { message: msg, verification: { verified: true } },
	...over,
});
const check = (over = {}) => ({ name: "Check", app: { id: 15368 }, status: "completed", conclusion: "success", ...over });
const input = (over = {}) => ({
	repo: REPO,
	defaultBranch: "main",
	run: run(),
	prs: [pr()],
	commits: [commit()],
	checks: [check()],
	...over,
});

test("an eligible PR whose Check passed merges at the run's head commit", () => {
	assert.deepEqual(decide(input()), {
		action: "merge",
		reason: `eligible and Check passed on ${SHA}`,
		pr: 463,
		sha: SHA,
	});
});

test("a grouped minor batch merges", () => {
	assert.equal(decide(input({ commits: [commit(GROUPED)] })).action, "merge");
});

test("a red CI run or a Check that did not pass waits", () => {
	assert.equal(decide(input({ run: run({ conclusion: "failure" }) })).action, "none");
	assert.equal(decide(input({ checks: [] })).action, "none");
	assert.equal(decide(input({ checks: [check({ conclusion: "failure" })] })).action, "none");
	assert.equal(decide(input({ checks: [check({ app: { id: 1 } })] })).action, "none");
	assert.equal(decide(input({ checks: [check(), check({ conclusion: "cancelled" })] })).action, "none");
});

test("a PR that moved past the run's commit is left to the newer run", () => {
	const d = decide(input({ prs: [pr({ head: { sha: "f".repeat(40) } })] }));
	assert.equal(d.action, "none");
	assert.match(d.reason, /moved on/);
});

test("runs not started by Dependabot, or not CI on a Dependabot PR branch, do nothing", () => {
	for (const over of [
		{ actor: { login: "max-miller1204" } },
		{ actor: { login: "jeb-agent[bot]" } },
		{ event: "push" },
		{ path: ".github/workflows/other.yml" },
		{ head_branch: "jeb/fix" },
		{ head_repository: { full_name: "someone/fork" } },
		{ status: "in_progress" },
	]) {
		assert.equal(decide(input({ run: run(over) })).action, "none", JSON.stringify(over));
	}
});

test("a PR not by Dependabot, not into main, or not exactly one, does nothing", () => {
	assert.equal(decide(input({ prs: [pr({ user: { login: "max-miller1204" } })] })).action, "none");
	assert.equal(decide(input({ prs: [pr({ base: { ref: "upstream-main" } })] })).action, "none");
	assert.equal(decide(input({ prs: [] })).action, "none");
	assert.equal(decide(input({ prs: [pr(), pr({ number: 464 })] })).action, "none");
});

test("someone else's commit, an extra commit or an unverified one makes it wait", () => {
	for (const commits of [
		[commit(SINGLE, { author: { login: "max-miller1204" } })],
		[commit(), commit()],
		[commit(SINGLE, { commit: { message: SINGLE, verification: { verified: false } } })],
	]) {
		const d = decide(input({ commits }));
		assert.equal(d.action, "none");
		assert.match(d.reason, /waits for an agent/);
	}
});

test("a major, Pi or typebox waits for an agent, even with Check green", () => {
	for (const msg of [
		message("4.1.0", "5.0.0"),
		message("1.4.0", "1.4.1", "@earendil-works/pi-ai"),
		message("1.3.27", "1.3.28", "typebox"),
		message("1.0.0", "1.0.1", "left-pad", "  update-type: version-update:semver-major\n"),
	]) {
		const d = decide(input({ commits: [commit(msg)] }));
		assert.equal(d.action, "none", msg);
		assert.match(d.reason, /waits for an agent/);
	}
});

test("a grouped PR with one dependency of unknown type waits", () => {
	const msg = GROUPED.replace("Updates `puppeteer-core` from 25.8.0 to 25.18.1\n", "").replace("  dependency-version: 25.18.1\n", "");
	const d = decide(input({ commits: [commit(msg)] }));
	assert.equal(d.action, "none");
	assert.match(d.reason, /puppeteer-core: unknown/);
});

test("an ineligible PR with auto-merge on has it turned off, even with CI red", () => {
	const d = decide(input({
		run: run({ conclusion: "failure" }),
		prs: [pr({ auto_merge: { merge_method: "squash" } })],
		commits: [commit(message("4.1.0", "5.0.0"))],
	}));
	assert.equal(d.action, "hold");
	assert.equal(d.pr, 463);
	assert.equal(d.nodeId, "PR_node");
});

test("an eligible PR with auto-merge already on still merges directly", () => {
	assert.equal(decide(input({ prs: [pr({ auto_merge: { merge_method: "squash" } })] })).action, "merge");
});
