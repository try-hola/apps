#!/usr/bin/env bash
# Self-test for the platform-floor rules in bin/validate-manifest.mjs and
# bin/validate-catalog.mjs (try-hola/hola spec 015), and validate-catalog's
# retired-versions.json check. Uses the same ajv-cli the
# validators use (fetched by npx on first run).
#
#   bash bin/validators.selftest.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(dirname "$SCRIPT_DIR")"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

# A real, valid manifest to perturb: uptime-kuma (with its compose.yaml).
mkdir -p "$WORK/app"
cp "$REPO_ROOT/src/uptime-kuma/src/compose.yaml" "$WORK/app/compose.yaml"
base="$REPO_ROOT/src/uptime-kuma/src/manifest.json"

manifest_ok() { # manifest_ok <jq filter>
  jq "$1" "$base" > "$WORK/app/manifest.json"
  node "$SCRIPT_DIR/validate-manifest.mjs" "$WORK/app/manifest.json" > /dev/null 2>&1
}

manifest_ok '.' || fail "unmodified manifest rejected"
manifest_ok '. + {minHolaVersion: "0.12.0"}' || fail "valid floor rejected"
manifest_ok '. + {minHolaVersion: "0.12.0-rc.1"}' || fail "prerelease floor rejected"
manifest_ok '.ingress += {largeUploads: true}' || fail "ingress.largeUploads rejected"
if manifest_ok '. + {minHolaVersion: "next"}'; then fail "malformed floor accepted"; fi
if manifest_ok '. + {minHolaVersion: "0.12"}'; then fail "two-part floor accepted"; fi
if manifest_ok '.ingress += {largeUploads: "yes"}'; then fail "non-boolean largeUploads accepted"; fi

# Capability contracts (ADR 0004 §2, try-hola/hola#466): acceptance is declared,
# never derived from the block — for auth@1 and push@1 exactly as for backup@1.
# The base manifest carries a forward-auth block AND accepts auth@1.
push_block='[{id: "data", label: "Data", path: "data"}]'
manifest_ok '.' || fail "auth block declared together with auth@1 rejected"
if manifest_ok '.accepts -= ["auth@1"]'; then fail "auth block without auth@1 in accepts accepted"; fi
if manifest_ok 'del(.auth)'; then fail "auth@1 accepted without an auth block"; fi
manifest_ok 'del(.auth) | .accepts -= ["auth@1"]' || fail "app with neither an auth block nor auth@1 rejected"
manifest_ok ".push = $push_block | .accepts += [\"push@1\"]" || fail "push block declared together with push@1 rejected"
if manifest_ok ".push = $push_block"; then fail "push block without push@1 in accepts accepted"; fi
if manifest_ok '.accepts += ["push@1"]'; then fail "push@1 accepted without a push block"; fi
if manifest_ok '.backup = {} | .accepts -= ["backup@1"]'; then fail "backup block without backup@1 in accepts accepted"; fi
# auth.mode "none" without a fallback provisions nothing: it is neither a reason
# to accept auth@1 nor a block to keep without it — the app omits the block.
if manifest_ok '.auth = {mode: "none"}'; then fail "auth@1 accepted for auth.mode none without a fallback"; fi
if manifest_ok '.auth = {mode: "none"} | .accepts -= ["auth@1"]'; then fail "auth.mode none block without auth@1 accepted"; fi
manifest_ok '.auth = {mode: "none", fallback: "forward-auth"}' || fail "auth@1 with mode none behind a forward-auth fallback rejected"

# backupExclude (try-hola/hola#705): literal data-root-relative paths, checked against
# BACKUP_EXCLUDE_PATH_PATTERN copied verbatim from hola; at most 32, each at most 256 characters;
# meaningful only alongside backup@1 in accepts[]. The base manifest accepts backup@1.
manifest_ok '. + {backupExclude: ["cache", "models/huggingface", "thumbs/.tmp", "a@b+c-d_e.f"]}' || fail "valid backupExclude rejected"
manifest_ok '. + {backupExclude: []}' || fail "empty backupExclude rejected"
manifest_ok '. + {backupExclude: ["...", ".holax", "x/.hola"]}' || fail "dotted names that are not ., .. or .hola rejected"
manifest_ok ". + {backupExclude: [\"$(printf 'a%.0s' $(seq 256))\"]}" || fail "256-character backupExclude entry rejected"
manifest_ok '. + {backupExclude: [range(32) | "c\(.)"]}' || fail "32 backupExclude entries rejected"
for bad in '"/abs"' '"cache/"' '"a//b"' '"."' '".."' '"../up"' '"a/../b"' '"a/./b"' '".hola"' '".HoLa/x"' '"ca*che"' '"c?"' '"[ab]"' '"a\\\\b"' '"a b"' '"tab\there"' '""' '"caché"' '"$HOME"' '5'; do
  if manifest_ok ". + {backupExclude: [$bad]}"; then fail "backupExclude entry $bad accepted"; fi
