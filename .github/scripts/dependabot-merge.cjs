// Decides what to do with a Dependabot PR once its CI run finishes, and does
// it: merge an eligible PR whose `Check` passed, or turn off auto-merge on an
// ineligible one. Used by .github/workflows/dependabot-merge.yml. See
// docs/specs/dependency-updates.md ("Merge gate for bot PRs").
//
//   node dependabot-merge.cjs --run <CI run id> [--act]
//
// Reads with READ_TOKEN (the workflow's built-in token: contents, pull
// requests, checks and actions read) and GITHUB_REPOSITORY. Without --act it
// only prints the decision and writes `action` to GITHUB_OUTPUT. With --act it
// reads everything again and then writes with WRITE_TOKEN (the fork bot App
// token).
//
// Eligible means: Dependabot's own PR into the default branch, one verified
// commit by Dependabot, every updated dependency a minor or patch update, and
// none of them Pi (`@earendil-works/*`) or typebox. The update types follow
// dependabot/fetch-metadata v3.1.0 (src/dependabot/update_metadata.ts), with
// one difference: a dependency whose type can't be worked out makes the PR
// ineligible instead of being ignored.

const DEPENDABOT = "dependabot[bot]";
// GitHub Actions, the app that reports CI's `Check` (the classic protection on
// main requires `Check` from this app).
const ACTIONS_APP_ID = 15368;
const CHECK = "Check";
const CI_PATH = ".github/workflows/ci.yml";
const SMALL = new Set(["version-update:semver-minor", "version-update:semver-patch"]);
const NEEDS_AGENT = (name) => /^@earendil-works\//.test(name) || name === "typebox";

// fetch-metadata's calculateUpdateType: "" when it can't tell.
function updateTypeFor(from, to) {
	if (!from || !to || from === to) return "";
	const a = from.replace("v", "").split(".");
	const b = to.replace("v", "").split(".");
	if (a[0] !== b[0]) return "version-update:semver-major";
	if (a.length < 2 || b.length < 2 || a[1] !== b[1]) return "version-update:semver-minor";
	return "version-update:semver-patch";
}

