#!/bin/sh
# LearnHarness nightly installer (self-hosted server: Linux x64/arm64, macOS on Apple silicon).
#
#   curl -fsSL https://github.com/max-miller1204/learnharness-nightly/releases/download/nightly/install.sh | sh
#
# Reads the newest nightly's latest.json and latest.json.sig, checks the
# feed's Ed25519 signature against the trusted keys below and the archive's
# SHA-256 against the signed feed, unpacks it into
# ~/.learnharness/runtime/versions/<version>/, registers it and runs `lh up`
# (docs/decisions/0001-signed-self-host-updates.md). Running it again
# installs the newest version and never touches your data.
#
# The signature check needs OpenSSL 3 (on macOS: `brew install openssl@3`,
# found under HOMEBREW_PREFIX, or /opt/homebrew and /usr/local when it is
# unset) or Node.js on PATH. Environment: LH_HOME (default ~/.learnharness),
# LH_FEED_URL (default: this fork's latest.json; its signature is read from
# <LH_FEED_URL>.sig), LH_YES=1 (no questions), LH_UP_ARGS (extra flags for
# `lh up`, e.g. "--no-tailscale --no-linger").
set -eu

FEED_URL="${LH_FEED_URL:-https://github.com/max-miller1204/learnharness-nightly/releases/download/nightly/latest.json}"
LH_HOME="${LH_HOME:-$HOME/.learnharness}"

# The keys a feed signature may come from, one per line: key id, name, and the
# base64 SubjectPublicKeyInfo. The release stamps them in from
# selfhost/src/trusted-keys.ts (selfhost/scripts/stamp-install.ts).
# >>> trusted keys
TRUSTED_KEYS=""
# <<< trusted keys

say() { printf '%s\n' "$*"; }
die() { printf 'install.sh: %s\n' "$*" >&2; exit 1; }
refuse() { die "Update refused ($1): $2 Not installing."; }
need() { command -v "$1" >/dev/null 2>&1 || die "$1 is required"; }

[ -n "$TRUSTED_KEYS" ] || die "this copy of install.sh carries no trusted keys. Use the one from the nightly release: curl -fsSL https://github.com/max-miller1204/learnharness-nightly/releases/download/nightly/install.sh | sh"

case "$(uname -s)" in
	Linux)
		case "$(uname -m)" in
			x86_64|amd64) ARCH=linux-x64 ;;
			aarch64|arm64) ARCH=linux-arm64 ;;
			*) die "unsupported CPU $(uname -m); x86_64 and aarch64 are supported." ;;
		esac
		command -v systemctl >/dev/null 2>&1 || die "systemd is required (systemctl not found)."
		INSTALL_HINT="install OpenSSL 3 (the openssl package) or Node.js"
		;;
	Darwin)
		# Ask the hardware: a terminal running under Rosetta reports x86_64.
		[ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = "1" ] || die "LearnHarness self-hosting on macOS needs Apple silicon; Intel Macs aren't supported."
		ARCH=darwin-arm64
		command -v launchctl >/dev/null 2>&1 || die "launchctl not found."
		INSTALL_HINT="run \`brew install openssl@3\` (macOS's own openssl can't check Ed25519 signatures), or install Node.js"
		;;
	*) die "LearnHarness self-hosting supports Linux (x86_64, aarch64) and macOS (Apple silicon)." ;;
esac
need curl; need tar; need awk; need grep
if command -v sha256sum >/dev/null 2>&1; then
	sha256check() { sha256sum -c - >/dev/null; }
elif command -v shasum >/dev/null 2>&1; then
	sha256check() { shasum -a 256 -c - >/dev/null; }
else
	die "sha256sum or shasum is required"
fi

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT INT TERM

fetch() {
	case "$1" in
		file://*) cp "${1#file://}" "$2" 2>/dev/null ;;
		*) curl -fsSL --retry 3 -o "$2" "$1" ;;
	esac
}