done
if manifest_ok ". + {backupExclude: [\"$(printf 'a%.0s' $(seq 257))\"]}"; then fail "257-character backupExclude entry accepted"; fi
if manifest_ok '. + {backupExclude: [range(33) | "c\(.)"]}'; then fail "33 backupExclude entries accepted"; fi
if manifest_ok '. + {backupExclude: ["cache", "cache"]}'; then fail "duplicate backupExclude entries accepted"; fi
if manifest_ok '. + {backupExclude: "cache"}'; then fail "non-array backupExclude accepted"; fi
if manifest_ok '. + {backupExclude: ["cache"]} | .accepts -= ["backup@1"]'; then fail "backupExclude without backup@1 in accepts accepted"; fi

# auth.oidc.roleClaim.shape (try-hola/hola#704): "string" (the default) or "array"; Hola drops the
# whole roleClaim for any other value, so the schema refuses it. "array" is required-class (an older
# host emits a string), so like base64-standard it needs a floor: 0.11.0-rc.21, the first release that
# honours it. Below it or without one the validator refuses it with that reason, not as a schema error.
oidc='.auth = {mode: "native-oidc", oidc: {env: {issuer: "OIDC_ISSUER", clientId: "OIDC_CLIENT_ID", clientSecret: "OIDC_CLIENT_SECRET"}, roleClaim: {claim: "roles"}}}'
manifest_ok "$oidc" || fail "native-oidc roleClaim without shape rejected"
manifest_ok "$oidc | .auth.oidc.roleClaim.shape = \"string\"" || fail "roleClaim.shape string rejected"
rc_array="$oidc | .auth.oidc.roleClaim.shape = \"array\""
for at in 0.11.0-rc.21 0.11.0-rc.22 0.11.0 0.12.0; do
  manifest_ok "$rc_array | .minHolaVersion = \"$at\"" || fail "roleClaim.shape array with floor $at rejected"
done
for below in 0.11.0-rc.20 0.11.0-rc.19 0.10.0 ""; do
  jq "$rc_array | if \$f == \"\" then del(.minHolaVersion) else .minHolaVersion = \$f end" --arg f "$below" "$base" \
    > "$WORK/app/manifest.json"
  if rc_out="$(node "$SCRIPT_DIR/validate-manifest.mjs" "$WORK/app/manifest.json" 2>&1)"; then
    fail "roleClaim.shape array with floor '${below:-absent}' accepted"
  fi
  case "$rc_out" in
    *"schema validation failed"*) fail "schema rejects roleClaim.shape array: $rc_out" ;;
    *"roleClaim.shape"*"at least 0.11.0-rc.21"*) ;;
    *) fail "roleClaim.shape array with floor '${below:-absent}' refused without naming the floor: $rc_out" ;;
  esac
done
rc_check() { # rc_check <floor|""> <since> — exits 0 when checkRoleClaimShape reports nothing
  jq "$oidc | .auth.oidc.roleClaim.shape = \"array\" | if \$f == \"\" then del(.minHolaVersion) else .minHolaVersion = \$f end" \
    --arg f "$1" "$base" > "$WORK/rc.json"
  node --input-type=module -e "
    import { readFileSync } from 'node:fs';
    import { checkRoleClaimShape } from '$SCRIPT_DIR/validate-manifest.mjs';
    const issues = [];
    checkRoleClaimShape('rc', JSON.parse(readFileSync('$WORK/rc.json', 'utf8')), issues, '$2');
    process.exitCode = issues.length === 0 ? 0 : 1;
  "
}
rc_check 0.12.0 0.12.0 || fail "roleClaim.shape array at the first honouring release rejected"
rc_check 0.13.0 0.12.0 || fail "roleClaim.shape array above the first honouring release rejected"
if rc_check 0.11.0 0.12.0; then fail "roleClaim.shape array below the first honouring release accepted"; fi
if rc_check "" 0.12.0; then fail "roleClaim.shape array without a floor accepted"; fi
for bad in '"list"' '"Array"' '""' 'null' '["array"]'; do
  if manifest_ok "$oidc | .auth.oidc.roleClaim.shape = $bad"; then fail "roleClaim.shape $bad accepted"; fi
