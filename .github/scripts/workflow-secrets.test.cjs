// Rules every workflow in .github/workflows must keep (docs/fork-workflow.md,
// "Secrets"):
// - No workflow asks for GitHub OIDC tokens (`id-token`, or `write-all`, which
//   includes it).
// - The signing, notarization and OpenRouter secrets live only in
//   environments that only main may use. A job reads one only when every
//   environment it can end up in holds it. Nothing outside a job
//   (workflow-level `env`, `run-name`, ...) may read them.
// - No expression reads the whole `secrets` context (`toJSON(secrets)`,
//   `secrets.*`) or picks a secret by a computed name (`secrets[expr]`).
// - No call to a reusable workflow uses `secrets: inherit`, which hands it
//   every secret. A call may pass one of these secrets on only under its own
//   name (`NAME: ${{ secrets.NAME }}`), to a workflow in this repository that
//   declares it, and must pass every one of them that workflow declares. A reusable workflow sees only what its caller passes, even in
//   a job that declares the environment; that job's environment value then
//   wins, and the job is checked like any other.
// - Only nightly.yml's `feed` job (the AI release notes) takes the
//   `openrouter` environment.
//
// Only expressions are read: `${{ ... }}` anywhere, and `if:` values. Text in
// a script outside `${{ }}`, and quoted strings inside an expression, are not
// reads.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const yaml = require("js-yaml");

const WORKFLOWS = path.join(__dirname, "..", "workflows");

// Each of these is a secret of only these environments, all `main` only.
// Secret and environment names are case-insensitive in GitHub; keys here are
// upper case and environments lower case.
const ENVIRONMENT_SECRETS = {
	APPLE_API_ISSUER: ["desktop-signing", "mobile-release"],
	APPLE_API_KEY: ["desktop-signing", "mobile-release"],
	APPLE_API_KEY_ID: ["desktop-signing", "mobile-release"],
	MAC_CSC_LINK: ["desktop-signing"],
	MAC_CSC_KEY_PASSWORD: ["desktop-signing"],
	// The nightly's AI release notes only (OPENROUTER_ONLY_FOR).
	OPENROUTER_API_KEY: ["openrouter"],
};

// The one job that may take the `openrouter` environment.
const OPENROUTER_ONLY_FOR = { workflow: "nightly.yml", job: "feed" };

// Upstream's desktop release: disabled in this fork (docs/fork-workflow.md,
// "One-time repository settings") and kept as upstream wrote it so the sync
// merges cleanly. With no repository-level copies of these secrets it reads
// nothing. It is still held to the `secrets: inherit` and id-token rules.
const UPSTREAM_ONLY = new Set(["release.yml"]);

function workflows() {
	return fs
		.readdirSync(WORKFLOWS)
		.filter((name) => /\.ya?ml$/.test(name))
		.map((name) => ({ name, doc: yaml.load(fs.readFileSync(path.join(WORKFLOWS, name), "utf8")) }));
}

// --- Expressions ---

// The `${{ ... }}` bodies in a string. A `}}` inside a quoted string doesn't
// end one.
function expressionsIn(text) {
	const found = [];
	let at = text.indexOf("${{");
	while (at !== -1) {
		let i = at + 3;
		let quoted = false;
		for (; i < text.length; i++) {
			if (text[i] === "'") quoted = !quoted;
			else if (!quoted && text.startsWith("}}", i)) break;
		}
		found.push(text.slice(at + 3, i));
		at = text.indexOf("${{", i + 2);
	}
	return found;
}

// Every expression in a piece of workflow, with `if:` values read as
// expressions even without `${{ }}`.
function expressions(node, key) {
	if (typeof node === "string") {
		if (key === "if" && !node.includes("${{")) return [node];
		return expressionsIn(node);
	}
	if (Array.isArray(node)) return node.flatMap((item) => expressions(item));
	if (node && typeof node === "object") return Object.entries(node).flatMap(([k, v]) => expressions(v, k));
	return [];
}

