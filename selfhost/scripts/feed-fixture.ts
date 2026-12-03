/**
 * Update feeds to prove signed self-host updates against
 * (docs/decisions/0001-signed-self-host-updates.md), laid out like GitHub
 * releases and served over local HTTPS. Everything is signed with throwaway
 * test keys, so only a test-key build (test-build.ts) or an install.sh
 * stamped here trusts it.
 *
 *   node selfhost/scripts/feed-fixture.ts keys    [--dir D]
 *   node selfhost/scripts/feed-fixture.ts publish [--dir D] --version V [--case C] [--archives A] [--pointer] [--base-url U] [--days-old N]
 *   node selfhost/scripts/feed-fixture.ts serve   [--dir D] [--port 8443]
 *
 * D defaults to data/jobs/feed-fixture. `keys` writes D/test-keys.json (the
 * current and spare keys a test build trusts, and an unknown one). `publish`
 * writes the release D/releases/download/v<V>/ with this platform's archive
 * (from A, a folder of test-build archives, or else a launcher-only archive
 * that can stage and verify but has no server), latest.json and, for the
 * signed cases, latest.json.sig. --pointer also copies them to the `nightly`
 * release with an install.sh stamped with the test keys. Cases:
 *
 *   signed          signed with the current key
 *   spare           signed with the spare key
 *   unsigned        no latest.json.sig
 *   unknown-key     signed with a key the build doesn't trust
 *   hash-rewritten  the archive's SHA-256 in latest.json changed after signing (bad signature)
 *   archive-swapped signed, but the archive served is not the one it names (hash mismatch)
 *   preview         a signed preview (V must be a -preview. version)
 *   stale           signed N days ago (--days-old, default 8): offered, with a warning
 *
 * `serve` answers https://localhost:<port>/<owner>/<repo>/releases/download/<tag>/<file>
 * from D/releases/download/<tag>/<file>, with a self-signed certificate
 * it makes in D/tls/ (trust it with CURL_CA_BUNDLE for curl and install.sh,
 * NODE_EXTRA_CA_CERTS for Node). --base-url (default
 * https://localhost:8443/fixture/learnharness) is what the archive URLs in
 * latest.json start with; file://<D> works without a server.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as https from "node:https";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { signFeedBytes } from "../src/feed-signature.ts";
import { FEED_SIGNATURES, LAUNCHER_PROTOCOL, MIN_LAUNCHER_PROTOCOL } from "../src/protocol.ts";
import { currentArch, type Arch } from "../src/release.ts";
import { isExactVersion, releaseTrack } from "../src/version-order.ts";
import { INSTALL_SCRIPT, stampInstallScript } from "./stamp-install.ts";
import { generateTestKeys, readTestKeys, trustedTestKeys, writeTestLauncher, type TestKeys } from "./test-keys.ts";

const REPO = path.resolve(import.meta.dirname, "..", "..");
export const DEFAULT_DIR = path.join(REPO, "data", "jobs", "feed-fixture");
export const DEFAULT_BASE_URL = "https://localhost:8443/fixture/learnharness";
export const CASES = ["signed", "spare", "unsigned", "unknown-key", "hash-rewritten", "archive-swapped", "preview", "stale"] as const;
export type FixtureCase = (typeof CASES)[number];

const keysFile = (dir: string) => path.join(dir, "test-keys.json");
const releaseDir = (dir: string, tag: string) => path.join(dir, "releases", "download", tag);
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export function writeKeys(dir: string): TestKeys {
	fs.mkdirSync(dir, { recursive: true });
	const keys = generateTestKeys();
	fs.writeFileSync(keysFile(dir), `${JSON.stringify(keys, null, 2)}\n`, { mode: 0o600 });
	return keys;
}

/** A version archive with a test-key launcher and no server: enough for install.sh, staging and `lh update`. */
export function launcherArchive(out: string, version: string, arch: Arch, keys: TestKeys): string {
	const stage = fs.mkdtempSync(path.join(os.tmpdir(), "lh-fixture-"));
	try {
		writeTestLauncher(path.join(stage, "selfhost"), trustedTestKeys(keys));
		fs.mkdirSync(path.join(stage, "node", "bin"), { recursive: true });
		fs.symlinkSync(process.execPath, path.join(stage, "node", "bin", "node"));
		fs.copyFileSync(path.join(REPO, "selfhost", "lh.sh"), path.join(stage, "lh"));
		fs.chmodSync(path.join(stage, "lh"), 0o755);
		fs.writeFileSync(path.join(stage, "VERSION"), `${version}\n`);
		fs.writeFileSync(path.join(stage, "PROTOCOL.json"), `${JSON.stringify({ launcherProtocol: LAUNCHER_PROTOCOL, minLauncherProtocol: MIN_LAUNCHER_PROTOCOL, feedSignatures: FEED_SIGNATURES })}\n`);
		fs.mkdirSync(out, { recursive: true });
		const archive = path.join(out, `learnharness-${version}-${arch}.tar.gz`);
		execFileSync("tar", ["-czf", archive, "-C", stage, "."]);
		return archive;
	} finally {
		fs.rmSync(stage, { recursive: true, force: true });
	}
}