# --- Ed25519 verification ---------------------------------------------------
# verify_<tool> <tool path> <base64 SPKI key> <base64 signature> <file>
verify_openssl() {
	printf '%s\n' '-----BEGIN PUBLIC KEY-----' "$2" '-----END PUBLIC KEY-----' > "$TMP/key.pem"
	printf '%s' "$3" | "$1" base64 -d -A > "$TMP/sig.bin" 2>/dev/null || return 1
	"$1" pkeyutl -verify -pubin -inkey "$TMP/key.pem" -rawin -in "$4" -sigfile "$TMP/sig.bin" >/dev/null 2>&1
}
verify_node() {
	"$1" -e 'const c = require("node:crypto"), fs = require("node:fs"); const [k, s, f] = process.argv.slice(1);
process.exit(c.verify(null, fs.readFileSync(f), c.createPublicKey({ key: Buffer.from(k, "base64"), format: "der", type: "spki" }), Buffer.from(s, "base64")) ? 0 : 1);' "$2" "$3" "$4" >/dev/null 2>&1
}
# A throwaway key's signature of a fixed message: a tool is used only if it
# accepts this signature and rejects it over a changed message.
PROBE_KEY="MCowBQYDK2VwAyEAwX2i+Z7BfJq6t9U0XyfbGAKBw35U929HhQ17I2bamgg="
PROBE_SIG="Bee8OV4XuuOiR0A1Jb4OpgFQEiNY5XtfxMCCnYRJCwInd41ipicsJo+QQa3lMiM9dHXp1uKvCf/BYI40aTo4DA=="
printf 'learnharness install.sh signature probe\n' > "$TMP/probe"
printf 'learnharness install.sh signature probe!\n' > "$TMP/probe-changed"
works() { # <kind> <tool path>
	"verify_$1" "$2" "$PROBE_KEY" "$PROBE_SIG" "$TMP/probe" && ! "verify_$1" "$2" "$PROBE_KEY" "$PROBE_SIG" "$TMP/probe-changed"
}
VERIFY_KIND=""
VERIFY_TOOL=""
# The openssl on PATH, then Homebrew's openssl@3, which is keg-only (not on
# PATH): under HOMEBREW_PREFIX (what `brew shellenv` sets), or under both
# default prefixes when it is unset.
openssl_candidates() {
	command -v openssl 2>/dev/null || true
	if [ -n "${HOMEBREW_PREFIX:-}" ]; then
		printf '%s\n' "$HOMEBREW_PREFIX/opt/openssl@3/bin/openssl"
	else
		printf '%s\n' /opt/homebrew/opt/openssl@3/bin/openssl /usr/local/opt/openssl@3/bin/openssl
	fi
}
while IFS= read -r tool; do
	if [ -n "$tool" ] && [ -x "$tool" ] && works openssl "$tool"; then VERIFY_KIND=openssl; VERIFY_TOOL=$tool; break; fi
done <<CANDIDATES
$(openssl_candidates)
CANDIDATES
if [ -z "$VERIFY_KIND" ]; then
	tool=$(command -v node 2>/dev/null || true)
	if [ -n "$tool" ] && works node "$tool"; then VERIFY_KIND=node; VERIFY_TOOL=$tool; fi
fi
[ -n "$VERIFY_KIND" ] || die "checking the update signature needs OpenSSL 3 or Node.js, and neither works here: $INSTALL_HINT, then run install.sh again."

# --- The signed feed --------------------------------------------------------
size() { wc -c < "$1" | tr -d ' '; }

# Fetches and checks latest.json and its signature. On failure, sets
# REFUSAL (the reason label) and DETAIL, and returns 1.
read_feed() {
	rm -f "$TMP/latest.json" "$TMP/latest.json.sig"
	fetch "$FEED_URL" "$TMP/latest.json" || die "could not download $FEED_URL"
	[ "$(size "$TMP/latest.json")" -le 1048576 ] || { REFUSAL="malformed"; DETAIL="latest.json is larger than 1 MiB."; return 1; }
	if ! fetch "$FEED_URL.sig" "$TMP/latest.json.sig"; then
		REFUSAL="no signature"; DETAIL="the update feed has no latest.json.sig."; return 1
	fi
	[ "$(size "$TMP/latest.json.sig")" -le 1024 ] || { REFUSAL="malformed"; DETAIL="latest.json.sig is too large."; return 1; }
	line=$(cat "$TMP/latest.json.sig")
	if [ "$(printf '%s\n' "$line" | wc -l | tr -d ' ')" != 1 ] || ! printf '%s\n' "$line" | grep -Eqx 'ed25519 [0-9a-f]{16} [A-Za-z0-9+/]{86}=='; then
		REFUSAL="malformed"; DETAIL="latest.json.sig is not an Ed25519 feed signature."; return 1
	fi
	key_id=$(printf '%s' "$line" | cut -d' ' -f2)
	signature=$(printf '%s' "$line" | cut -d' ' -f3)
	key=$(printf '%s\n' "$TRUSTED_KEYS" | awk -v id="$key_id" '$1 == id { print $2 " " $3; exit }')
	[ -n "$key" ] || { REFUSAL="unknown key"; DETAIL="the update feed is signed by key $key_id, which this installer doesn't trust."; return 1; }
	KEY_NAME=${key%% *}
	if ! "verify_$VERIFY_KIND" "$VERIFY_TOOL" "${key#* }" "$signature" "$TMP/latest.json"; then
		REFUSAL="bad signature"; DETAIL="the update feed's signature doesn't match its contents (key $KEY_NAME $key_id)."; return 1
	fi
	KEY_ID=$key_id
}

say "Reading $FEED_URL"
if ! read_feed; then
	case "$REFUSAL" in
		# The feed and its signature are replaced one after the other: read the pair once more.
		"no signature"|"bad signature") sleep 2; read_feed || refuse "$REFUSAL" "$DETAIL" ;;
		*) refuse "$REFUSAL" "$DETAIL" ;;
	esac