function tokens(expression) {
	const out = [];
	const re = /\s*(?:('(?:[^']|'')*')|(\d+(?:\.\d+)?)|([A-Za-z_][A-Za-z0-9_-]*)|(==|!=|<=|>=|&&|\|\||[.[\](),!<>*])|(\S))/gy;
	let m;
	while (re.lastIndex < expression.length && (m = re.exec(expression))) {
		if (m[1] !== undefined) out.push({ type: "string", value: m[1].slice(1, -1).replace(/''/g, "'") });
		else if (m[2] !== undefined) out.push({ type: "number", value: Number(m[2]) });
		else if (m[3] !== undefined) out.push({ type: "name", value: m[3] });
		else if (m[4] !== undefined) out.push({ type: m[4] });
		else if (m[5] !== undefined) out.push({ type: "other", value: m[5] });
		else break;
	}
	return out;
}

// What an expression does with the `secrets` context: the names it reads
// (upper case), and whether it reads the whole context or a computed name.
function secretUses(expression) {
	const t = tokens(expression);
	const uses = { names: new Set(), whole: false, computed: false };
	t.forEach((tok, i) => {
		if (tok.type !== "name" || tok.value.toLowerCase() !== "secrets" || t[i - 1]?.type === ".") return;
		const [a, b, c] = [t[i + 1], t[i + 2], t[i + 3]];
		if (a?.type === "." && b?.type === "name") uses.names.add(b.value.toUpperCase());
		else if (a?.type === "[" && b?.type === "string" && c?.type === "]") uses.names.add(b.value.toUpperCase());
		else if (a?.type === "[") uses.computed = true;
		else uses.whole = true;
	});
	return uses;
}

function secretProblems(where, node) {
	const problems = [];
	const read = new Set();
	for (const expression of expressions(node)) {
		const uses = secretUses(expression);
		if (uses.whole) problems.push(`${where}: reads the whole secrets context in \`${expression.trim()}\``);
		if (uses.computed) problems.push(`${where}: reads a secret by a computed name in \`${expression.trim()}\``);
		for (const name of uses.names) if (name in ENVIRONMENT_SECRETS) read.add(name);
	}
	return { problems, read: [...read] };
}

// --- Environments ---

const UNKNOWN = Symbol("unknown");
// Unknown values known to be truthy or falsy: `x && 'a'` is either a falsy x
// or 'a', so `x && 'a' || 'b'` can only be 'a' or 'b'.
const UNKNOWN_TRUTHY = Symbol("unknown truthy");
const UNKNOWN_FALSY = Symbol("unknown falsy");

