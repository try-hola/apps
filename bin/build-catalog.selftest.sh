#!/usr/bin/env bash
# Hermetic self-test for bin/build-catalog.sh's platform-floor gating
# (try-hola/hola spec 015). No registry: CATALOG_PRERELEASES=skip.
#
#   bash bin/build-catalog.selftest.sh
#
# Proves: a floor-free build emits no gatedVersions; a floored version is
# listed ONLY under gatedVersions; the previous floor-free stable is carried
# forward in versions[] so older hosts keep an installable version; the
# result is stable across regenerations; a malformed floor fails the build.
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

echo "build-catalog selftest: OK"
