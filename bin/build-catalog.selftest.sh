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
# and a listed pre-release whose floor cannot be read fails the build; the
# qualification summary never publishes a level the current bundle has not
# earned (try-hola/hola spec 017), applying the level rules itself
# (try-hola/apps#257); a pre-release named in retired-versions.json is never
# listed or read, and a malformed entry fails the build; a package.json version
# the registry does not hold is never listed (the previous entry is kept).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

mkdir -p "$WORK/bin" "$WORK/src/demo/src"
cp "$SCRIPT_DIR/build-catalog.sh" "$WORK/bin/"
printf 'services:\n  demo:\n    image: busybox:1.36\n' > "$WORK/src/demo/src/compose.yaml"

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

write_app() { # write_app <version> [floor]
  printf '{"name":"demo","version":"%s"}\n' "$1" > "$WORK/src/demo/package.json"
  if [ -n "${2:-}" ]; then
    printf '{"name":"demo","version":"%s","title":"Demo","minHolaVersion":"%s"}\n' "$1" "$2" > "$WORK/src/demo/src/manifest.json"
  else
    printf '{"name":"demo","version":"%s","title":"Demo"}\n' "$1" > "$WORK/src/demo/src/manifest.json"
  fi
}

build() { CATALOG_PRERELEASES=skip bash "$WORK/bin/build-catalog.sh" try-hola "$WORK/catalog.json" > /dev/null 2>&1; }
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
cat > "$WORK/stubbin/oras" << 'ORAS'
#!/usr/bin/env bash
set -u
echo "oras $*" >> "$STUB/calls"
case "$1 $2" in
  "repo tags")
    [ -f "$STUB/tags.NOTFOUND" ] && { echo "Error: repository name not known" >&2; exit 1; }
    cat "$STUB/tags"
    ;;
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
  rm -f "$STUB"/bundles/* "$STUB/calls" "$STUB/tags.NOTFOUND" "$WORK/catalog.json"
  printf '%s\n' "$@" > "$STUB/tags"
}
bundle() { # bundle <version> [floor]
  if [ -n "${2:-}" ]; then
    printf '{"name":"demo","version":"%s","minHolaVersion":"%s"}\n' "$1" "$2" > "$STUB/bundles/$1.json"
  else
    printf '{"name":"demo","version":"%s"}\n' "$1" > "$STUB/bundles/$1.json"
  fi
}
build_registry() { STUB="$STUB" PATH="$WORK/stubbin:$PATH" CATALOG_PRERELEASES=require bash "$WORK/bin/build-catalog.sh" try-hola "$WORK/catalog.json" > "$WORK/out" 2>&1; }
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

# 11. Qualification (try-hola/hola spec 017): no record, no key.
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

# 12. A community record: the latest run (the later of a same-day tie) and the evidence link.
write_record community
CATALOG_EVIDENCE_BASE=https://example.test/q build || fail "build with a community record failed"
[ "$(q '.apps[0].qualification | [.level, .assessedBy, .assessedVersion, .platform, .evidenceUrl, has("declaredLevel")]')" \
  = '["community","registry-api","1.3.0",null,"https://example.test/q/demo.json",false]' ] \
  || fail "community summary: $(q '.apps[0].qualification')"
[ "$(q '.apps[0].qualification.limitations')" = '[{"summary":"Something degrades","severity":"degraded","issues":["https://github.com/try-hola/apps/issues/1"]}]' ] \
  || fail "limitations: $(q '.apps[0].qualification.limitations')"

# 13. Verified, qualified at the current version: the qualifying run is the evidence.
write_record verified
build || fail "build with a verified record failed"
[ "$(q '.apps[0].qualification | [.level, .assessedBy, .platform, has("invalidated")]')" = '["verified","vm","0.12.0",false]' ] \
  || fail "verified summary: $(q '.apps[0].qualification')"

# 14. A new bundle version invalidates Verified until it is qualified again.
write_app 1.4.0
build || fail "build after a bump failed"
[ "$(q '.apps[0].qualification | [.level, .declaredLevel, .invalidated]')" \
  = '["community","verified","Verified at 1.3.0; bundle 1.4.0 has not been qualified"]' ] \
  || fail "invalidation: $(q '.apps[0].qualification')"

# 15. A VM run that names no Hola release (a branch, `local`) cannot carry Verified.
write_app 1.3.0
write_record verified
jq '.runs[0].platform.release = "local"' "$WORK/qualification/demo.json" > "$WORK/q.json" && mv "$WORK/q.json" "$WORK/qualification/demo.json"
build || fail "build with an unnamed platform release failed"
[ "$(q '.apps[0].qualification | [.level, .declaredLevel]')" = '["community","verified"]' ] \
  || fail "a run on an unnamed release published Verified: $(q '.apps[0].qualification')"

# 16a. The generator applies the level rules itself (try-hola/apps#257): the
#      PR-only validator is not the last line, since this runs on every push.
#      A blocking limitation publishes Experimental, whatever was declared.
write_app 1.3.0
write_record community
jq '.limitations[0].severity = "blocking"' "$WORK/qualification/demo.json" > "$WORK/q.json" && mv "$WORK/q.json" "$WORK/qualification/demo.json"
build || fail "build with a blocking limitation failed"
[ "$(q '.apps[0].qualification | [.level, .declaredLevel, .invalidated]')" \
  = '["experimental","community","Declared community, but it lists a blocking limitation (x)"]' ] \
  || fail "a blocking limitation did not lower community: $(q '.apps[0].qualification')"
write_record verified
jq '.limitations[0].severity = "blocking"' "$WORK/qualification/demo.json" > "$WORK/q.json" && mv "$WORK/q.json" "$WORK/qualification/demo.json"
build || fail "build with a verified record and a blocking limitation failed"
[ "$(q '.apps[0].qualification | [.level, .declaredLevel, .assessedBy]')" = '["experimental","verified","registry-api"]' ] \
  || fail "a blocking limitation did not lower verified: $(q '.apps[0].qualification')"

# 16b. A failed case in the latest run publishes Experimental.
write_record verified
jq '.runs[1].cases.install = {status: "fail", reason: "x", limitation: "x"}' "$WORK/qualification/demo.json" > "$WORK/q.json" \
  && mv "$WORK/q.json" "$WORK/qualification/demo.json"
build || fail "build with a failed latest run failed"
[ "$(q '.apps[0].qualification | [.level, .declaredLevel, .invalidated, .assessedBy]')" \
  = '["experimental","verified","Declared verified, but the latest run (reg) has a failed case","registry-api"]' ] \
  || fail "a failed latest run did not lower verified: $(q '.apps[0].qualification')"
write_record community
jq '.runs[1].cases.install = {status: "fail", reason: "x", limitation: "x"}' "$WORK/qualification/demo.json" > "$WORK/q.json" \
  && mv "$WORK/q.json" "$WORK/qualification/demo.json"
build || fail "build with a failed latest run (community) failed"
[ "$(q '.apps[0].qualification | [.level, .declaredLevel]')" = '["experimental","community"]' ] \
  || fail "a failed latest run did not lower community: $(q '.apps[0].qualification')"
# A failure in an OLDER run does not count: only the latest run decides.
jq '.runs = [.runs[1], (.runs[0] | .date = "2026-12-02")]' "$WORK/qualification/demo.json" > "$WORK/q.json" \
  && mv "$WORK/q.json" "$WORK/qualification/demo.json"
build || fail "build with an older failed run failed"
[ "$(q '.apps[0].qualification | [.level, has("declaredLevel")]')" = '["community",false]' ] \
  || fail "an older failed run lowered the level: $(q '.apps[0].qualification')"

# 16c. Verified needs every scenario to pass: one that has not publishes Community.
write_record verified
jq '.scenarios = [{id: "upload-persists", title: "t", area: "persistence", status: "pass", date: "2026-12-01"},
                  {id: "restore-works", title: "t", area: "backup-restore", status: "fail", date: "2026-12-01", reason: "x", limitation: "x"}]' \
  "$WORK/qualification/demo.json" > "$WORK/q.json" && mv "$WORK/q.json" "$WORK/qualification/demo.json"
build || fail "build with a failed scenario failed"
[ "$(q '.apps[0].qualification | [.level, .declaredLevel, .invalidated]')" \
  = '["community","verified","Declared verified, but scenario restore-works has not passed"]' ] \
  || fail "a failed scenario did not lower verified: $(q '.apps[0].qualification')"
# Every scenario passing keeps Verified.
jq '.scenarios[1] |= (.status = "pass" | del(.reason, .limitation))' "$WORK/qualification/demo.json" > "$WORK/q.json" \
  && mv "$WORK/q.json" "$WORK/qualification/demo.json"
build || fail "build with passing scenarios failed"
[ "$(q '.apps[0].qualification | [.level, has("invalidated")]')" = '["verified",false]' ] \
  || fail "passing scenarios lowered verified: $(q '.apps[0].qualification')"

# 16d. A declared Experimental is published as declared.
write_record experimental
build || fail "build with an experimental record failed"
[ "$(q '.apps[0].qualification | [.level, has("declaredLevel"), has("invalidated")]')" = '["experimental",false,false]' ] \
  || fail "experimental summary: $(q '.apps[0].qualification')"

# 16. A bundle declaring `mcp` (try-hola/hola spec 002) is gated by its floor like any
#     other floored release: it is listed ONLY under gatedVersions, never in versions[],
#     so a host that cannot read the block is never offered it.
write_app 1.5.0 0.11.0
jq '. + {accepts: ["mcp@1"], defaultEnv: [{key: "APP_MCP_TOKEN", value: "", isSecret: true}],
        mcp: [{id: "default", transport: "streamable-http", service: "demo", port: 3000, path: "/mcp/",
               auth: {mode: "bearer", secretEnv: "APP_MCP_TOKEN"}}]}' "$WORK/src/demo/src/manifest.json" > "$WORK/m.json" \
  && mv "$WORK/m.json" "$WORK/src/demo/src/manifest.json"
build || fail "build of an mcp-declaring bundle failed"
[ "$(q '[.apps[0].gatedVersions[] | select(.version == "1.5.0") | .minHolaVersion]')" = '["0.11.0"]' ] \
  || fail "mcp bundle not gated by its floor: $(q '.apps[0].gatedVersions')"
[ "$(q '[.apps[0].versions[] | select(.version == "1.5.0")] | length')" = '0' ] \
  || fail "mcp bundle listed in versions[]: $(q '.apps[0].versions')"
# The index never carries a bundle's `mcp` block: it is read from the bundle, not the catalog.
[ "$(q '[.. | objects | select(has("mcp"))] | length')" = '0' ] || fail "catalog.json carries an mcp block"

# 17. Retired pre-releases (retired-versions.json): a retired rc is never listed and
#     its bundle manifest is never read (here it would fail); the rest are unchanged.
write_app 1.0.0
reset_registry 1.0.0 1.1.0-beta.1 1.1.0-beta.2 1.1.0-rc.1
touch "$STUB/bundles/1.1.0-beta.1.ERR"
bundle 1.1.0-beta.2
bundle 1.1.0-rc.1
retire() { # retire <jq array of retired entries>
  jq -n "{retired: $1}" > "$WORK/retired-versions.json"
}
retire '[{app: "demo", version: "1.1.0-beta.1", reason: "superseded"}]'
build_registry || fail "build with a retired rc failed: $(cat "$WORK/out")"
[ "$(q '.apps[0].versions | map(.version)')" = '["1.0.0","1.1.0-rc.1","1.1.0-beta.2"]' ] \
  || fail "retired rc still listed: $(q '.apps[0].versions')"
[ "$(fetched 1.1.0-beta.1)" = '0' ] || fail "read the manifest of a retired rc: $(cat "$STUB/calls")"

# 18. Every malformed entry fails the build rather than being ignored.
retire_fails() { # retire_fails <jq array> <what>
  retire "$1"
  if build_registry; then fail "$2 was accepted"; fi
}
retire_fails '[{app: "demo", version: "1.0.0", reason: "x"}]' "retiring a release version"
retire_fails '[{app: "demo", version: "next", reason: "x"}]' "retiring a non-semver version"
retire_fails '[{app: "demo", version: "1.1.0-beta.2"}]' "an entry with no reason"
retire_fails '[{app: "demo", version: "1.1.0-beta.2", reason: " "}]' "an entry with a blank reason"
retire_fails '[{app: "nope", version: "1.1.0-beta.2", reason: "x"}]' "an entry for an app with no package"
retire_fails '[{app: "demo", version: "1.1.0-beta.2", reason: "x"}, {app: "demo", version: "1.1.0-beta.2", reason: "y"}]' \
  "a repeated entry"
printf '[]\n' > "$WORK/retired-versions.json"
if build_registry; then fail "a retired-versions.json that is not an object was accepted"; fi
# The repo's own version is never retired: package.json is the source of truth for it.
write_app 1.1.0-rc.1
retire_fails '[{app: "demo", version: "1.1.0-rc.1", reason: "x"}]' "retiring the version in package.json"
rm -f "$WORK/retired-versions.json"

# 19. Unpublished versions: a package.json version the registry does not hold (its
#     publish leg failed before the push) never reaches the index. The app keeps
#     its previous entry verbatim, in this regeneration and every later one, and
#     is reported in CATALOG_HELD_OUT; a new app with no previous entry is omitted.
#     Once the tag exists (a fresh push, the identical-content republish, or a push
#     whose signing or attestation failed afterwards) the new version is listed.
build_held() { STUB="$STUB" PATH="$WORK/stubbin:$PATH" CATALOG_PRERELEASES=require CATALOG_HELD_OUT="$WORK/held" \
  bash "$WORK/bin/build-catalog.sh" try-hola "$WORK/catalog.json" > "$WORK/out" 2>&1; }
write_app 1.0.0 0.11.0
reset_registry 1.0.0
printf '{"apps":[{"id":"demo","name":"Demo","description":"","icon":"x","category":"apps","tags":[],"versions":[{"version":"0.9.0","channel":"stable","refs":{"oci":"ghcr.io/try-hola/demo:0.9.0"}}],"gatedVersions":[{"version":"1.0.0","channel":"stable","refs":{"oci":"ghcr.io/try-hola/demo:1.0.0"},"minHolaVersion":"0.11.0"}]}]}\n' > "$WORK/catalog.json"
previous="$(q '.apps[0]')"
write_app 1.1.0
build_held || fail "build with an unpublished version failed: $(cat "$WORK/out")"
[ "$(q '.apps[0]')" = "$previous" ] || fail "an unpublished version replaced the previous entry: $(q '.apps[0]')"
[ "$(q '[.. | objects | select(.version? == "1.1.0")] | length')" = '0' ] || fail "the unpublished 1.1.0 is listed: $(q .)"
grep -q '^demo 1.1.0 is not published at ghcr.io/try-hola/demo:1.1.0; kept the previous catalog entry$' "$WORK/held" \
  || fail "the held version was not reported: $(cat "$WORK/held" 2> /dev/null)"
build_held || fail "a later regeneration with the version still unpublished failed: $(cat "$WORK/out")"
[ "$(q '.apps[0]')" = "$previous" ] || fail "a later regeneration listed the unpublished version: $(q '.apps[0]')"
[ -s "$WORK/held" ] || fail "a later regeneration did not report the held version"
# A pre-release in package.json is held the same way.
write_app 1.1.0-rc.1
build_held || fail "build with an unpublished rc failed: $(cat "$WORK/out")"
[ "$(q '.apps[0]')" = "$previous" ] || fail "an unpublished rc replaced the previous entry: $(q '.apps[0]')"
# Published (the tag exists, whatever happened after the push): listed, nothing held.
write_app 1.1.0
printf '1.0.0\n1.1.0\n' > "$STUB/tags"
build_held || fail "build after the publish failed: $(cat "$WORK/out")"
[ "$(q '.apps[0].versions | map(.version)')" = '["1.1.0"]' ] || fail "the published 1.1.0 is not listed: $(q '.apps[0]')"
[ ! -s "$WORK/held" ] || fail "a published version was reported as held: $(cat "$WORK/held")"
# A new app whose first publish failed: never published, no previous entry: omitted.
reset_registry
touch "$STUB/tags.NOTFOUND"
build_held || fail "build with a never-published new app failed: $(cat "$WORK/out")"
[ "$(q '.apps | length')" = '0' ] || fail "a never-published app is listed: $(q .)"
grep -q '^demo 1.1.0 is not published at ghcr.io/try-hola/demo:1.1.0; omitted (no previous catalog entry)$' "$WORK/held" \
  || fail "the omitted app was not reported: $(cat "$WORK/held" 2> /dev/null)"
# Without discovery (skip) the registry is not consulted and nothing is held.
CATALOG_PRERELEASES=skip CATALOG_HELD_OUT="$WORK/held" bash "$WORK/bin/build-catalog.sh" try-hola "$WORK/catalog.json" > /dev/null 2>&1 \
  || fail "skip-mode build failed"
{ [ "$(q '.apps[0].versions | map(.version)')" = '["1.1.0"]' ] && [ ! -s "$WORK/held" ]; } || fail "skip mode held a version: $(q .)"

# 20. The two MCP pilot bundles (try-hola/hola spec 002, slice 06), built from the REAL bundles against the
#     committed index: each pilot version is listed ONLY under gatedVersions with its floor, the previous
#     versions (Omnigraph 0.1.1, Hindsight 0.2.1) stay in versions[] for older hosts, and the index carries
#     no `mcp` block (that field is tracked separately, try-hola/apps#761).
REPO_ROOT="$(dirname "$SCRIPT_DIR")"
P="$WORK/pilot"
mkdir -p "$P/bin" "$P/src"
cp "$SCRIPT_DIR/build-catalog.sh" "$P/bin/"
for app in omnigraph hindsight; do cp -R "$REPO_ROOT/src/$app" "$P/src/$app"; done
[ -d "$REPO_ROOT/qualification" ] && cp -R "$REPO_ROOT/qualification" "$P/qualification"
jq '{apps: [.apps[] | select(.id == "omnigraph" or .id == "hindsight")]}' "$REPO_ROOT/catalog.json" > "$P/catalog.json"
pq() { jq -c "$1" "$P/catalog.json"; }
CATALOG_PRERELEASES=skip bash "$P/bin/build-catalog.sh" try-hola "$P/catalog.json" > /dev/null 2>&1 || fail "build of the pilot bundles failed"
# The pilot version is whatever the bundle is at now (a patch bump must not break this case);
# the previous release is the one older hosts keep.
for spec in omnigraph:0.1.1 hindsight:0.2.1; do
  app="${spec%%:*}"
  old="${spec#*:}"
  new="$(jq -r .version "$REPO_ROOT/src/$app/package.json")"
  [ "$(pq "[.apps[] | select(.id == \"$app\") | .gatedVersions[] | select(.version == \"$new\") | .minHolaVersion] | length")" = '1' ] \
    || fail "$app $new is not listed under gatedVersions with a floor: $(pq ".apps[] | select(.id == \"$app\")")"
  [ "$(pq "[.apps[] | select(.id == \"$app\") | .versions[] | select(.version == \"$new\")] | length")" = '0' ] \
    || fail "$app $new is listed in versions[] (an older host would be offered it)"
  [ "$(pq "[.apps[] | select(.id == \"$app\") | .versions[] | select(.version == \"$old\")] | length")" = '1' ] \
    || fail "$app $old (the previous release) is no longer offered to older hosts"
done
[ "$(pq '[.. | objects | select(has("mcp"))] | length')" = '0' ] || fail "the pilot catalog carries an mcp block"

echo "build-catalog selftest: OK"