done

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
  node "$SCRIPT_DIR/validate-manifest.mjs" "$WORK/prof/manifest.json" > /dev/null 2>&1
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

# Two keys that map to the same HOLA_PROFILE_<KEY> variable (try-hola/hola#702):
# Hola refuses the manifest, so the validator must too.
write_compose '    expose: ["8080"]' '    profiles: ["gpu.cuda", "gpu-cuda"]'
if profile_ok '.profiles = [{key: "gpu.cuda"}, {key: "gpu-cuda"}]'; then
  fail "profile keys mapping to the same HOLA_PROFILE_ variable accepted"
fi
write_compose '    expose: ["8080"]' '    profiles: ["gpu", "GPU"]'
if profile_ok '.profiles = [{key: "gpu"}, {key: "GPU"}]'; then
  fail "profile keys differing only in case accepted (same HOLA_PROFILE_ variable)"
fi
write_compose '    expose: ["8080"]' '    profiles: ["gpu-cuda", "gpu-cuda2"]'
profile_ok '.profiles = [{key: "gpu-cuda"}, {key: "gpu-cuda2"}]' || fail "distinct profile variables rejected"

write_compose '    profiles: ["extra"]'
if profile_ok '.'; then fail "profiled ingress service accepted"; fi

write_compose $'    depends_on:\n      - sidecar'
if profile_ok '.'; then fail "always-on service depending on a profiled one accepted"; fi
write_compose $'    depends_on:\n      sidecar:\n        condition: service_healthy'
if profile_ok '.'; then fail "always-on long-form dependency on a profiled service accepted"; fi
write_compose $'    depends_on:\n      sidecar:\n        condition: service_started\n        required: false'
profile_ok '.' || fail "required: false dependency on a profiled service rejected"

# MCP endpoints (try-hola/hola spec 002, slice 02): the schema checks the shape;
# these are the rules it cannot express, mirroring coerceManifestMcp and
# resolveMcpEndpoints. A minimal single-service app with a token and a bank.
mkdir -p "$WORK/mcp"
mbase="$WORK/mcp-base.json"
jq '. + {
  ingress: {service: "web", port: 8080},
  minHolaVersion: "0.11.0",
  defaultEnv: [
    {key: "APP_MCP_TOKEN", value: "", isSecret: true, generate: {kind: "hex", length: 32}},
    {key: "APP_BANK", value: "default", isSecret: false, type: "string"}
  ],
  mcp: [{id: "default", transport: "streamable-http", service: "web", port: 3000, path: "/mcp/{bank}/",
         params: {bank: {env: "APP_BANK"}}, auth: {mode: "bearer", secretEnv: "APP_MCP_TOKEN"}}]
} | .accepts += ["mcp@1"]' "$base" > "$mbase"
write_mcp_compose() { printf 'services:\n  web:\n    image: example/web:1.0.0\n%s\n' "${1:-    expose: [\"8080\"]}" > "$WORK/mcp/compose.yaml"; }
mcp_ok() { # mcp_ok <jq filter>
  jq "$1" "$mbase" > "$WORK/mcp/manifest.json"
  node "$SCRIPT_DIR/validate-manifest.mjs" "$WORK/mcp/manifest.json" > /dev/null 2>&1
}

