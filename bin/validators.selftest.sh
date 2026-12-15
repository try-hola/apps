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

# Compose profiles (try-hola/hola#162): the manifest's `profiles` and the
# services' `profiles:` in compose.yaml must agree. A minimal two-service app.
mkdir -p "$WORK/prof"
pbase="$WORK/prof-base.json"
jq '. + {ingress: {service: "web", port: 8080}, profiles: [{key: "extra", label: "Extra", description: "An optional sidecar."}]}' "$base" > "$pbase"
write_compose() { # write_compose <web body lines> [sidecar body lines]
  {
    printf 'services:\n  web:\n    image: example/web:1.0.0\n%s\n' "$1"
    printf '  sidecar:\n    image: example/sidecar:1.0.0\n%s\n' "${2:-    profiles: [\"extra\"]}"
  } > "$WORK/prof/compose.yaml"
}
profile_ok() { # profile_ok <jq filter>
  jq "$1" "$pbase" > "$WORK/prof/manifest.json"
  node "$SCRIPT_DIR/validate-manifest.mjs" "$WORK/prof/manifest.json" >/dev/null 2>&1
}

write_compose '    expose: ["8080"]'
profile_ok '.' || fail "valid profile rejected"
profile_ok '.profiles = [{key: "extra"}]' || fail "profile without label rejected (the server falls back to the key)"
profile_ok '.profiles[0].default = true' || fail "default: true rejected"
if profile_ok '.profiles[0].default = "yes"'; then fail "non-boolean profile default accepted"; fi
if profile_ok '.profiles[0].key = "-extra"'; then fail "profile key outside Compose grammar accepted"; fi
if profile_ok '.profiles[0].label = "  "'; then fail "blank profile label accepted"; fi
if profile_ok '.profiles[0].colour = "red"'; then fail "unknown profile field accepted"; fi
if profile_ok '.profiles = []'; then fail "empty profiles list accepted"; fi
if profile_ok '.profiles += [{key: "extra", label: "Again"}]'; then fail "duplicate profile key accepted"; fi
if profile_ok '.profiles += [{key: "unused", label: "Unused"}]'; then fail "profile no service uses accepted"; fi
if profile_ok 'del(.profiles)'; then fail "undeclared compose profile accepted"; fi

write_compose '    profiles: ["extra"]'
if profile_ok '.'; then fail "profiled ingress service accepted"; fi

write_compose $'    depends_on:\n      - sidecar'
if profile_ok '.'; then fail "always-on service depending on a profiled one accepted"; fi
write_compose $'    depends_on:\n      sidecar:\n        condition: service_healthy'
if profile_ok '.'; then fail "always-on long-form dependency on a profiled service accepted"; fi
write_compose $'    depends_on:\n      sidecar:\n        condition: service_started\n        required: false'
profile_ok '.' || fail "required: false dependency on a profiled service rejected"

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
