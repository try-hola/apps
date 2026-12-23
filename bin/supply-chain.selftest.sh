#!/usr/bin/env bash
# Self-test for the supply-chain pipeline (try-hola/hola spec 023). Hermetic:
# cosign, oras and trivy are stubbed; only `docker compose config` runs.
#
#   bash bin/supply-chain.selftest.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(dirname "$SCRIPT_DIR")"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

fail() {
  echo "FAIL: $1" >&2
  exit 1
}
images() { node "$SCRIPT_DIR/lib/bundle-images.mjs" "$@"; }

# --- every bundle: digest-pinned, and both parsers see the same images ------
images --check-all > "$WORK/out" 2>&1 || {
  cat "$WORK/out" >&2
  fail "a committed bundle has an unpinned or unreadable image"
}

mkdir -p "$WORK/anchored/src/demo/src"
digest="sha256:$(printf 'a%.0s' {1..64})"
cat > "$WORK/anchored/src/demo/src/compose.yaml" << YAML
x-image: &image ghcr.io/example/app:1@$digest
services:
  web:
    image: ghcr.io/example/app:1@$digest
  worker:
    image: *image
YAML
if images --check-all --root "$WORK/anchored" > "$WORK/out" 2>&1; then
  fail "an image set through an anchor passed the agreement check"
fi
grep -q 'demo: only the rendered compose has "worker ' "$WORK/out" || {
  cat "$WORK/out" >&2
  fail "expected the anchored service to be named"
}

printf 'services:\n  web:\n    image: redis:8\n' > "$WORK/anchored/src/demo/src/compose.yaml"
if images --check-all --root "$WORK/anchored" > "$WORK/out" 2>&1; then fail "an unpinned image passed"; fi
grep -q 'demo: service "web": image "redis:8" is not pinned' "$WORK/out" || fail "expected the unpinned image to be named"

printf 'services:\n  web:\n    build: .\n    image: redis:8@%s\n' "$digest" > "$WORK/anchored/src/demo/src/compose.yaml"
if images --check-all --root "$WORK/anchored" > "$WORK/out" 2>&1; then fail "a build: section passed"; fi
grep -q 'build: section' "$WORK/out" || fail "expected the build message"

# --- declarations (research R14) --------------------------------------------
node "$SCRIPT_DIR/supply-chain-scan.mjs" check-declarations > /dev/null || fail "a committed supply-chain.json is invalid"
declared() { # declared <json> — valid against the schema?
  echo "$1" > "$WORK/supply-chain.json"
  npx --yes ajv-cli validate -s "$REPO_ROOT/schemas/supply-chain.schema.json" -d "$WORK/supply-chain.json" \
    --spec=draft2020 --strict=false > /dev/null 2>&1
}
base='"repository": "ghcr.io/example/app", "issuer": "https://token.actions.githubusercontent.com"'
declared "{\"upstreamSignatures\": [{$base, \"identity\": \"https://example/x\"}]}" || fail "a valid declaration was rejected"
if declared "{\"upstreamSignatures\": [{$base}]}"; then fail "a declaration without an identity was accepted"; fi
if declared "{\"upstreamSignatures\": [{$base, \"identityRegexp\": \"https://example\"}]}"; then
  fail "an unanchored pattern was accepted"
fi

# --- the attest step ---------------------------------------------------------
# A cosign that records what it attests and returns it on verify-attestation.
cat > "$WORK/cosign" << 'STUB'
#!/usr/bin/env bash
set -euo pipefail
command="$1"
type= predicate= subject="${*: -1}"
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
  case "${args[$i]}" in
    --type) type="${args[$((i + 1))]}" ;;
    --predicate) predicate="${args[$((i + 1))]}" ;;
  esac
done
case "$type" in
  spdxjson) predicate_type=https://spdx.dev/Document ;;
  vuln) predicate_type=https://cosign.sigstore.dev/attestation/vuln/v1 ;;
esac
echo "$*" >> "$STUB_LOG"
if [ "$command" = attest ]; then
  [ "${STUB_DROP:-}" = "$type" ] && exit 0
  jq -c --arg t "$predicate_type" --arg hex "${subject##*@sha256:}" \
    '{payload: ({_type: "https://in-toto.io/Statement/v0.1", predicateType: $t, subject: [{digest: {sha256: $hex}}], predicate: .} | tojson | @base64)}' \
    "$predicate" >> "$STUB_DIR/$type.envelopes"
else
  cat "$STUB_DIR/$type.envelopes" 2> /dev/null || { echo "no matching attestations" >&2; exit 1; }