write_mcp_compose
mcp_ok '.' || fail "valid mcp block rejected"
mcp_ok '.mcp[0].auth = {mode: "none"}' || fail "mcp auth none rejected"
mcp_ok '.minHolaVersion = "0.12.0"' || fail "mcp with a higher floor rejected"
if mcp_ok '.accepts -= ["mcp@1"]'; then fail "mcp block without mcp@1 in accepts accepted"; fi
if mcp_ok 'del(.mcp)'; then fail "mcp@1 accepted without an mcp block"; fi
if mcp_ok '.provides = ["mcp@1"]'; then fail "provides mcp@1 accepted (the platform provides it)"; fi
if mcp_ok '.mcp = .mcp[0]'; then fail "a singular mcp object accepted"; fi
if mcp_ok '.mcp = []'; then fail "an empty mcp list accepted"; fi
if mcp_ok '.mcp += [.mcp[0]]'; then fail "a duplicate mcp endpoint id accepted"; fi
if mcp_ok '.mcp[0].url = "http://x/"'; then fail "a url key on an mcp endpoint accepted"; fi
if mcp_ok '.mcp[0].transport = "sse"'; then fail "a non-streamable-http transport accepted"; fi
if mcp_ok '.mcp[0].path = "/mcp/%2e%2e/"'; then fail "an escaped path accepted"; fi
if mcp_ok '.mcp[0].path = "/mcp/../x"'; then fail "a traversal path accepted"; fi
if mcp_ok '.mcp[0].path = "/mcp?x=1"'; then fail "a path with a query accepted"; fi
if mcp_ok '.mcp[0].path = "/mcp/{other}/"'; then fail "a placeholder without a param accepted"; fi
if mcp_ok '.mcp[0].path = "/mcp/"'; then fail "a param without a placeholder accepted"; fi
if mcp_ok '.mcp[0].params.bank.env = "APP_MCP_TOKEN"'; then fail "a param bound to a secret accepted"; fi
if mcp_ok '.mcp[0].params.bank.env = "NOT_THERE"'; then fail "a param bound to an unknown env key accepted"; fi
if mcp_ok '.defaultEnv[1].value = "a/b"'; then fail "a param default that is not path-safe accepted"; fi
if mcp_ok '.mcp[0].auth.secretEnv = "APP_BANK"'; then fail "a bearer secret that is not isSecret accepted"; fi
if mcp_ok '.mcp[0].auth.secretEnv = "NOT_THERE"'; then fail "a bearer secret naming no env key accepted"; fi
if mcp_ok '.mcp[0].service = "other"'; then fail "an mcp service not in compose accepted"; fi
if mcp_ok '.mcp[0].port = 0'; then fail "port 0 accepted"; fi
if mcp_ok 'del(.minHolaVersion)'; then fail "mcp without a floor accepted"; fi
if mcp_ok '.minHolaVersion = "0.10.0"'; then fail "mcp below the first honouring release accepted"; fi
# The floor is a release candidate (0.11.0-rc.19): it and the stable 0.11.0 pass, the candidate before it does not.
mcp_ok '.minHolaVersion = "0.11.0-rc.19"' || fail "mcp at the first honouring release candidate rejected"
if mcp_ok '.minHolaVersion = "0.11.0-rc.18"'; then fail "mcp below the first honouring release candidate accepted"; fi
# Service-name rule (hola#738 item 3): mirrors hola's appDnsNameProblem for an mcp `service`
# (platform names and prefixes, and the deployment routing-name shape). The control case proves the
# fixture is otherwise valid, so each refusal below is the name rule and nothing else.
svc_ok() { # svc_ok <service name>
  printf 'services:\n  %s:\n    image: example/web:1.0.0\n    expose: ["8080"]\n' "$1" > "$WORK/mcp/compose.yaml"
  mcp_ok ".mcp[0].service = \"$1\" | .ingress.service = \"$1\""
}
svc_ok api-server || fail "an ordinary mcp service name rejected"
for svc in hola-api hola-mcp-gateway traefik mcp-gateway mcp-auth authentik-server Hola-Thing app-1a2b3c4d 12345678-1234-1234-1234-123456789abc; do
  if svc_ok "$svc"; then fail "an mcp service named $svc (reserved or routing-shaped) accepted"; fi
done
write_mcp_compose
write_mcp_compose $'    deploy:\n      replicas: 2'
if mcp_ok '.'; then fail "a multi-replica mcp service accepted"; fi
write_mcp_compose $'    deploy:\n      replicas: 1'
mcp_ok '.' || fail "a single-replica mcp service rejected"
write_mcp_compose '    scale: 3'
if mcp_ok '.'; then fail "a scaled mcp service accepted"; fi
write_mcp_compose '    network_mode: host'
if mcp_ok '.'; then fail "a network_mode mcp service accepted"; fi
write_mcp_compose $'    networks:\n      - other'
if mcp_ok '.'; then fail "an mcp service off the default network accepted"; fi
write_mcp_compose $'    networks:\n      - default\n      - other'
mcp_ok '.' || fail "an mcp service on the default network among others rejected"

