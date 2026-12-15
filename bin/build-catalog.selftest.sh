#!/usr/bin/env bash
# Hermetic self-test for bin/build-catalog.sh's platform-floor gating
# (try-hola/hola spec 015). No registry: CATALOG_PRERELEASES=skip.
#
#   bash bin/build-catalog.selftest.sh
#
# Proves: a floor-free build emits no gatedVersions; a floored version is
# listed ONLY under gatedVersions; the previous floor-free stable is carried
# forward in versions[] so older hosts keep an installable version; the
# result is stable across regenerations; a malformed floor fails the build;
# the qualification summary never publishes a level the current bundle has not
# earned (try-hola/hola spec 017).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

mkdir -p "$WORK/bin" "$WORK/src/demo/src"
cp "$SCRIPT_DIR/build-catalog.sh" "$WORK/bin/"
printf 'services:\n  demo:\n    image: busybox:1.36\n' > "$WORK/src/demo/src/compose.yaml"

fail() { echo "FAIL: $1" >&2; exit 1; }

write_app() { # write_app <version> [floor]
  printf '{"name":"demo","version":"%s"}\n' "$1" > "$WORK/src/demo/package.json"
  if [ -n "${2:-}" ]; then
    printf '{"name":"demo","version":"%s","title":"Demo","minHolaVersion":"%s"}\n' "$1" "$2" > "$WORK/src/demo/src/manifest.json"
  else
    printf '{"name":"demo","version":"%s","title":"Demo"}\n' "$1" > "$WORK/src/demo/src/manifest.json"
  fi
}

build() { CATALOG_PRERELEASES=skip bash "$WORK/bin/build-catalog.sh" try-hola "$WORK/catalog.json" >/dev/null 2>&1; }
q() { jq -c "$1" "$WORK/catalog.json"; }

# 1. No floor: byte-for-byte the pre-floor shape (no gatedVersions key).
write_app 1.0.0
build || fail "floor-free build failed"
[ "$(q '.apps[0].versions | map(.version)')" = '["1.0.0"]' ] || fail "floor-free versions: $(q '.apps[0].versions')"
[ "$(q '.apps[0] | has("gatedVersions")')" = 'false' ] || fail "floor-free build emitted gatedVersions"

# 2. The next release declares a floor: it is gated; 1.0.0 is carried forward.
write_app 1.1.0 0.12.0
build || fail "floored build failed"
[ "$(q '.apps[0].versions | map(.version)')" = '["1.0.0"]' ] || fail "carry-forward missing: $(q '.apps[0].versions')"
[ "$(q '.apps[0].gatedVersions | map([.version, .minHolaVersion, .channel])')" = '[["1.1.0","0.12.0","stable"]]' ] \
  || fail "gated entry wrong: $(q '.apps[0].gatedVersions')"
[ "$(q '[.apps[].versions[] | select(has("minHolaVersion"))] | length')" = '0' ] || fail "a floor leaked into versions[]"

# 3. Regenerating is stable (the carried entry and the gate survive).
before="$(cat "$WORK/catalog.json")"
build || fail "regeneration failed"
[ "$(cat "$WORK/catalog.json")" = "$before" ] || fail "regeneration changed the index"

# 4. A later floored release keeps the earlier gated one's floor history out
#    of versions[] and still carries the last floor-free stable.
write_app 1.2.0 0.12.0
build || fail "second floored build failed"
[ "$(q '.apps[0].versions | map(.version)')" = '["1.0.0"]' ] || fail "carry-forward lost on 1.2.0: $(q '.apps[0].versions')"
[ "$(q '.apps[0].gatedVersions | map(.version)')" = '["1.2.0"]' ] || fail "gated set on 1.2.0: $(q '.apps[0].gatedVersions')"

# 5. A malformed floor fails the build loudly.
write_app 1.3.0 'next'
if build; then fail "malformed floor was accepted"; fi

# 6. A non-string floor (a bare number) fails too — never listed as floor-free.
write_app 1.3.0
printf '{"name":"demo","version":"1.3.0","title":"Demo","minHolaVersion":12}\n' > "$WORK/src/demo/src/manifest.json"
if build; then fail "non-string floor was accepted"; fi

