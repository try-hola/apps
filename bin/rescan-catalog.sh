#!/usr/bin/env bash
# Weekly rescan (try-hola/hola spec 023, research R12): pull every bundle the
# catalog lists, anonymously, and scan the images it pins. Read-only: nothing is
# published, tagged, attested or written to the repository.
#
#   bin/rescan-catalog.sh <catalog.json> <out-dir> <trivy-cache-dir>
#
# Writes <out-dir>/<app>-<version>/{bundle.json, scan-result.json | error.json}.
# A reference that cannot be pulled or scanned is recorded and the script exits 1
# after trying the rest. ORAS_BIN overrides oras (tests).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ORAS="${ORAS_BIN:-oras}"
[ $# -eq 3 ] || {
  echo "usage: rescan-catalog.sh <catalog.json> <out-dir> <trivy-cache-dir>" >&2
  exit 2
}
catalog="$1" out="$2" cache="$3"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$out"

# Every advertised reference, gated ones included. Names are checked before they
# are used in a path.
jq -r '.apps[] | .id as $id | ((.versions // []) + (.gatedVersions // []))[]
  | [$id, .version, .refs.oci] | @tsv' "$catalog" | sort -u > "$work/refs.tsv"
[ -s "$work/refs.tsv" ] || {
  echo "FAIL: $catalog lists no reference" >&2
  exit 2
}

failed=0
while IFS=$'\t' read -r app version ref; do
  if ! [[ "$app" =~ ^[a-z0-9][a-z0-9-]*$ && "$version" =~ ^[0-9A-Za-z.-]+$ && "$ref" =~ ^ghcr\.io/[a-z0-9._/-]+:[0-9A-Za-z._-]+$ ]]; then
    echo "FAIL: unexpected catalog entry '$app' '$version' '$ref'" >&2
    failed=1
    continue
  fi
  dir="$out/$app-$version"
  mkdir -p "$dir" "$work/$app-$version"
  digest=""
  reason=""
  if ! digest="$("$ORAS" manifest fetch --descriptor "$ref" < /dev/null | jq -r .digest)" \
    || ! [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]; then
    digest=""
    reason="the reference could not be resolved"
  elif ! "$ORAS" pull "${ref%:*}@$digest" -o "$work/$app-$version" < /dev/null > /dev/null; then
    reason="the bundle could not be pulled"
  elif ! node "$SCRIPT_DIR/supply-chain-scan.mjs" --app "$app" --compose "$work/$app-$version/compose.yaml" \
    --report-only --out "$dir" --cache-dir "$cache" < /dev/null; then
    reason="the images could not be scanned"
  fi
  jq -n --arg app "$app" --arg ref "$ref" --arg version "$version" --arg digest "$digest" \
    '{app: $app, ref: $ref, version: $version, digest: (if $digest == "" then null else $digest end)}' > "$dir/bundle.json"
  if [ -n "$reason" ]; then
    echo "FAIL: $ref: $reason" >&2
    jq -n --arg reason "$reason" '{reason: $reason}' > "$dir/error.json"
    rm -f "$dir/scan-result.json"
    failed=1
  else
    # The reports and SBOMs are large and not needed to plan the issues.
    rm -rf "$dir/sbom" "$dir/reports"
  fi
done < "$work/refs.tsv"
exit "$failed"