# upgradeValue (try-hola/hola spec 002 slice 06, Pending 12 (A)): the value an upgrade gives a key the
# running release did not declare. It must be a valid value of its own key, is never on a secret, and
# needs a floor at least as high as the release that honours it.
mkdir -p "$WORK/uv"
cp "$REPO_ROOT/src/uptime-kuma/src/compose.yaml" "$WORK/uv/compose.yaml"
uv_ok() { # uv_ok <jq filter>
  jq "$1" "$base" > "$WORK/uv/manifest.json"
  node "$SCRIPT_DIR/validate-manifest.mjs" "$WORK/uv/manifest.json" > /dev/null 2>&1
}
uv_row='{key: "APP_MODE", value: "gateway-only", isSecret: false, type: "enum", advanced: true,
         options: [{value: "gateway-only"}, {value: "direct"}], upgradeValue: "direct"}'
uv_ok ".defaultEnv = [$uv_row] | .minHolaVersion = \"0.12.0\"" || fail "a valid upgradeValue rejected"
if uv_ok ".defaultEnv = [$uv_row | .upgradeValue = \"open\"] | .minHolaVersion = \"0.12.0\""; then fail "an upgradeValue outside the enum options accepted"; fi
if uv_ok ".defaultEnv = [$uv_row | .upgradeValue = 3] | .minHolaVersion = \"0.12.0\""; then fail "a non-string upgradeValue accepted"; fi
if uv_ok ".defaultEnv = [$uv_row] | del(.minHolaVersion)"; then fail "an upgradeValue without a floor accepted"; fi
if uv_ok ".defaultEnv = [$uv_row] | .minHolaVersion = \"0.10.0\""; then fail "an upgradeValue below the first honouring release accepted"; fi
if uv_ok '.defaultEnv = [{key: "APP_PW", value: "", isSecret: true, generate: {kind: "hex", length: 16}, upgradeValue: "x"}] | .minHolaVersion = "0.12.0"'; then fail "an upgradeValue on a secret accepted"; fi
if uv_ok '.defaultEnv = [{key: "APP_X", value: "abc", isSecret: false, type: "string", pattern: "^[a-z]+$", upgradeValue: "ABC"}] | .minHolaVersion = "0.12.0"'; then fail "an upgradeValue failing its key's pattern accepted"; fi
if uv_ok '.defaultEnv = [{key: "APP_X", value: "abc", isSecret: false, type: "string", required: true, upgradeValue: ""}] | .minHolaVersion = "0.12.0"'; then fail "an empty upgradeValue on a required key accepted"; fi
if uv_ok '.defaultEnv = [{key: "APP_X", value: "abc", isSecret: false, type: "string", maxLength: 2, upgradeValue: "abc"}] | .minHolaVersion = "0.12.0"'; then fail "an upgradeValue longer than maxLength accepted"; fi
# Typed keys: the value must pass the same check Hola's validateParamValue makes, or Hola drops it.
if uv_ok '.defaultEnv = [{key: "APP_N", value: "5", isSecret: false, type: "integer", upgradeValue: "five"}] | .minHolaVersion = "0.12.0"'; then fail "a non-integer upgradeValue on an integer key accepted"; fi
if uv_ok '.defaultEnv = [{key: "APP_N", value: "5", isSecret: false, type: "integer", max: 9, upgradeValue: "10"}] | .minHolaVersion = "0.12.0"'; then fail "an upgradeValue above max accepted"; fi
if uv_ok '.defaultEnv = [{key: "APP_P", value: "8080", isSecret: false, type: "port", upgradeValue: "70000"}] | .minHolaVersion = "0.12.0"'; then fail "an out-of-range port upgradeValue accepted"; fi
if uv_ok '.defaultEnv = [{key: "APP_U", value: "https://a.example", isSecret: false, type: "url", httpsOnly: true, upgradeValue: "http://a.example"}] | .minHolaVersion = "0.12.0"'; then fail "an http upgradeValue on an httpsOnly url key accepted"; fi
if uv_ok '.defaultEnv = [{key: "APP_T", value: "UTC", isSecret: false, type: "timezone", upgradeValue: "Mars/Olympus"}] | .minHolaVersion = "0.12.0"'; then fail "an unknown timezone upgradeValue accepted"; fi
uv_ok '.defaultEnv = [{key: "APP_P", value: "8080", isSecret: false, type: "port", upgradeValue: "8443"}] | .minHolaVersion = "0.12.0"' || fail "a valid port upgradeValue rejected"
uv_ok '.defaultEnv = [{key: "APP_T", value: "UTC", isSecret: false, type: "timezone", upgradeValue: "Europe/Paris"}] | .minHolaVersion = "0.12.0"' || fail "a valid timezone upgradeValue rejected"

