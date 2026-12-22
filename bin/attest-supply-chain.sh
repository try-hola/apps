#!/usr/bin/env bash
# Attest one published bundle digest with its SBOMs and scan summary, then verify
# what was attested with the identity Hola pins (try-hola/hola spec 023,
# docs/publishing-trust.md). Fails unless every SBOM of THIS run and this run's
# scan summary come back verified.
#
#   bin/attest-supply-chain.sh <repo@sha256:…> <scan-dir> \
#     --certificate-identity <id> | --certificate-identity-regexp <pattern>
#
# <scan-dir> is supply-chain-scan.mjs's output after `finalize` (sboms.json,
# vuln.json). COSIGN_BIN overrides cosign (tests).
set -euo pipefail

ISSUER=https://token.actions.githubusercontent.com
COSIGN="${COSIGN_BIN:-cosign}"

die() {
  echo "::error::$1" >&2
  exit 1
}

[ $# -eq 4 ] || die "usage: attest-supply-chain.sh <repo@digest> <scan-dir> <identity flag> <identity>"
subject="$1" dir="$2" identity_flag="$3" identity="$4"
[[ "$subject" =~ ^[^@[:space:]]+@sha256:[0-9a-f]{64}$ ]] || die "the subject must be a digest reference, not '$subject'"
case "$identity_flag" in
  --certificate-identity | --certificate-identity-regexp) ;;
  *) die "unknown identity flag $identity_flag" ;;
esac
hex="${subject##*@sha256:}"
[ -s "$dir/vuln.json" ] || die "$dir/vuln.json is missing"
count="$(jq 'length' "$dir/sboms.json")"
[ "$count" -gt 0 ] || die "no SBOM to attest"

jq -r '.[].file' "$dir/sboms.json" | while IFS= read -r file; do
  "$COSIGN" attest --yes --type spdxjson --predicate "$dir/$file" "$subject" < /dev/null
done
"$COSIGN" attest --yes --type vuln --predicate "$dir/vuln.json" "$subject"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
verify() { # verify <cosign type> <predicate type> <out file of statements>
  "$COSIGN" verify-attestation --type "$1" --certificate-oidc-issuer "$ISSUER" "$identity_flag" "$identity" \
    "$subject" > "$work/$1.envelopes" || die "no $1 attestation verifies for $subject with $identity"
  # Only statements about this digest, of this predicate type.
  jq -c --arg hex "$hex" --arg type "$2" '.payload | @base64d | fromjson
    | select(.predicateType == $type and any(.subject[]; .digest.sha256 == $hex))' \
    "$work/$1.envelopes" > "$3"
}
verify spdxjson https://spdx.dev/Document "$work/sbom.jsonl"
verify vuln https://cosign.sigstore.dev/attestation/vuln/v1 "$work/vuln.jsonl"

# Re-runs accumulate attestations, so look for THIS run's documents rather than count.
missing="$(jq -n --slurpfile want "$dir/sboms.json" --slurpfile got "$work/sbom.jsonl" \
  '($want[0] | map(.namespace)) - ($got | map(.predicate.documentNamespace)) | length')"
[ "$missing" = 0 ] || die "$missing of $count SBOM attestation(s) did not verify"
scanned_at="$(jq -r '.scanner.result.scannedAt' "$dir/vuln.json")"
jq -s -e --arg d "sha256:$hex" --arg at "$scanned_at" \
  'any(.[]; .predicate.scanner.result | .bundle.digest == $d and .scannedAt == $at)' "$work/vuln.jsonl" > /dev/null \
  || die "the scan summary for $subject did not verify"

echo "::notice title=Attested::$subject: $count SBOM(s) and the scan summary, verified"