// The values an expression can produce: known literals, or unknowns for
// anything that depends on a context, a variable or a function. Enough of
// GitHub's expression grammar for `cond && 'name' || 'other'`.
function results(expression) {
	const t = tokens(expression);
	let i = 0;
	// true, false, or undefined when it can't be known.
	const truthy = (v) =>
		v === UNKNOWN ? undefined : v === UNKNOWN_TRUTHY ? true : v === UNKNOWN_FALSY ? false : !(v === false || v === null || v === "" || v === 0 || Number.isNaN(v));
	const fail = () => {
		throw new Error(`can't read \`${expression}\``);
	};
	function or() {
		let left = and();
		while (t[i]?.type === "||") {
			i++;
			const right = and();
			left = left.flatMap((v) => (truthy(v) === undefined ? [UNKNOWN_TRUTHY, ...right] : truthy(v) ? [v] : right));
		}
		return left;
	}
	function and() {
		let left = compare();
		while (t[i]?.type === "&&") {
			i++;
			const right = compare();
			left = left.flatMap((v) => (truthy(v) === undefined ? [UNKNOWN_FALSY, ...right] : truthy(v) ? right : [v]));
		}
		return left;
	}
	function compare() {
		let left = unary();
		while (["==", "!=", "<", ">", "<=", ">="].includes(t[i]?.type)) {
			i++;
			unary();
			left = [true, false];
		}
		return left;
	}
	function unary() {
		if (t[i]?.type === "!") {
			i++;
			unary();
			return [true, false];
		}
		return primary();
	}
	function primary() {
		const tok = t[i++];
		if (!tok) fail();
		if (tok.type === "(") {
			const inner = or();
			if (t[i++]?.type !== ")") fail();
			return inner;
		}
		if (tok.type === "string" || tok.type === "number") return [tok.value];
		if (tok.type !== "name") fail();
		const word = tok.value.toLowerCase();
		if (word === "true" || word === "false") return [word === "true"];
		if (word === "null") return [null];
		// A context path or a function call.
		if (t[i]?.type === "(") {
			let depth = 0;
			do {
				if (t[i]?.type === "(") depth++;
				else if (t[i]?.type === ")") depth--;
				else if (!t[i]) fail();
				i++;
			} while (depth > 0);
		}
		while (t[i]?.type === "." || t[i]?.type === "[") {
			if (t[i].type === ".") {
				i += 2;
			} else {
				let depth = 0;
				do {
					if (t[i]?.type === "[") depth++;
					else if (t[i]?.type === "]") depth--;
					else if (!t[i]) fail();
					i++;
				} while (depth > 0);
			}
		}
		return [UNKNOWN];
	}
	try {
		const out = or();
		return i === t.length ? out : [UNKNOWN];
	} catch {
		return [UNKNOWN];
	}
}

// The environments a job can run in: names, "" for none, or UNKNOWN.
function environmentResults(environment) {
	const value = environment && typeof environment === "object" ? environment.name : environment;
	if (value === undefined || value === null) return [""];
	if (typeof value !== "string") return [UNKNOWN];
	const whole = /^\s*\$\{\{([\s\S]*)\}\}\s*$/.exec(value);
	if (!value.includes("${{")) return [value.trim()];
	if (!whole || expressionsIn(value).length !== 1) return [UNKNOWN];
	return [...new Set(results(whole[1]).map((v) => (typeof v === "string" ? v.trim() : UNKNOWN)))];
}

const show = (v) => (v === UNKNOWN ? "an unknown value" : v === "" ? "no environment" : `\`${v}\``);

// --- The rules ---