# Held guard (try-hola/hola spec 002, slice 06): `mcp` stays held for every bundle and example except the
# bundles named here: the two pilot bundles, omnigraph and hindsight, and hangar (apps#263, Hangar 0.5.3's
# read-only service token; see docs/mcp-pilot-rollout.md). Any other bundle (or an example) that declares
# `mcp` or `mcp@1` fails here until its own change adds it to this allow-list.
PILOT_MCP_BUNDLES="omnigraph hindsight hangar"
declares_mcp() { jq -e 'has("mcp") or ((.accepts // []) | (if type == "string" then [.] else . end) | index("mcp@1"))' "$1" > /dev/null; }
held_guard_offenders() { # held_guard_offenders <manifest>...  → prints each manifest outside the allow-list that declares mcp
  local m app
  for m in "$@"; do
    [ -f "$m" ] || continue
    app="$(basename "$(dirname "$(dirname "$m")")")"
    case " $PILOT_MCP_BUNDLES " in *" $app "*) [ "$(basename "$(dirname "$(dirname "$(dirname "$m")")")")" = "src" ] && continue ;; esac
    if declares_mcp "$m"; then echo "$m"; fi
  done
}
offenders="$(held_guard_offenders "$REPO_ROOT"/src/*/src/manifest.json "$REPO_ROOT"/examples/*/src/manifest.json)"
[ -z "$offenders" ] || fail "declares mcp or mcp@1 outside the pilot allow-list ($PILOT_MCP_BUNDLES): $offenders"
for pilot in omnigraph hindsight hangar; do
  declares_mcp "$REPO_ROOT/src/$pilot/src/manifest.json" || fail "pilot bundle $pilot does not declare mcp"
done
# A third bundle under src/ and an example that declare mcp are caught; a pilot name under examples/ is not exempt.
mkdir -p "$WORK/held/src/third/src" "$WORK/held/src/omnigraph/src" "$WORK/held/examples/omnigraph/src"
printf '{"name":"third","mcp":[{"id":"a"}],"accepts":["mcp@1"]}\n' > "$WORK/held/src/third/src/manifest.json"
printf '{"name":"omnigraph","mcp":[{"id":"a"}],"accepts":["mcp@1"]}\n' > "$WORK/held/src/omnigraph/src/manifest.json"
printf '{"name":"omnigraph","mcp":[{"id":"a"}],"accepts":["mcp@1"]}\n' > "$WORK/held/examples/omnigraph/src/manifest.json"
printf '%s\n' "$(held_guard_offenders "$WORK"/held/src/*/src/manifest.json "$WORK"/held/examples/*/src/manifest.json)" > "$WORK/held/out"
grep -q "held/src/third/" "$WORK/held/out" || fail "the held guard missed a third bundle declaring mcp"
grep -q "held/examples/omnigraph/" "$WORK/held/out" || fail "the held guard exempted an example named like a pilot bundle"
if grep -q "held/src/omnigraph/" "$WORK/held/out"; then fail "the held guard flagged a pilot bundle"; fi
# accepts alone (no block) is also caught for a non-pilot bundle.
printf '{"name":"third","accepts":["mcp@1"]}\n' > "$WORK/held/src/third/src/manifest.json"
grep -q "held/src/third/" <<< "$(held_guard_offenders "$WORK/held/src/third/src/manifest.json")" || fail "the held guard missed mcp@1 in accepts alone"

# generate.kind "base64-standard" (try-hola/hola#707): standard base64 with `=`
# padding. The schema accepts it; a bundle that uses it needs a floor at or above
# 0.11.0-rc.19, the first Hola release that mints it. Below it or without one the
# validator refuses it with that reason (not as a schema typo).
gen_filter='.defaultEnv = [{key: "APP_KEY", value: "", isSecret: true, generate: {kind: "base64-standard"}}]'
manifest_ok '.defaultEnv = [{key: "APP_KEY", value: "", isSecret: true, generate: {kind: "base64", length: 32}}]' \
  || fail "generate.kind base64 rejected"
if manifest_ok '.defaultEnv = [{key: "APP_KEY", value: "", isSecret: true, generate: {kind: "base32"}}]'; then
  fail "unknown generate.kind accepted"