# 7. Qualification (try-hola/hola spec 017): no record, no key.
write_app 1.3.0
rm -f "$WORK/catalog.json"
build || fail "build without a qualification record failed"
[ "$(q '.apps[0] | has("qualification")')" = 'false' ] || fail "a qualification key without a record"

# A record: one registry run, and a qualifying VM run for 1.3.0.
mkdir -p "$WORK/qualification"
cases='{"anonymous-pull":{"status":"pass"},"image-pins":{"status":"pass"},"install":{"status":"pass"},"ingress":{"status":"pass"},"auth":{"status":"not-applicable","reason":"none"},"initialization":{"status":"pass"},"persistence-restart":{"status":"pass"},"upgrade":{"status":"pass"},"uninstall-reinstall":{"status":"pass"},"backup":{"status":"pass"},"restore":{"status":"pass"},"privileges":{"status":"not-applicable","reason":"none"},"resources":{"status":"pass"},"architecture":{"status":"pass"},"documentation":{"status":"pass"}}'
write_record() { # write_record <level>
  jq -n --arg level "$1" --argjson cases "$cases" '{
    app: "demo", criteriaVersion: 1, level: $level, levelReason: "test", flagship: false,
    limitations: [{ id: "x", summary: "Something degrades", severity: "degraded", issues: ["https://github.com/try-hola/apps/issues/1"] }],
    runs: [
      { id: "vm", date: "2026-12-01", bundleVersion: "1.3.0", bundleDigest: ("sha256:" + ("a" * 64)),
        platform: { release: "0.12.0" }, os: "debian-13", arch: "amd64",
        environment: { kind: "vm", description: "VM" }, cases: $cases },
      { id: "reg", date: "2026-12-01", bundleVersion: "1.3.0", bundleDigest: null,
        platform: { release: null }, os: null, arch: null,
        environment: { kind: "registry-api", description: "registry" },
        cases: ($cases | with_entries(.value = { status: "not-run", reason: "no host" })) }
    ] }' > "$WORK/qualification/demo.json"
}

# 8. A community record: the latest run (the later of a same-day tie) and the evidence link.
write_record community
CATALOG_EVIDENCE_BASE=https://example.test/q build || fail "build with a community record failed"
[ "$(q '.apps[0].qualification | [.level, .assessedBy, .assessedVersion, .platform, .evidenceUrl, has("declaredLevel")]')" \
  = '["community","registry-api","1.3.0",null,"https://example.test/q/demo.json",false]' ] \
  || fail "community summary: $(q '.apps[0].qualification')"
[ "$(q '.apps[0].qualification.limitations')" = '[{"summary":"Something degrades","severity":"degraded","issues":["https://github.com/try-hola/apps/issues/1"]}]' ] \
  || fail "limitations: $(q '.apps[0].qualification.limitations')"

# 9. Verified, qualified at the current version: the qualifying run is the evidence.
write_record verified
build || fail "build with a verified record failed"
[ "$(q '.apps[0].qualification | [.level, .assessedBy, .platform, has("invalidated")]')" = '["verified","vm","0.12.0",false]' ] \
  || fail "verified summary: $(q '.apps[0].qualification')"

# 10. A new bundle version invalidates Verified until it is qualified again.
write_app 1.4.0
build || fail "build after a bump failed"
[ "$(q '.apps[0].qualification | [.level, .declaredLevel, .invalidated]')" \
  = '["community","verified","Verified at 1.3.0; bundle 1.4.0 has not been qualified"]' ] \
  || fail "invalidation: $(q '.apps[0].qualification')"

# 11. A VM run that names no Hola release (a branch, `local`) cannot carry Verified.
write_app 1.3.0
write_record verified
jq '.runs[0].platform.release = "local"' "$WORK/qualification/demo.json" > "$WORK/q.json" && mv "$WORK/q.json" "$WORK/qualification/demo.json"
build || fail "build with an unnamed platform release failed"
[ "$(q '.apps[0].qualification | [.level, .declaredLevel]')" = '["community","verified"]' ] \
  || fail "a run on an unnamed release published Verified: $(q '.apps[0].qualification')"

echo "build-catalog selftest: OK"