// `NAME: ${{ secrets.NAME }}` under a call's `secrets:`, for one of the six.
function passedOn(key, value) {
	const m = /^\s*\$\{\{\s*secrets\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}\s*$/i.exec(String(value));
	return Boolean(m && m[1].toUpperCase() === key.toUpperCase() && key.toUpperCase() in ENVIRONMENT_SECRETS);
}

function declaredSecrets(doc) {
	const declared = doc?.on?.workflow_call?.secrets;
	return new Set(Object.keys(declared && typeof declared === "object" ? declared : {}).map((k) => k.toUpperCase()));
}

function workflowProblems(files) {
	const byName = new Map(files.map((f) => [f.name, f.doc]));
	const problems = [];
	for (const { name, doc } of files) {
		const { jobs = {}, ...outside } = doc ?? {};
		for (const [id, job] of Object.entries(jobs)) {
			if (job?.secrets === "inherit") problems.push(`${name} job ${id}: \`secrets: inherit\` hands every secret to ${job.uses}`);
		}
		if (UPSTREAM_ONLY.has(name)) continue;
		const top = secretProblems(name, outside);
		problems.push(...top.problems, ...top.read.map((secret) => `${name}: reads ${secret} outside a job`));
		for (const [id, job] of Object.entries(jobs)) {
			const where = `${name} job ${id}`;
			// A pass-through under a call's own name is not a read here; the
			// called workflow's jobs are checked where they read it.
			let checked = job;
			// A call to a workflow here must pass on, by name, every one of these
			// secrets it declares: one left out reads as empty in the called job,
			// which then signs or calls OpenRouter without it.
			const calls = typeof job?.uses === "string" && /^\.\/\.github\/workflows\/([^/@]+)$/.exec(job.uses);
			const called = calls && byName.get(calls[1]);
			if (called) {
				const passed = new Set(
					Object.entries(job.secrets && typeof job.secrets === "object" ? job.secrets : {})
						.filter(([key, value]) => passedOn(key, value))
						.map(([key]) => key.toUpperCase()),
				);
				for (const secret of declaredSecrets(called)) {
					if (secret in ENVIRONMENT_SECRETS && !passed.has(secret)) problems.push(`${where}: doesn't pass ${secret} to ${job.uses}, which declares it`);
				}
			}
			if (job?.uses && job.secrets && typeof job.secrets === "object") {
				const local = /^\.\/\.github\/workflows\/([^/@]+)$/.exec(job.uses);
				const callee = local && byName.get(local[1]);
				const kept = {};
				for (const [key, value] of Object.entries(job.secrets)) {
					if (!passedOn(key, value)) kept[key] = value;
					else if (!callee) problems.push(`${where}: passes ${key.toUpperCase()} to ${job.uses}, which is not a workflow in this repository`);
					else if (!declaredSecrets(callee).has(key.toUpperCase())) problems.push(`${where}: passes ${key.toUpperCase()} to ${job.uses}, which doesn't declare it`);
				}
				checked = { ...job, secrets: kept };
			}
			const { problems: found, read } = secretProblems(where, checked);
			problems.push(...found);
			if (read.length === 0) continue;
			const environments = environmentResults(job?.environment);
			for (const secret of read) {
				const allowed = ENVIRONMENT_SECRETS[secret];
				const wrong = [...new Set(environments.map((e) => (typeof e === "string" ? e.toLowerCase() : e)))].filter((e) => !allowed.includes(e));
				if (wrong.length) problems.push(`${where}: reads ${secret} but can run in ${wrong.map(show).join(", ")}; it must always be ${allowed.join(" or ")}`);
			}
		}
	}
	return problems;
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
	assert.deepEqual(workflowProblems(workflows()), []);
});

// Jobs other than OPENROUTER_ONLY_FOR that can run in `openrouter`.
function openrouterProblems(files) {
	const problems = [];
	for (const { name, doc } of files) {
		for (const [id, job] of Object.entries(doc?.jobs ?? {})) {
			if (name === OPENROUTER_ONLY_FOR.workflow && id === OPENROUTER_ONLY_FOR.job) continue;
			if (environmentResults(job?.environment).some((e) => typeof e === "string" && e.toLowerCase() === "openrouter")) {
				problems.push(`${name} job ${id}: takes the openrouter environment, which only ${OPENROUTER_ONLY_FOR.workflow} job ${OPENROUTER_ONLY_FOR.job} uses`);
			}
		}
	}
	return problems;
}

// --- The checks catch what they guard against ---

const job = (extra) => ({ "runs-on": "ubuntu-24.04", steps: [{ run: "true" }], ...extra });
const one = (jobs, rest = {}) => workflowProblems([{ name: "w.yml", doc: { on: "push", ...rest, jobs } }]);
const stepEnv = (env, extra = {}) => job({ ...extra, steps: [{ run: "true", env }] });

test("secret names match case-insensitively, by property or by index", () => {
	assert.deepEqual([...secretUses("secrets.mac_csc_link").names], ["MAC_CSC_LINK"]);
	assert.deepEqual([...secretUses("SECRETS [ 'Openrouter_Api_Key' ]").names], ["OPENROUTER_API_KEY"]);
	assert.deepEqual([...secretUses("Secrets . APPLE_API_KEY_ID").names], ["APPLE_API_KEY_ID"]);
	assert.equal(one({ a: stepEnv({ K: "${{ secrets.Mac_Csc_Link }}" }) }).length, 1);
	assert.deepEqual(one({ a: stepEnv({ K: "${{ secrets.FEED_SIGNING_KEY }}" }) }), []);
});