fi
for at in 0.11.0-rc.19 0.11.0-rc.21 0.11.0 0.12.0; do
  manifest_ok "$gen_filter | .minHolaVersion = \"$at\"" || fail "base64-standard with floor $at rejected"
done
for below in 0.11.0-rc.18 0.11.0-rc.2 0.10.0 ""; do
  jq "$gen_filter | if \$f == \"\" then del(.minHolaVersion) else .minHolaVersion = \$f end" --arg f "$below" "$base" \
    > "$WORK/app/manifest.json"
  if gen_out="$(node "$SCRIPT_DIR/validate-manifest.mjs" "$WORK/app/manifest.json" 2>&1)"; then
    fail "base64-standard with floor '${below:-absent}' accepted"
  fi
  case "$gen_out" in
    *"schema validation failed"*) fail "schema rejects generate.kind base64-standard: $gen_out" ;;
    *"base64-standard"*"at least 0.11.0-rc.19"*) ;;
    *) fail "base64-standard with floor '${below:-absent}' refused without naming the floor: $gen_out" ;;
  esac
done
gen_check() { # gen_check <floor|""> <since> — exits 0 when checkGenerateKinds reports nothing
  jq "$gen_filter | if \$f == \"\" then del(.minHolaVersion) else .minHolaVersion = \$f end" --arg f "$1" "$base" \
    > "$WORK/gen.json"
  node --input-type=module -e "
    import { readFileSync } from 'node:fs';
    import { checkGenerateKinds } from '$SCRIPT_DIR/validate-manifest.mjs';
    const issues = [];
    checkGenerateKinds('gen', JSON.parse(readFileSync('$WORK/gen.json', 'utf8')), issues, '$2');
    process.exitCode = issues.length === 0 ? 0 : 1;
  "
}
gen_check 0.12.0 0.12.0 || fail "base64-standard at the first minting release rejected"
gen_check 0.13.0 0.12.0 || fail "base64-standard above the first minting release rejected"
if gen_check 0.11.0 0.12.0; then fail "base64-standard below the first minting release accepted"; fi
if gen_check 0.12.0-rc.1 0.12.0; then fail "base64-standard on a prerelease of the minting release accepted"; fi
if gen_check "" 0.12.0; then fail "base64-standard without a floor accepted"; fi

catalog_ok() { # catalog_ok <json>
  printf '%s\n' "$1" > "$WORK/catalog.json"
  node "$SCRIPT_DIR/validate-catalog.mjs" "$WORK/catalog.json" > /dev/null 2>&1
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

# Retired pre-releases: a retired-versions.json next to the catalog is checked
# against its schema, and the catalog must list none of the versions it retires.
pre() { printf '{"version":"%s","channel":"beta","refs":{"oci":"ghcr.io/try-hola/demo:%s"}}' "$1" "$1"; }
retired_ok() { # retired_ok <catalog versions[] items> <retired[] json>
  printf '{"retired":%s}\n' "$2" > "$WORK/retired-versions.json"
  catalog_ok "{\"apps\":[{\"id\":\"demo\",\"name\":\"Demo\",\"versions\":[$1]}]}"
}
retired_ok "$(v 1.0.0)" '[{"app":"demo","version":"1.1.0-beta.1","reason":"superseded"}]' \
  || fail "a catalog without the retired version rejected"
if retired_ok "$(v 1.0.0),$(pre 1.1.0-beta.1)" '[{"app":"demo","version":"1.1.0-beta.1","reason":"superseded"}]'; then
  fail "a retired version still listed was accepted"
fi
if retired_ok "$(v 1.0.0)" '[{"app":"demo","version":"1.0.0","reason":"x"}]'; then
  fail "retiring a release version was accepted"
fi
if retired_ok "$(v 1.0.0)" '[{"app":"demo","version":"1.1.0-beta.1"}]'; then fail "a retired entry with no reason was accepted"; fi
if retired_ok "$(v 1.0.0)" '[{"app":"nope","version":"1.1.0-beta.1","reason":"x"}]'; then
  fail "retiring a version of an app not in the catalog was accepted"
fi
if retired_ok "$(v 1.0.0)" '[{"app":"demo","version":"1.1.0-beta.1","reason":"x"},{"app":"demo","version":"1.1.0-beta.1","reason":"y"}]'; then
  fail "a repeated retired entry was accepted"
fi
rm -f "$WORK/retired-versions.json"

echo "validators selftest: OK"
