#!/usr/bin/env bash
# Hermetic self-test for bin/build-catalog.sh's platform-floor gating
# (try-hola/hola spec 015). No registry: CATALOG_PRERELEASES=skip, then a stub
# `oras` for registry pre-releases.
#
#   bash bin/build-catalog.selftest.sh
#
# Proves: a floor-free build emits no gatedVersions; a floored version is
# listed ONLY under gatedVersions; the previous floor-free stable is carried
# forward in versions[] so older hosts keep an installable version; the
# result is stable across regenerations; a malformed floor fails the build; a
# registry pre-release is gated by the floor its OWN bundle manifest declares,
# and a listed pre-release whose floor cannot be read fails the build.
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

# --- Registry pre-releases: the floor in a bundle's OWN manifest (apps#247) ---
# A stub `oras` stands in for ghcr.io. $STUB/tags lists the registry tags;
# $STUB/bundles/<version>.json is that published bundle's manifest.json, and
# $STUB/bundles/<version>.ERR makes reading it fail, and <version>.nolayer serves
# an OCI manifest with no manifest.json layer. Every call is logged.
STUB="$WORK/stub"
mkdir -p "$STUB/bundles" "$WORK/stubbin"
cat > "$WORK/stubbin/oras" <<'ORAS'
#!/usr/bin/env bash
set -u
echo "oras $*" >> "$STUB/calls"
case "$1 $2" in
  "repo tags") cat "$STUB/tags" ;;
  "manifest fetch")
    tag="${3##*:}"
    [ -f "$STUB/bundles/$tag.ERR" ] && { echo "Error: unauthorized" >&2; exit 1; }
    if [ -f "$STUB/bundles/$tag.nolayer" ]; then
      jq -n '{layers: [{annotations: {"org.opencontainers.image.title": "compose.yaml"}, digest: ("sha256:" + ("0" * 64))}]}'
      exit 0
    fi
    [ -f "$STUB/bundles/$tag.json" ] || { echo "Error: $3: not found" >&2; exit 1; }
    d="sha256:$(sha256sum "$STUB/bundles/$tag.json" | cut -c1-64)"
    jq -n --arg d "$d" '{layers: [{annotations: {"org.opencontainers.image.title": "compose.yaml"}, digest: ("sha256:" + ("0" * 64))},
                                  {annotations: {"org.opencontainers.image.title": "manifest.json"}, digest: $d}]}'
    ;;
  "blob fetch")
    want="${5##*@}"
    for f in "$STUB"/bundles/*.json; do
      [ "sha256:$(sha256sum "$f" | cut -c1-64)" = "$want" ] && { cat "$f"; exit 0; }
    done
    echo "Error: $5: blob unknown" >&2; exit 1
    ;;
  *) echo "stub: unexpected oras $*" >&2; exit 9 ;;
esac
ORAS
chmod +x "$WORK/stubbin/oras"

reset_registry() { # reset_registry <tag>...
  rm -f "$STUB"/bundles/* "$STUB/calls" "$WORK/catalog.json"
  printf '%s\n' "$@" > "$STUB/tags"
}
bundle() { # bundle <version> [floor]
  if [ -n "${2:-}" ]; then
    printf '{"name":"demo","version":"%s","minHolaVersion":"%s"}\n' "$1" "$2" > "$STUB/bundles/$1.json"
  else
    printf '{"name":"demo","version":"%s"}\n' "$1" > "$STUB/bundles/$1.json"
  fi
}
build_registry() { STUB="$STUB" PATH="$WORK/stubbin:$PATH" CATALOG_PRERELEASES=require bash "$WORK/bin/build-catalog.sh" try-hola "$WORK/catalog.json" >"$WORK/out" 2>&1; }
fetched() { grep -c "manifest fetch ghcr.io/try-hola/demo:$1\$" "$STUB/calls" || true; }

# 7. The repo manifest declares no floor, but an rc's own bundle does: that rc is
#    gated; a floor-free rc stays listed; a retired rc (older than stable) is
#    never read (its manifest would fail), nor is the repo's own stable.
write_app 1.0.0
reset_registry 1.0.0 0.9.0-rc.1 1.1.0-rc.1 1.1.0-rc.2
touch "$STUB/bundles/0.9.0-rc.1.ERR" "$STUB/bundles/1.0.0.ERR"
bundle 1.1.0-rc.1 0.12.0
bundle 1.1.0-rc.2
build_registry || fail "registry build failed: $(cat "$WORK/out")"
[ "$(q '.apps[0].versions | map([.version, .channel])')" = '[["1.0.0","stable"],["1.1.0-rc.2","rc"]]' ] \
  || fail "rc with an own floor leaked into versions[]: $(q '.apps[0].versions')"
[ "$(q '.apps[0].gatedVersions | map([.version, .minHolaVersion, .channel])')" = '[["1.1.0-rc.1","0.12.0","rc"]]' ] \
  || fail "rc with an own floor not gated: $(q '.apps[0].gatedVersions')"
[ "$(fetched 0.9.0-rc.1)$(fetched 1.0.0)" = '00' ] || fail "read a manifest it does not list: $(cat "$STUB/calls")"

# 8. A repo floor still reaches a newer floor-free rc; an rc's own floor wins over it.
write_app 1.0.0 0.12.0
reset_registry 1.0.0 1.1.0-rc.1 1.1.0-rc.2
bundle 1.1.0-rc.1
bundle 1.1.0-rc.2 0.13.0
build_registry || fail "registry build with a repo floor failed: $(cat "$WORK/out")"
[ "$(q '.apps[0].gatedVersions | map([.version, .minHolaVersion])')" = '[["1.0.0","0.12.0"],["1.1.0-rc.2","0.13.0"],["1.1.0-rc.1","0.12.0"]]' ] \
  || fail "floors with a repo floor: $(q '.apps[0].gatedVersions')"

# 9. An app launching on a pre-release channel: the repo version is read from
#    src/manifest.json (its registry manifest is never fetched); a newer rc's own
#    floor gates it.
write_app 0.1.0-rc.1
reset_registry 0.1.0-rc.1 0.1.0-rc.2
touch "$STUB/bundles/0.1.0-rc.1.ERR"
bundle 0.1.0-rc.2 0.12.0
build_registry || fail "pre-release-launch build failed: $(cat "$WORK/out")"
[ "$(q '.apps[0].versions | map(.version)')" = '["0.1.0-rc.1"]' ] || fail "pre-release launch versions: $(q '.apps[0].versions')"
[ "$(q '.apps[0].gatedVersions | map([.version, .minHolaVersion])')" = '[["0.1.0-rc.2","0.12.0"]]' ] \
  || fail "pre-release launch gated: $(q '.apps[0].gatedVersions')"

# 10. Fail closed: a listed rc whose manifest cannot be read, has no manifest.json
#     layer, or declares a malformed or non-string floor fails the build.
write_app 1.0.0
reset_registry 1.0.0 1.1.0-rc.1
touch "$STUB/bundles/1.1.0-rc.1.ERR"
if build_registry; then fail "an unreadable rc manifest was listed"; fi
grep -q "refusing to list it" "$WORK/out" || fail "unreadable rc: unclear error: $(cat "$WORK/out")"
reset_registry 1.0.0 1.1.0-rc.1
touch "$STUB/bundles/1.1.0-rc.1.nolayer"
if build_registry; then fail "an rc with no manifest.json layer was listed"; fi
grep -q "no single manifest.json layer" "$WORK/out" || fail "no-layer rc: unclear error: $(cat "$WORK/out")"
reset_registry 1.0.0 1.1.0-rc.1
bundle 1.1.0-rc.1 next
if build_registry; then fail "a malformed rc floor was accepted"; fi
reset_registry 1.0.0 1.1.0-rc.1
printf '{"name":"demo","minHolaVersion":12}\n' > "$STUB/bundles/1.1.0-rc.1.json"
if build_registry; then fail "a non-string rc floor was accepted"; fi

echo "build-catalog selftest: OK"