export interface PublishOptions {
	dir: string;
	version: string;
	case: FixtureCase;
	archives?: string;
	pointer?: boolean;
	baseUrl?: string;
	daysOld?: number;
	now?: number;
}

/** Write one release (and, with `pointer`, the `nightly` pointer). Returns the release folder. */
export function publish(options: PublishOptions): string {
	const { dir, version } = options;
	const kind = options.case;
	const keys = readTestKeys(keysFile(dir));
	const arch = currentArch();
	if (!arch) throw new Error(`${process.platform}-${process.arch} has no self-hosted builds`);
	if (!isExactVersion(version)) throw new Error(`--version must be an exact version, got "${version}"`);
	const track = releaseTrack(version);
	if ((kind === "preview") !== (track === "preview")) throw new Error(kind === "preview" ? `the preview case wants a -preview. version, not ${version}` : `${version} is a preview; use --case preview`);
	if (track !== "nightly" && track !== "preview") throw new Error(`${version} is neither a nightly nor a preview`);
	const tag = `v${version}`;
	const out = releaseDir(dir, tag);
	fs.rmSync(out, { recursive: true, force: true });
	fs.mkdirSync(out, { recursive: true });
	const name = `learnharness-${version}-${arch}.tar.gz`;
	const built = options.archives ? path.join(options.archives, name) : undefined;
	if (built && !fs.existsSync(built)) throw new Error(`${built} does not exist; build it with test-build.ts`);
	const archive = path.join(out, name);
	if (built) fs.copyFileSync(built, archive);
	else launcherArchive(out, version, arch, keys);
	const archiveSha = sha256(fs.readFileSync(archive));
	fs.writeFileSync(`${archive}.sha256`, `${archiveSha}  ${name}\n`);

	const now = options.now ?? Date.now();
	const signedAt = new Date(kind === "stale" ? now - (options.daysOld ?? 8) * 24 * 60 * 60 * 1000 : now).toISOString();
	const base = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, "");
	const feed = {
		version, tag, sha: "0".repeat(40), publishedAt: signedAt, signedAt, track,
		launcherProtocol: LAUNCHER_PROTOCOL, minLauncherProtocol: MIN_LAUNCHER_PROTOCOL,
		assets: { [arch]: { url: `${base}/releases/download/${tag}/${name}`, sha256: archiveSha } },
		notes: [{ version, publishedAt: signedAt, items: [`**Fixture.** The ${kind} feed for ${version}.`] }],
	};
	let bytes = Buffer.from(`${JSON.stringify(feed, null, 2)}\n`);
	const signer = kind === "spare" ? keys.spare : kind === "unknown-key" ? keys.unknown : keys.current;
	const signature = kind === "unsigned" ? undefined : signFeedBytes(bytes, signer.privateKeyPem);
	if (kind === "hash-rewritten") bytes = Buffer.from(bytes.toString().replace(archiveSha, sha256(Buffer.from("another archive"))));
	if (kind === "archive-swapped") fs.appendFileSync(archive, "swapped");
	fs.writeFileSync(path.join(out, "latest.json"), bytes);
	if (signature) fs.writeFileSync(path.join(out, "latest.json.sig"), signature);

	if (options.pointer) {
		const pointer = releaseDir(dir, "nightly");
		fs.mkdirSync(pointer, { recursive: true });
		fs.copyFileSync(path.join(out, "latest.json"), path.join(pointer, "latest.json"));
		fs.rmSync(path.join(pointer, "latest.json.sig"), { force: true });
		if (signature) fs.copyFileSync(path.join(out, "latest.json.sig"), path.join(pointer, "latest.json.sig"));
		fs.writeFileSync(path.join(pointer, "install.sh"), stampInstallScript(fs.readFileSync(INSTALL_SCRIPT, "utf8"), trustedTestKeys(keys)), { mode: 0o755 });
	}
	return out;
}

