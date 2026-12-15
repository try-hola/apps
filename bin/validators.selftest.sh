#!/usr/bin/env bash
# Self-test for the platform-floor rules in bin/validate-manifest.mjs and
# bin/validate-catalog.mjs (try-hola/hola spec 015). Uses the same ajv-cli the
# validators use (fetched by npx on first run).
#
#   bash bin/validators.selftest.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(dirname "$SCRIPT_DIR")"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

fail() { echo "FAIL: $1" >&2; exit 1; }

# A real, valid manifest to perturb: uptime-kuma (with its compose.yaml).
mkdir -p "$WORK/app"
cp "$REPO_ROOT/src/uptime-kuma/src/compose.yaml" "$WORK/app/compose.yaml"
base="$REPO_ROOT/src/uptime-kuma/src/manifest.json"

manifest_ok() { # manifest_ok <jq filter>
  jq "$1" "$base" > "$WORK/app/manifest.json"
  node "$SCRIPT_DIR/validate-manifest.mjs" "$WORK/app/manifest.json" >/dev/null 2>&1
}

manifest_ok '.' || fail "unmodified manifest rejected"
manifest_ok '. + {minHolaVersion: "0.12.0"}' || fail "valid floor rejected"
manifest_ok '. + {minHolaVersion: "0.12.0-rc.1"}' || fail "prerelease floor rejected"
manifest_ok '.ingress += {largeUploads: true}' || fail "ingress.largeUploads rejected"
if manifest_ok '. + {minHolaVersion: "next"}'; then fail "malformed floor accepted"; fi
if manifest_ok '. + {minHolaVersion: "0.12"}'; then fail "two-part floor accepted"; fi
if manifest_ok '.ingress += {largeUploads: "yes"}'; then fail "non-boolean largeUploads accepted"; fi

catalog_ok() { # catalog_ok <json>
  printf '%s\n' "$1" > "$WORK/catalog.json"
  node "$SCRIPT_DIR/validate-catalog.mjs" "$WORK/catalog.json" >/dev/null 2>&1
}

v() { printf '{"version":"%s","channel":"stable","refs":{"oci":"ghcr.io/try-hola/demo:%s"}%s}' "$1" "$1" "${2:+,\"minHolaVersion\":\"$2\"}"; }

catalog_ok "{\"apps\":[{\"id\":\"demo\",\"name\":\"Demo\",\"versions\":[$(v 1.0.0)],\"gatedVersions\":[$(v 1.1.0 0.12.0)]}]}" \
  || fail "valid gated catalog rejected"
if catalog_ok "{\"apps\":[{\"id\":\"demo\",\"name\":\"Demo\",\"versions\":[$(v 1.1.0 0.12.0)]}]}"; then
  fail "a floor in versions[] was accepted"
fi
if catalog_ok "{\"apps\":[{\"id\":\"demo\",\"name\":\"Demo\",\"versions\":[$(v 1.0.0)],\"gatedVersions\":[$(v 1.1.0)]}]}"; then
  fail "a gated entry without a floor was accepted"
fi
if catalog_ok "{\"apps\":[{\"id\":\"demo\",\"name\":\"Demo\",\"versions\":[$(v 1.1.0)],\"gatedVersions\":[$(v 1.1.0 0.12.0)]}]}"; then
  fail "a version listed in both arrays was accepted"
fi

echo "validators selftest: OK"