test("whole-context and computed reads fail anywhere, even in an approved environment", () => {
	for (const expression of ["toJSON(secrets)", "toJSON (secrets)", "toJSON( SECRETS )", "secrets.*", "format('{0}', secrets)", "secrets"]) {
		assert.ok(secretUses(expression).whole, expression);
	}
	for (const expression of ["secrets[matrix.name]", "secrets[format('MAC_{0}', 'CSC_LINK')]", "secrets[ inputs.which ]"]) {
		assert.ok(secretUses(expression).computed, expression);
	}
	const problems = one({ a: stepEnv({ K: "${{ toJSON (secrets) }}" }, { environment: "openrouter" }) });
	assert.equal(problems.length, 1);
	assert.match(problems[0], /whole secrets context/);
	assert.match(one({ a: stepEnv({ K: "${{ secrets[matrix.k] }}" }) })[0], /computed name/);
});

test("script text and quoted strings are not reads; if: values are", () => {
	assert.deepEqual(one({ a: job({ steps: [{ run: "echo secrets.MAC_CSC_LINK toJSON(secrets)" }] }) }), []);
	assert.deepEqual(one({ a: stepEnv({ K: "${{ format('secrets.MAC_CSC_LINK {0}', 'x}}') }}" }) }), []);
	assert.deepEqual(one({ a: job({ steps: [{ if: "github.event_name == 'secrets'", run: "true" }] }) }), []);
	assert.equal(one({ a: job({ if: "secrets.OPENROUTER_API_KEY != ''" }) }).length, 1);
	assert.equal(one({ a: job({ steps: [{ if: "${{ secrets.MAC_CSC_LINK }}", run: "true" }] }) }).length, 1);
	assert.equal(one({}, { env: { K: "${{ secrets.MAC_CSC_LINK }}" } }).length, 1);
	assert.equal(one({}, { "run-name": "${{ secrets.OPENROUTER_API_KEY }}" }).length, 1);
});

test("an environment is approved only when every result is one of the secret's environments", () => {
	const envIs = (environment, expected) => assert.deepEqual(new Set(environmentResults(environment)), new Set(expected));
	envIs(undefined, [""]);
	envIs("openrouter", ["openrouter"]);
	envIs({ name: "openrouter", deployment: false }, ["openrouter"]);
	envIs("${{ matrix.platform == 'mac-arm64' && !inputs.dry_run && 'desktop-signing' || '' }}", ["desktop-signing", ""]);
	envIs("${{ inputs.sign && 'desktop-signing' || 'mobile-release' }}", ["desktop-signing", "mobile-release"]);
	envIs("${{ cond && 'desktop-signing' }}", [UNKNOWN, "desktop-signing"]);
	envIs("${{ inputs.environment }}", [UNKNOWN]);
	envIs("${{ vars.ENV || 'openrouter' }}", [UNKNOWN, "openrouter"]);
	envIs("signing-${{ inputs.kind }}", [UNKNOWN]);
	envIs("${{ 'a' }}-${{ 'b' }}", [UNKNOWN]);

	const reads = (environment) => one({ a: stepEnv({ K: "${{ secrets.APPLE_API_KEY }}" }, { environment }) });
	assert.deepEqual(reads("desktop-signing"), []);
	assert.deepEqual(reads("Mobile-Release"), []);
	assert.deepEqual(reads("${{ inputs.sign && 'desktop-signing' || 'mobile-release' }}"), []);
	assert.equal(reads(undefined).length, 1);
	assert.equal(reads("openrouter").length, 1);
	assert.match(reads("${{ cond && 'desktop-signing' || '' }}")[0], /no environment/);
	assert.match(reads("${{ cond && 'desktop-signing' }}")[0], /unknown/);
	assert.match(reads("${{ inputs.environment }}")[0], /unknown/);
});