/** The file a release-download path names, or undefined for anything else. */
export function resolveDownload(dir: string, urlPath: string): string | undefined {
	const match = /^\/[^/]+\/[^/]+\/releases\/download\/([^/]+)\/([^/]+)$/.exec(decodeURIComponent(urlPath.split("?")[0] ?? ""));
	if (!match) return undefined;
	const [, tag, file] = match as unknown as [string, string, string];
	if ([tag, file].some((part) => part === "." || part === ".." || part.includes("\\"))) return undefined;
	const target = path.join(releaseDir(dir, tag), file);
	return fs.existsSync(target) && fs.statSync(target).isFile() ? target : undefined;
}

function certificate(dir: string): { cert: string; key: string; certFile: string } {
	const tls = path.join(dir, "tls");
	const certFile = path.join(tls, "cert.pem");
	const keyFile = path.join(tls, "key.pem");
	if (!fs.existsSync(certFile) || !fs.existsSync(keyFile)) {
		fs.mkdirSync(tls, { recursive: true });
		execFileSync("openssl", [
			"req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "30",
			"-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1", "-addext", "basicConstraints=critical,CA:TRUE",
			"-keyout", keyFile, "-out", certFile,
		], { stdio: "ignore" });
		fs.chmodSync(keyFile, 0o600);
	}
	return { cert: fs.readFileSync(certFile, "utf8"), key: fs.readFileSync(keyFile, "utf8"), certFile };
}

export function serve(dir: string, port: number, log: (line: string) => void = (line) => process.stdout.write(line)): https.Server {
	const { cert, key, certFile } = certificate(dir);
	const server = https.createServer({ cert, key }, (request, response) => {
		const file = request.method === "GET" || request.method === "HEAD" ? resolveDownload(dir, request.url ?? "") : undefined;
		log(`${request.method} ${request.url} ${file ? 200 : 404}\n`);
		if (!file) { response.writeHead(404).end("Not Found"); return; }
		response.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": fs.statSync(file).size });
		if (request.method === "HEAD") { response.end(); return; }
		fs.createReadStream(file).pipe(response);
	});
	server.listen(port, "127.0.0.1", () => {
		port = (server.address() as AddressInfo).port;
		const feed = `https://localhost:${port}/fixture/learnharness/releases/download/nightly/latest.json`;
		log([
			`Serving ${path.join(dir, "releases", "download")} on https://localhost:${port}/<owner>/<repo>/releases/download/<tag>/<file>`,
			`  feed:     ${feed}`,
			`  CA:       ${certFile}`,
			`  install:  curl --cacert ${certFile} -fsSL ${feed.replace(/latest\.json$/, "install.sh")} | CURL_CA_BUNDLE=${certFile} LH_FEED_URL=${feed} sh`,
			`  Node:     NODE_EXTRA_CA_CERTS=${certFile} (for the server, put it in ~/.learnharness/service.env)`,
			"",
		].join("\n"));
	});
	return server;
}

if (import.meta.main) {
	const [command, ...rest] = process.argv.slice(2);
	const { values } = parseArgs({
		args: rest,
		options: {
			dir: { type: "string" }, version: { type: "string" }, case: { type: "string" }, archives: { type: "string" },
			pointer: { type: "boolean" }, "base-url": { type: "string" }, "days-old": { type: "string" }, port: { type: "string" },
		},
	});
	const dir = path.resolve(values.dir ?? DEFAULT_DIR);
	if (command === "keys") {
		writeKeys(dir);
		process.stdout.write(`Wrote ${keysFile(dir)}. Build with: node selfhost/scripts/test-build.ts --keys ${keysFile(dir)} --version <V> --out ${path.join(dir, "builds")}\n`);
	} else if (command === "publish") {
		const kind = (values.case ?? "signed") as FixtureCase;
		if (!CASES.includes(kind)) throw new Error(`--case must be one of ${CASES.join(", ")}`);
		const out = publish({
			dir, version: values.version ?? "", case: kind, pointer: values.pointer === true,
			...(values.archives ? { archives: path.resolve(values.archives) } : {}),
			...(values["base-url"] ? { baseUrl: values["base-url"] } : {}),
			...(values["days-old"] ? { daysOld: Number(values["days-old"]) } : {}),
		});
		process.stdout.write(`Published the ${kind} release ${out}${values.pointer ? ", and pointed nightly at it" : ""}.\n`);
	} else if (command === "serve") {
		serve(dir, Number(values.port ?? "8443"));
	} else {
		process.stderr.write("usage: feed-fixture.ts keys|publish|serve [options] (see the comment at the top of selfhost/scripts/feed-fixture.ts)\n");
		process.exit(1);
	}
}
