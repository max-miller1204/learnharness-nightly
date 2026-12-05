// Rules every workflow in .github/workflows must keep (docs/fork-workflow.md,
// "Secrets"):
// - No workflow asks for GitHub OIDC tokens (`id-token`, or `write-all`, which
//   includes it).
// - The signing, notarization and OpenRouter secrets live only in
//   environments that only main may use. A job that reads one must declare one
//   of those environments; a job without an environment can't read them, and
//   nothing outside a job (workflow-level `env`, `run-name`, ...) may name them.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const yaml = require("js-yaml");

const WORKFLOWS = path.join(__dirname, "..", "workflows");

// Each of these is a secret of only these environments, all `main` only.
const ENVIRONMENT_SECRETS = {
	APPLE_API_ISSUER: ["desktop-signing", "mobile-release"],
	APPLE_API_KEY: ["desktop-signing", "mobile-release"],
	APPLE_API_KEY_ID: ["desktop-signing", "mobile-release"],
	MAC_CSC_LINK: ["desktop-signing"],
	MAC_CSC_KEY_PASSWORD: ["desktop-signing"],
	OPENROUTER_API_KEY: ["openrouter"],
};

// Upstream's desktop release: disabled in this fork (docs/fork-workflow.md,
// "One-time repository settings") and kept as upstream wrote it so the sync
// merges cleanly. With no repository-level copies of these secrets it reads
// nothing.
const UPSTREAM_ONLY = new Set(["release.yml"]);

function workflows() {
	return fs
		.readdirSync(WORKFLOWS)
		.filter((name) => /\.ya?ml$/.test(name))
		.map((name) => ({ name, doc: yaml.load(fs.readFileSync(path.join(WORKFLOWS, name), "utf8")) }));
}

// The names of the six that a piece of workflow reads, by `secrets.NAME` or
// `secrets['NAME']`.
function secretsRead(node) {
	const text = JSON.stringify(node ?? null);
	return Object.keys(ENVIRONMENT_SECRETS).filter((name) =>
		new RegExp(`secrets\\s*(\\.\\s*${name}\\b|\\[\\s*['"]${name}['"]\\s*\\])`).test(text),
	);
}

// The environment names a job can end up with: a literal, or the results of
// an expression such as `cond && 'desktop-signing' || ''` (the quoted values
// after `&&` or `||`, not the ones compared in the condition).
function environmentNames(environment) {
	const name = typeof environment === "string" ? environment : environment?.name;
	if (typeof name !== "string" || name.trim() === "") return [];
	if (!name.includes("${{")) return [name.trim()];
	return [...name.matchAll(/(?:&&|\|\||\$\{\{)\s*'([^']*)'/g)].map((m) => m[1]).filter((n) => n !== "");
}

function idTokenProblems(where, permissions) {
	if (permissions === "write-all") return [`${where}: permissions: write-all includes id-token`];
	if (permissions && typeof permissions === "object" && "id-token" in permissions && permissions["id-token"] !== "none") {
		return [`${where}: asks for id-token: ${permissions["id-token"]}`];
	}
	return [];
}

test("no workflow asks for GitHub OIDC tokens", () => {
	const problems = [];
	for (const { name, doc } of workflows()) {
		problems.push(...idTokenProblems(name, doc.permissions));
		for (const [id, job] of Object.entries(doc.jobs ?? {})) problems.push(...idTokenProblems(`${name} job ${id}`, job.permissions));
	}
	assert.deepEqual(problems, []);
});

test("the six secrets are read only by jobs in their main-only environments", () => {
	const problems = [];
	for (const { name, doc } of workflows()) {
		if (UPSTREAM_ONLY.has(name)) continue;
		const { jobs = {}, ...outside } = doc;
		if (/toJSON\(\s*secrets\s*\)/i.test(JSON.stringify(doc))) problems.push(`${name}: toJSON(secrets) dumps every secret`);
		for (const secret of secretsRead(outside)) problems.push(`${name}: ${secret} outside a job`);
		for (const [id, job] of Object.entries(jobs)) {
			const names = environmentNames(job.environment);
			for (const secret of secretsRead(job)) {
				if (names.length === 0) problems.push(`${name} job ${id}: reads ${secret} without an environment`);
				const wrong = names.filter((n) => !ENVIRONMENT_SECRETS[secret].includes(n));
				if (wrong.length) problems.push(`${name} job ${id}: reads ${secret} in ${wrong.join(", ")}, not ${ENVIRONMENT_SECRETS[secret].join(" or ")}`);
			}
		}
	}
	assert.deepEqual(problems, []);
});

test("the checks catch what they guard against", () => {
	assert.deepEqual(secretsRead({ env: { A: "${{ secrets.MAC_CSC_LINK }}", B: "${{ secrets['OPENROUTER_API_KEY'] }}" } }), ["MAC_CSC_LINK", "OPENROUTER_API_KEY"]);
	assert.deepEqual(secretsRead({ env: { A: "${{ secrets.APPLE_API_KEY_ID }}" } }), ["APPLE_API_KEY_ID"]);
	assert.deepEqual(secretsRead({ env: { A: "${{ secrets.FEED_SIGNING_KEY }}" } }), []);
	assert.deepEqual(environmentNames(undefined), []);
	assert.deepEqual(environmentNames({ name: "${{ cond && 'desktop-signing' || '' }}", deployment: false }), ["desktop-signing"]);
	assert.deepEqual(environmentNames("openrouter"), ["openrouter"]);
	assert.deepEqual(environmentNames("${{ matrix.platform == 'mac-arm64' && 'desktop-signing' || '' }}"), ["desktop-signing"]);
	assert.deepEqual(environmentNames("${{ github.event_name == 'push' && 'open' || 'openrouter' }}"), ["open", "openrouter"]);
	assert.equal(idTokenProblems("w", { "id-token": "write" }).length, 1);
	assert.equal(idTokenProblems("w", "write-all").length, 1);
	assert.equal(idTokenProblems("w", { contents: "read", "id-token": "none" }).length, 0);
});