function scalar(raw) {
	const value = raw.trim();
	const quoted = /^"([^"\\]*)"$/.exec(value) || /^'([^']*)'$/.exec(value);
	if (quoted) return quoted[1];
	if (/^["'&*!|>%@`#]/.test(value) || value.includes(" #")) return null;
	return value;
}

// The `updated-dependencies` list of a Dependabot commit message, or null
// when the block is missing or isn't the plain shape Dependabot writes.
function updatedDependencies(message) {
	const block = /^-{3}\n(?<body>[\S\s]*?)\n^\.{3}\n/m.exec(message);
	if (!block) return null;
	const lines = block.groups.body.split("\n");
	if (lines.shift() !== "updated-dependencies:") return null;
	const deps = [];
	for (const line of lines) {
		const item = /^- ([a-z-]+): (.*)$/.exec(line);
		const field = /^ {2}([a-z-]+): (.*)$/.exec(line);
		const match = item || field;
		if (!match || (field && deps.length === 0)) return null;
		const value = scalar(match[2]);
		if (value == null) return null;
		if (item) deps.push({});
		deps[deps.length - 1][match[1]] = value;
	}
	if (deps.length === 0 || deps.some((d) => !d["dependency-name"])) return null;
	return deps;
}

// [{ name, updateType }] for a Dependabot commit, or null when it can't be read.
function parseUpdates(message, title = "") {
	const deps = updatedDependencies(message);
	if (!deps) return null;
	const updateRe = /\b[Uu]pdate .* requirement from \S*? ?(?<from>v?\d\S*) to \S*? ?(?<to>v?\d\S*)/;
	const bump = /^Bumps .* from (?<from>v?\d[^ ]*) to (?<to>v?\d[^ ]*)\.$/m.exec(message);
	const update = updateRe.exec(message.split("\n")[0]);
	const titleUpdate = !bump && !update && title ? updateRe.exec(title) : null;
	const one = bump?.groups ?? update?.groups ?? titleUpdate?.groups ?? {};
	// "Updates `name` from A to B" lines, one per dependency in a multi-update PR.
	const listed = new Map();
	for (const m of message.matchAll(/^Updates `(?<name>\S+)` (from (?<from>\S+) )?to (?<to>\S+)$/gm)) {
		const list = listed.get(m.groups.name) ?? [];
		list.push({ from: m.groups.from ?? "", to: m.groups.to });
		listed.set(m.groups.name, list);
	}
	const seen = new Map();
	return deps.map((dep, index) => {
		const name = dep["dependency-name"];
		const nth = seen.get(name) ?? 0;
		seen.set(name, nth + 1);
		const versions = listed.get(name)?.[nth];
		const from = versions?.from || (index === 0 ? (one.from ?? "") : "");
		const to = dep["dependency-version"] || versions?.to || (index === 0 ? (one.to ?? "") : "");
		return { name, updateType: dep["update-type"] || updateTypeFor(from, to) };
	});
}

// Why a PR has to wait for an agent, or null when it may merge on its own.
function ineligibility({ pr, commits }) {
	if (commits.length !== 1) return `it has ${commits.length} commits, not Dependabot's one`;
	const [commit] = commits;
	if (commit.author?.login !== DEPENDABOT) return `its commit is by ${commit.author?.login ?? "an unknown author"}, not Dependabot`;
	if (!commit.commit?.verification?.verified) return "its commit signature is not verified";
	const updates = parseUpdates(commit.commit.message ?? "", pr.title);
	if (!updates) return "its commit message has no readable updated-dependencies block";
	const pi = updates.filter((u) => NEEDS_AGENT(u.name)).map((u) => u.name);
	if (pi.length) return `it touches Pi or typebox (${pi.join(", ")})`;
	const big = updates.filter((u) => !SMALL.has(u.updateType));
	if (big.length) {
		return `not every update is minor or patch (${big.map((u) => `${u.name}: ${u.updateType || "unknown"}`).join(", ")})`;
	}
	return null;
}

// run: the finished CI run. prs: the open PRs from its branch. commits: the
// PR's commits. checks: the latest `Check` check runs on the run's head commit.
// Returns { action: "merge" | "hold" | "none", reason, pr? , sha? }.
function decide({ repo, defaultBranch, run, prs, commits = [], checks = [] }) {
	const none = (reason) => ({ action: "none", reason });
	if (run.status !== "completed") return none(`the CI run is ${run.status}`);
	if (run.event !== "pull_request") return none(`the CI run came from ${run.event}, not a pull request`);
	if (run.path !== CI_PATH) return none(`the run is ${run.path}, not ${CI_PATH}`);
	if (run.head_repository?.full_name !== repo) return none("the branch is in another repository");
	if (!run.head_branch?.startsWith("dependabot/")) return none(`${run.head_branch} is not a Dependabot branch`);
	// Dependabot opened the PR or pushed this commit. A person or an agent who
	// pushes to a Dependabot branch starts a run with themselves as actor.
	if (run.actor?.login !== DEPENDABOT) return none(`the CI run was started by ${run.actor?.login}, not Dependabot`);
	if (prs.length !== 1) return none(`${prs.length} open PRs come from ${run.head_branch}`);
	const [pr] = prs;
	if (pr.user?.login !== DEPENDABOT) return none(`#${pr.number} was opened by ${pr.user?.login}, not Dependabot`);
	if (pr.base?.ref !== defaultBranch) return none(`#${pr.number} targets ${pr.base?.ref}, not ${defaultBranch}`);
	if (pr.head?.sha !== run.head_sha) return none(`#${pr.number} has moved on to ${pr.head?.sha}; that commit's CI run decides`);

	const why = ineligibility({ pr, commits });
	if (why) {
		if (pr.auto_merge) return { action: "hold", reason: `waits for an agent: ${why}; turning auto-merge off`, pr: pr.number, nodeId: pr.node_id };
		return none(`waits for an agent: ${why}`);
	}
	if (run.conclusion !== "success") return none(`eligible, but CI concluded ${run.conclusion}`);
	const fromActions = checks.filter((c) => c.name === CHECK && c.app?.id === ACTIONS_APP_ID);
	if (fromActions.length === 0) return none(`eligible, but no ${CHECK} from GitHub Actions on ${run.head_sha}`);
	const notPassed = fromActions.find((c) => c.status !== "completed" || c.conclusion !== "success");
	if (notPassed) return none(`eligible, but ${CHECK} on ${run.head_sha} is ${notPassed.conclusion ?? notPassed.status}`);
	return { action: "merge", reason: `eligible and ${CHECK} passed on ${run.head_sha}`, pr: pr.number, sha: run.head_sha };
}

async function api(path, { method = "GET", token, body } = {}) {
	const response = await fetch(`https://api.github.com${path}`, {
		method,
		headers: {
			accept: "application/vnd.github+json",
			authorization: `Bearer ${token}`,
			"x-github-api-version": "2022-11-28",
			"user-agent": "dependabot-merge",
			...(body ? { "content-type": "application/json" } : {}),
		},
		body: body ? JSON.stringify(body) : undefined,
	});
	if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
	return response.status === 204 ? null : response.json();
}

async function read(repo, runId, token) {
	const [owner] = repo.split("/");
	const { default_branch: defaultBranch } = await api(`/repos/${repo}`, { token });
	const run = await api(`/repos/${repo}/actions/runs/${runId}`, { token });
	const input = { repo, defaultBranch, run, prs: [] };
	if (run.event !== "pull_request" || run.head_repository?.full_name !== repo || !run.head_branch) return input;
	const query = new URLSearchParams({ state: "open", head: `${owner}:${run.head_branch}`, per_page: "10" });
	input.prs = await api(`/repos/${repo}/pulls?${query}`, { token });
	if (input.prs.length !== 1) return input;
	input.commits = await api(`/repos/${repo}/pulls/${input.prs[0].number}/commits?per_page=100`, { token });
	const checks = new URLSearchParams({ check_name: CHECK, filter: "latest", per_page: "100" });
	input.checks = (await api(`/repos/${repo}/commits/${run.head_sha}/check-runs?${checks}`, { token })).check_runs;
	return input;
}

async function main(argv) {
	const i = argv.indexOf("--run");
	const runId = i === -1 ? null : Number(argv[i + 1]);
	const act = argv.includes("--act");
	const token = process.env.READ_TOKEN;
	const repo = process.env.GITHUB_REPOSITORY;
	if (!runId || !token || !repo) throw new Error("Usage: READ_TOKEN=... GITHUB_REPOSITORY=owner/name dependabot-merge.cjs --run <id> [--act]");

	const decision = decide(await read(repo, runId, token));
	console.log(`CI run ${runId}: ${decision.action}, ${decision.reason}.`);
	if (process.env.GITHUB_OUTPUT) require("node:fs").appendFileSync(process.env.GITHUB_OUTPUT, `action=${decision.action}\n`);
	if (!act || decision.action === "none") return decision;

	const write = process.env.WRITE_TOKEN;
	if (!write) throw new Error("--act needs WRITE_TOKEN (the fork bot App token).");
	if (decision.action === "merge") {
		// `sha` makes GitHub refuse the merge if the PR's head is no longer the
		// commit `Check` passed on. The App bypasses the main ruleset's review
		// rules; the classic protection still requires `Check`.
		const result = await api(`/repos/${repo}/pulls/${decision.pr}/merge`, {
			method: "PUT",
			token: write,
			body: { merge_method: "squash", sha: decision.sha },
		});
		console.log(`Merged #${decision.pr} at ${decision.sha} (squash commit ${result.sha}).`);
	} else {
		const result = await api("/graphql", {
			method: "POST",
			token: write,
			body: {
				query: "mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }",
				variables: { id: decision.nodeId },
			},
		});
		if (result?.errors?.length) throw new Error(`disablePullRequestAutoMerge: ${JSON.stringify(result.errors)}`);
		console.log(`Turned auto-merge off on #${decision.pr}.`);
	}
	return decision;
}

module.exports = { decide, parseUpdates, updateTypeFor, ineligibility };

if (require.main === module) {
	main(process.argv.slice(2)).catch((error) => {
		console.error(error.message);
		process.exit(1);
	});
}