test("calls pass these secrets on only by name, to a local workflow that declares them", () => {
	const callee = {
		on: { workflow_call: { secrets: { MAC_CSC_LINK: { required: false } } } },
		jobs: { sign: stepEnv({ K: "${{ secrets.MAC_CSC_LINK }}" }, { environment: "desktop-signing" }) },
	};
	const run = (call) => workflowProblems([{ name: "callee.yml", doc: callee }, { name: "caller.yml", doc: { on: "push", jobs: { c: call } } }]);
	const uses = "./.github/workflows/callee.yml";
	assert.deepEqual(run({ uses, secrets: { MAC_CSC_LINK: "${{ secrets.MAC_CSC_LINK }}" } }), []);
	assert.deepEqual(run({ uses, secrets: { mac_csc_link: "${{ Secrets.Mac_Csc_Link }}" } }), []);
	assert.match(run({ uses, secrets: "inherit" }).join("\n"), /secrets: inherit/);
	assert.match(run({ uses: "o/r/.github/workflows/x.yml@v1", secrets: "inherit" }).join("\n"), /secrets: inherit/);
	assert.match(run({ uses, secrets: { MAC_CSC_KEY_PASSWORD: "${{ secrets.MAC_CSC_KEY_PASSWORD }}" } }).join("\n"), /doesn't declare/);
	assert.match(run({ uses: "o/r/.github/workflows/x.yml@v1", secrets: { MAC_CSC_LINK: "${{ secrets.MAC_CSC_LINK }}" } }).join("\n"), /not a workflow in this repository/);
	// Renamed, conditional or passed as an input: a read in a job without an environment.
	assert.match(run({ uses, secrets: { OTHER: "${{ secrets.MAC_CSC_LINK }}" } }).join("\n"), /reads MAC_CSC_LINK/);
	assert.match(run({ uses, secrets: { MAC_CSC_LINK: "${{ !inputs.dry_run && secrets.MAC_CSC_LINK || '' }}" } }).join("\n"), /reads MAC_CSC_LINK/);
	assert.match(run({ uses, with: { key: "${{ secrets.MAC_CSC_LINK }}" } }).join("\n"), /reads MAC_CSC_LINK/);
	// Every one of the six the callee declares must be passed on by name.
	assert.match(run({ uses }).join("\n"), /doesn't pass MAC_CSC_LINK/);
	assert.match(run({ uses, secrets: { OTHER: "x" } }).join("\n"), /doesn't pass MAC_CSC_LINK/);
	assert.match(run({ uses, secrets: { MAC_CSC_LINK: "${{ !inputs.dry_run && secrets.MAC_CSC_LINK || '' }}" } }).join("\n"), /doesn't pass MAC_CSC_LINK/);
	// The called job is held to the same rule.
	callee.jobs.sign.environment = "${{ inputs.sign && 'desktop-signing' || '' }}";
	assert.match(run({ uses, secrets: { MAC_CSC_LINK: "${{ secrets.MAC_CSC_LINK }}" } }).join("\n"), /callee.yml job sign: reads MAC_CSC_LINK/);
});

test("id-token permissions are caught", () => {
	assert.equal(idTokenProblems("w", { "id-token": "write" }).length, 1);
	assert.equal(idTokenProblems("w", "write-all").length, 1);
	assert.equal(idTokenProblems("w", { contents: "read", "id-token": "none" }).length, 0);
});

test("only the nightly's feed job takes the openrouter environment", () => {
	assert.deepEqual(openrouterProblems(workflows()), []);
	const doc = (environment) => ({ on: "push", jobs: { feed: job({ environment }) } });
	assert.deepEqual(openrouterProblems([{ name: "nightly.yml", doc: doc("openrouter") }]), []);
	assert.equal(openrouterProblems([{ name: "other.yml", doc: doc("OpenRouter") }]).length, 1);
	assert.equal(openrouterProblems([{ name: "other.yml", doc: doc("${{ cond && 'openrouter' || '' }}") }]).length, 1);
	assert.deepEqual(openrouterProblems([{ name: "other.yml", doc: doc("desktop-signing") }]), []);
});
