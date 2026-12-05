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
// commit by Dependabot that is the PR's head and the commit CI ran on, every
// updated dependency a minor or patch update, and no Pi (`@earendil-works/*`)
// or typebox entry changed anywhere in the PR's package.json or lockfiles.
// Everything comes from the signed commit and the PR's files, never from the
// PR title or body, which anyone with write access can edit. The update types
// follow dependabot/fetch-metadata v3.1.0 (src/dependabot/update_metadata.ts)
// without its PR-title fallback, and a dependency whose type can't be worked
// out makes the PR ineligible instead of being ignored.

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
// Reads only the commit message (signed), never the PR title.
function parseUpdates(message) {
	const deps = updatedDependencies(message);
	if (!deps) return null;
	const updateRe = /\b[Uu]pdate .* requirement from \S*? ?(?<from>v?\d\S*) to \S*? ?(?<to>v?\d\S*)/;
	const bump = /^Bumps .* from (?<from>v?\d[^ ]*) to (?<to>v?\d[^ ]*)\.$/m.exec(message);
	const update = updateRe.exec(message.split("\n")[0]);
	const one = bump?.groups ?? update?.groups ?? {};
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

// Manifests and lockfiles whose Pi and typebox records are compared. Any other
// lockfile format is not read, so a change to one makes the PR wait.
const MANIFEST = /(^|\/)package\.json$/;
const LOCKFILE = /(^|\/)(package-lock|npm-shrinkwrap)\.json$/;
const UNREAD_LOCKFILE = /(^|\/)(yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/;
const WATCHED = (name) => MANIFEST.test(name) || LOCKFILE.test(name);

// Text that names Pi or typebox: `earendil-works` anywhere (the npm scope, a
// registry URL, a GitHub owner), or `typebox` as a whole package name outside
// a scope: `typebox`, `npm:typebox@^1.3.0`, `node_modules/typebox`,
// `https://registry.npmjs.org/typebox/-/typebox-1.3.27.tgz`. Not
// `@sinclair/typebox` or `typebox-codegen`, which are other packages.
const PI_TEXT = /earendil-works|(?<![\w.-])(?<!@[\w.-]+\/)typebox(?![\w.-])/i;
function mentions(value) {
	if (typeof value === "string") return PI_TEXT.test(value);
	if (Array.isArray(value)) return value.some(mentions);
	if (value && typeof value === "object") return Object.entries(value).some(([k, v]) => PI_TEXT.test(k) || mentions(v));
	return false;
}

// Requirement maps: a record's entries here that name Pi or typebox (by key, or
// by an `npm:` alias or URL in the value) are compared one by one, so a bump
// of something else in the same record doesn't count.
const MANIFEST_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies", "peerDependenciesMeta", "bundleDependencies", "bundledDependencies", "overrides", "resolutions"];
const LOCK_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies", "peerDependenciesMeta", "bundleDependencies"];
function requirements(record, fields, id, out) {
	for (const field of fields) {
		const map = record[field];
		if (!map || typeof map !== "object") continue;
		for (const [key, value] of Object.entries(map)) if (PI_TEXT.test(key) || mentions(value)) out[`${id} ${field}:${key}`] = value;
	}
}

// A lockfile record that is itself Pi or typebox: by its install path or name,
// its own `name` (an aliased install), or its version or resolved URL (an
// `npm:` alias or a tarball). It is compared whole.
const isPi = (key, record) => PI_TEXT.test(key) || ["name", "version", "resolved"].some((f) => typeof record[f] === "string" && PI_TEXT.test(record[f]));

// The Pi and typebox records of a package.json or lockfile (lockfileVersion
// 1, 2 or 3, at any depth), as one comparable object: {} when the file is
// absent, null when it can't be read.
function piEntries(filename, text) {
	const doc = json(text);
	if (doc === null || typeof doc !== "object" || Array.isArray(doc)) return null;
	const picked = {};
	if (MANIFEST.test(filename)) {
		if (PI_TEXT.test(String(doc.name ?? ""))) picked.self = doc;
		requirements(doc, MANIFEST_FIELDS, "", picked);
		if (doc.pnpm && typeof doc.pnpm === "object") requirements(doc.pnpm, ["overrides"], "pnpm", picked);
		return picked;
	}
	// v2 and v3: a flat map from install path (any depth) to record.
	if (doc.packages !== undefined) {
		if (!doc.packages || typeof doc.packages !== "object" || Array.isArray(doc.packages)) return null;
		for (const [key, record] of Object.entries(doc.packages)) {
			const id = `packages:${key}`;
			if (!record || typeof record !== "object") {
				if (PI_TEXT.test(key)) picked[id] = record;
			} else if (isPi(key, record)) picked[id] = record;
			else requirements(record, LOCK_FIELDS, id, picked);
		}
	}
	// v1 (and v2's copy of it): a tree of `dependencies`, each record with its
	// `requires` and its own nested installs, which are records of their own.
	const walk = (map, parent) => {
		if (map === undefined) return true;
		if (!map || typeof map !== "object" || Array.isArray(map)) return false;
		for (const [name, record] of Object.entries(map)) {
			const id = `${parent}/${name}`;
			if (!record || typeof record !== "object") {
				if (PI_TEXT.test(name)) picked[id] = record;
				continue;
			}
			const { dependencies: nested, ...own } = record;
			if (isPi(name, own)) picked[id] = own;
			else requirements(own, ["requires"], id, picked);
			if (!walk(nested, id)) return false;
		}
		return true;
	};
	return walk(doc.dependencies, "dependencies") ? picked : null;
}

function json(text) {
	if (text == null) return {};
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

const stable = (value) => JSON.stringify(value, (_, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v));

// files: the PR's changed files from the diff between the merge base and the
// head, each { filename, previous_filename?, status, reads }. `reads` has one
// { path, before, after, beforeExpected, afterExpected } per watched path among
// filename and previous_filename: the text at the merge base and at the head
// (null when absent), and whether the diff says the file exists there.
// filesComplete: false when the file list may be cut off.
// Returns why the files touch Pi or typebox (or can't be checked), or null.
function piChange(files, filesComplete) {
	if (!filesComplete) return "its file list is too long to check for Pi and typebox";
	for (const file of files) {
		const names = [file.filename, file.previous_filename].filter(Boolean);
		for (const name of names) {
			if (/(^|\/)(@earendil-works|typebox)(\/|$)/.test(name)) return `it changes ${name}`;
			if (UNREAD_LOCKFILE.test(name)) return `it changes ${name}, a lockfile this check doesn't read`;
		}
		// A manifest or lockfile renamed or moved away changes what npm installs
		// there in ways this check doesn't follow.
		if (file.previous_filename && file.status !== "copied" && WATCHED(file.previous_filename)) {
			return `it renames ${file.previous_filename} to ${file.filename}`;
		}
		const reads = file.reads ?? [];
		for (const name of names.filter(WATCHED)) {
			if (!reads.some((r) => r.path === name)) return `${name} wasn't read to check for Pi and typebox`;
		}
		for (const r of reads) {
			if ((r.beforeExpected && r.before == null) || (r.afterExpected && r.after == null)) {
				return `${r.path} is missing where the diff says it exists, so it can't be checked for Pi and typebox`;
			}
			const before = piEntries(r.path, r.before);
			const after = piEntries(r.path, r.after);
			if (before === null || after === null) return `${r.path} can't be read to check for Pi and typebox`;
			if (stable(before) !== stable(after)) return `it changes Pi or typebox entries in ${r.path}`;
		}
	}
	return null;
}

// Why a PR has to wait for an agent, or null when it may merge on its own.
function ineligibility({ run, pr, commits, files = [], filesComplete = false }) {
	if (commits.length !== 1) return `it has ${commits.length} commits, not Dependabot's one`;
	const [commit] = commits;
	// The commit read here must be the one CI ran on and the PR's head, so its
	// metadata can't be applied to another commit.
	if (commit.sha !== run.head_sha || commit.sha !== pr.head?.sha) return `its commit ${commit.sha} is not the commit CI ran on (${run.head_sha})`;
	if (commit.author?.login !== DEPENDABOT) return `its commit is by ${commit.author?.login ?? "an unknown author"}, not Dependabot`;
	if (!commit.commit?.verification?.verified) return "its commit signature is not verified";
	const changed = piChange(files, filesComplete);
	if (changed) return changed;
	const updates = parseUpdates(commit.commit.message ?? "");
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
// PR's commits. files and filesComplete: see piChange. checks: the latest
// `Check` check runs on the run's head commit.
// Returns { action: "merge" | "hold" | "none", reason, pr? , sha? }.
function decide({ repo, defaultBranch, run, prs, commits = [], files = [], filesComplete = false, checks = [] }) {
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

	const why = ineligibility({ run, pr, commits, files, filesComplete });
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

// A file's text at a commit, or null when it doesn't exist there.
async function raw(repo, filePath, ref, token) {
	const encoded = filePath.split("/").map(encodeURIComponent).join("/");
	const response = await fetch(`https://api.github.com/repos/${repo}/contents/${encoded}?ref=${ref}`, {
		headers: {
			accept: "application/vnd.github.raw+json",
			authorization: `Bearer ${token}`,
			"x-github-api-version": "2022-11-28",
			"user-agent": "dependabot-merge",
		},
	});
	if (response.status === 404) return null;
	if (!response.ok) throw new Error(`GET contents ${filePath}@${ref}: ${response.status} ${await response.text()}`);
	return response.text();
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
	const [pr] = input.prs;
	input.commits = await api(`/repos/${repo}/pulls/${pr.number}/commits?per_page=100`, { token });
	// What the PR changes is the diff from the merge base to the head, as a
	// squash merge applies it. The compare API's file list is pinned to those
	// two SHAs (the PR's own file list follows the branch). It stops at 300
	// files.
	const compare = await api(`/repos/${repo}/compare/${pr.base.sha}...${pr.head.sha}`, { token });
	const base = compare.merge_base_commit?.sha;
	if (!base) throw new Error(`compare ${pr.base.sha}...${pr.head.sha} has no merge base`);
	const listed = compare.files ?? [];
	input.files = [];
	for (const file of listed) {
		const reads = [];
		for (const filePath of [...new Set([file.filename, file.previous_filename].filter(Boolean))].filter(WATCHED)) {
			const current = filePath === file.filename;
			reads.push({
				path: filePath,
				before: await raw(repo, filePath, base, token),
				after: await raw(repo, filePath, pr.head.sha, token),
				// A renamed or copied file's old path existed at the base; its new
				// path, like an added file's, did not.
				beforeExpected: current ? !["added", "renamed", "copied"].includes(file.status) : true,
				afterExpected: current ? file.status !== "removed" : file.status === "copied",
			});
		}
		input.files.push({ filename: file.filename, previous_filename: file.previous_filename, status: file.status, reads });
	}
	// Read the PR again after the contents: if its head moved, decide() leaves
	// it to the newer commit's run. The list is complete only when it is under
	// the cap and matches the PR's own count of changed files.
	const after = await api(`/repos/${repo}/pulls/${pr.number}`, { token });
	input.prs = [after];
	input.filesComplete = after.head?.sha === pr.head.sha && listed.length < 300 && listed.length === after.changed_files;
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

module.exports = { decide, parseUpdates, updateTypeFor, ineligibility, piChange };

if (require.main === module) {
	main(process.argv.slice(2)).catch((error) => {
		console.error(error.message);
		process.exit(1);
	});
}