fi
STUB
chmod +x "$WORK/cosign"
scan="$WORK/scan"
mkdir -p "$scan/sbom" "$WORK/reg"
echo '{"name": "a", "documentNamespace": "ns-amd64"}' > "$scan/sbom/a.spdx.json"
echo '{"name": "a", "documentNamespace": "ns-arm64"}' > "$scan/sbom/b.spdx.json"
echo '[{"file": "sbom/a.spdx.json", "namespace": "ns-amd64"}, {"file": "sbom/b.spdx.json", "namespace": "ns-arm64"}]' > "$scan/sboms.json"
subject="ghcr.io/try-hola/demo@$digest"
jq -n --arg d "$digest" '{scanner: {result: {bundle: {digest: $d}, scannedAt: "2026-12-22T20:00:00Z"}}}' > "$scan/vuln.json"
identity=https://github.com/try-hola/apps/.github/workflows/build-and-publish.yml@refs/heads/main
attest() {
  STUB_DIR="$WORK/reg" STUB_LOG="$WORK/cosign.log" COSIGN_BIN="$WORK/cosign" \
    bash "$SCRIPT_DIR/attest-supply-chain.sh" "$subject" "$scan" --certificate-identity "$identity" > "$WORK/out" 2>&1
}
reset() { rm -rf "$WORK/reg" "$WORK/cosign.log" && mkdir -p "$WORK/reg"; }

attest || {
  cat "$WORK/out" >&2
  fail "a good attestation run failed"
}
[ "$(grep -c '^attest .*--type spdxjson' "$WORK/cosign.log")" = 2 ] || fail "expected one SBOM attestation per document"
[ "$(grep -c '^attest .*--type vuln' "$WORK/cosign.log")" = 1 ] || fail "expected one scan attestation"
[ "$(grep -c -- "^verify-attestation .*--certificate-identity $identity" "$WORK/cosign.log")" = 2 ] \
  || fail "both kinds must be verified with the pinned identity"
attest || fail "a re-run, with earlier attestations present, failed"

reset
if STUB_DROP=spdxjson attest; then fail "a missing SBOM attestation passed the self-check"; fi
reset
if STUB_DROP=vuln attest; then fail "a missing scan attestation passed the self-check"; fi
reset
echo '[{"file": "sbom/a.spdx.json", "namespace": "ns-amd64"}, {"file": "sbom/b.spdx.json", "namespace": "ns-other"}]' > "$scan/sboms.json"
if attest; then fail "an SBOM of this run that did not verify passed"; fi
grep -q '1 of 2 SBOM' "$WORK/out" || fail "expected the missing SBOM count"
if COSIGN_BIN="$WORK/cosign" bash "$SCRIPT_DIR/attest-supply-chain.sh" "ghcr.io/try-hola/demo:1.0.0" "$scan" \
  --certificate-identity "$identity" > "$WORK/out" 2>&1; then
  fail "a tag was accepted as the subject"
fi

# --- the rescan driver -------------------------------------------------------
# A reference that cannot be pulled is recorded, the rest are still tried, exit 1.
cat > "$WORK/oras" << 'STUB'
#!/usr/bin/env bash
[ "$1" = manifest ] && { echo "{\"digest\": \"sha256:$(printf 'b%.0s' {1..64})\"}"; exit 0; }
echo "$*" >> "$STUB_LOG"
exit 1
STUB
chmod +x "$WORK/oras"
echo '{"apps": [{"id": "demo", "versions": [{"version": "1.0.0", "refs": {"oci": "ghcr.io/try-hola/demo:1.0.0"}}],
  "gatedVersions": [{"version": "0.9.0", "refs": {"oci": "ghcr.io/try-hola/demo:0.9.0"}}]}]}' > "$WORK/catalog.json"
if STUB_LOG="$WORK/oras.log" ORAS_BIN="$WORK/oras" bash "$SCRIPT_DIR/rescan-catalog.sh" \
  "$WORK/catalog.json" "$WORK/rescan" "$WORK/cache" > "$WORK/out" 2>&1; then
  fail "an unpullable bundle did not fail the rescan"
fi
[ -f "$WORK/rescan/demo-1.0.0/error.json" ] && [ -f "$WORK/rescan/demo-0.9.0/error.json" ] \
  || fail "versions[] and gatedVersions[] must both be tried and recorded"
[ "$(grep -c "@sha256:" "$WORK/oras.log")" = 2 ] || fail "bundles must be pulled by digest"

# --- the rescan workflow can only report -------------------------------------
workflow="$REPO_ROOT/.github/workflows/supply-chain-rescan.yml"
grants="$(grep -E '^\s+[a-z-]+: write\b' "$workflow" | tr -d ' ' | sort -u)"
[ "$grants" = "issues:write" ] || fail "supply-chain-rescan.yml may only write issues, but grants: $grants"
grep -qE '^permissions: \{\}' "$workflow" || fail "supply-chain-rescan.yml needs permissions: {} at the top"
if grep -qE 'oras (push|cp|tag)|cosign (sign|attest)|git push|write-all' "$workflow" "$SCRIPT_DIR/rescan-catalog.sh"; then
  fail "the rescan must not publish, tag, sign, attest or push"
fi

echo "supply-chain selftest: OK"