fi
say "The feed's signature verifies (key $KEY_NAME $KEY_ID, checked with $VERIFY_KIND)."

# latest.json is machine-written; pick fields without needing jq. Top-level
# fields come before "assets", and the release notes after it repeat
# "version", so only the part before "assets" is searched.
field() { tr -d '\n' < "$TMP/latest.json" | sed 's/"assets".*//' | sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"\\([^\"]*\\)\".*/\\1/p"; }
VERSION=$(field version)
TRACK=$(field track)
printf '%s\n' "$VERSION" | grep -Eqx '[0-9]+\.[0-9]+\.[0-9]+-[a-z]+\.[0-9]{8}\.[0-9]+' || refuse "malformed" "latest.json names no version."
if [ "$TRACK" != nightly ] || ! printf '%s\n' "$VERSION" | grep -q -- '-nightly\.'; then
	refuse "preview version" "$VERSION (track \"$TRACK\") is not a nightly; only \`lh preview\` runs previews."
fi
# The assets object: after the first "assets", before "notes".
ASSETS=$(tr -d '\n' < "$TMP/latest.json" | awk '{ i = index($0, "\"assets\""); if (!i) exit; s = substr($0, i + 8); j = index(s, "\"notes\""); if (j) s = substr(s, 1, j - 1); print s }')
ASSET=$(printf '%s' "$ASSETS" | sed -n "s/.*\"$ARCH\"[[:space:]]*:[[:space:]]*{\\([^}]*\\)}.*/\\1/p")
URL=$(printf '%s' "$ASSET" | sed -n 's/.*"url"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
SHA=$(printf '%s' "$ASSET" | sed -n 's/.*"sha256"[[:space:]]*:[[:space:]]*"\([0-9a-f]\{64\}\)".*/\1/p')
[ -n "$URL" ] && [ -n "$SHA" ] || die "the newest nightly ($VERSION) has no $ARCH build"
case "$URL" in
	https://*|file://*) ;;
	*) refuse "malformed" "the $ARCH archive's URL is not https." ;;
esac

# --- The archive ------------------------------------------------------------
DEST="$LH_HOME/runtime/versions/$VERSION"
ACTIVE=""
STATE="$LH_HOME/runtime/service-state.json"
[ -f "$STATE" ] && ACTIVE=$(tr -d '\n' < "$STATE" | sed -n 's/.*"activeVersion"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
export LH_HOME
if [ -f "$DEST/.install-complete" ] && [ "$VERSION" = "$ACTIVE" ]; then
	# The running version: its folder is left as it is.
	say "LearnHarness $VERSION is already installed."
	"$DEST/lh" __install
else
	say "Downloading LearnHarness $VERSION ($ARCH)"
	fetch "$URL" "$TMP/lh.tar.gz" || die "could not download $URL"
	printf '%s  %s\n' "$SHA" "$TMP/lh.tar.gz" | sha256check || refuse "hash mismatch" "the $ARCH archive for $VERSION doesn't match the signed SHA-256."
	# Unpacked beside versions/<v>, which stays as it is until the unpacked launcher has
	# checked the feed and archive itself. It then swaps the copy in and writes the
	# version's receipt, unless that version is running or part of a switch under way.
	STAGE="$DEST.install-$$"
	trap 'rm -rf "$TMP" "$STAGE"' EXIT INT TERM
	rm -rf "$STAGE"
	mkdir -p "$STAGE"
	tar -xzf "$TMP/lh.tar.gz" -C "$STAGE" --no-same-owner
	[ "$(cat "$STAGE/VERSION")" = "$VERSION" ] || die "archive version does not match $VERSION"
	"$STAGE/lh" __install --feed="$TMP/latest.json" --signature="$TMP/latest.json.sig" --archive="$TMP/lh.tar.gz" --staged="$STAGE" || die "LearnHarness $VERSION was not installed; nothing changed."
fi
rm -rf "$TMP"
trap - EXIT INT TERM
# A custom feed (testing, mirrors) is remembered so in-app updates use it too.
FEED_FLAG=""
[ -n "${LH_FEED_URL:-}" ] && FEED_FLAG="--feed-url=$LH_FEED_URL"
# shellcheck disable=SC2086 # LH_UP_ARGS is a flag list on purpose
if [ "${LH_YES:-}" = "1" ]; then
	exec "$DEST/lh" up --yes $FEED_FLAG ${LH_UP_ARGS:-}
fi
# Reattach the terminal so `lh up` can ask its questions when piped from curl.
if [ -r /dev/tty ] && (exec < /dev/tty) 2>/dev/null; then
	exec "$DEST/lh" up $FEED_FLAG ${LH_UP_ARGS:-} < /dev/tty
fi
exec "$DEST/lh" up --yes $FEED_FLAG ${LH_UP_ARGS:-}
