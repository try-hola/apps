#!/usr/bin/env bash
set -euo pipefail

# Generate the root catalog.json index the Hola server consumes via HOLA_CATALOG_URL.
#
# Walks src/<name>/, reading package.json (name + version) and src/manifest.json
# (title/description/icon/category/tags), and emits a catalog.json whose shape
# matches the server's RemoteCatalog reader (try-hola/hola packages/server/src/
# services/core/catalog.ts). Each app's OCI ref is ghcr.io/<org>/<name>:<version>,
# i.e. the loose-layer artifact published by bin/push-oci-package.sh.
#
# Usage:
#   ./bin/build-catalog.sh [org] [output]
# Defaults: org=try-hola, output=<repo root>/catalog.json
#
# --- Release channels (try-hola/hola ADR 0005) --------------------------------
#
# Each versions[] entry carries a `channel` marker; the Hola server reads it to
# decide which versions a deployment following that channel is offered. `stable`
# is the floor every channel includes, so a stable release is offered to
# everyone and a pre-release only to deployments that asked for its channel.
# This script emits the marker explicitly on every entry (including `stable`,
# which the server would default anyway) so the file says what it means.
#
# Where the set of versions comes from:
#
#   stable        src/<name>/package.json — the repo is the source of truth. A
#                 release tag that exists in the registry but not in package.json
#                 is NOT listed (reverting a bad release in git must retire it
#                 from the catalog, even though the registry keeps the tag).
#   pre-releases  the tags of ghcr.io/<org>/<name>, via `oras repo tags`. A
#                 pre-release bundle is published from a PULL REQUEST and its
#                 version is never merged into main's package.json, so the
#                 registry is the only place it can be discovered from.
#
# Retention: the newest stable, plus every pre-release strictly newer than it by
# semver precedence (1.3.0 > 1.3.0-rc.10 > 1.3.0-rc.9). An rc is therefore
# retired automatically the moment it graduates — the stable release that
# supersedes it is newer, so it drops out on the next regeneration. To retire an
# rc that will never graduate, list it in retired-versions.json (below), or
# delete that version of the GHCR package. Each version is emitted exactly once
# (the server keeps the first occurrence of a repeated version string and warns
# about the rest).
#
# Retired pre-releases: retired-versions.json at the repository root names
# registry pre-releases that must not be listed even though their tag is still
# in the registry (e.g. one superseded by a newer stable that still outranks it
# by semver, or one published before signing whose digest can no longer be
# signed). It is applied to the registry tags before retention, so a retired
# version is never listed and its bundle manifest is never read. Only
# pre-releases can be retired: a stable entry is retired by reverting
# package.json. The file is checked here and a malformed one fails the build: an
# entry that is not a pre-release, that names the version in an app's own
# package.json, that is repeated, that has no reason, or that names an app with
# no package under src/. An absent file retires nothing.
#
# An app with no released version at all (launching on a pre-release channel)
# has no stable entry: the pre-release in package.json is the floor instead, and
# the catalog lists it plus every registry pre-release newer than it. See
# "Launching on a pre-release channel" in docs/release-channels.md.
#
# Channel names: a pre-release's channel is the alphabetic prefix of its first
# prerelease identifier, lower-cased — `0.11.0-rc.1` → `rc`, `2.0.0-beta.3` →
# `beta`. Every emitted name is asserted against the server's grammar
# (^[a-z][a-z0-9-]{0,31}$) and a violation fails this script: the server DROPS a
# malformed entry rather than defaulting it to stable, so a bad marker must
# never reach catalog.json.
#
# --- Platform floors (try-hola/hola spec 015) --------------------------------
#
# A bundle version whose manifest declares `minHolaVersion` must never reach a
# Hola host that predates floor enforcement: such a host ignores the unknown
# key and would install a version that silently loses a capability it needs.
# Those hosts read only `versions[]`, so a floored version is emitted under a
# separate per-app `gatedVersions[]` (each entry carrying its `minHolaVersion`),
# which only enforcing servers read. `versions[]` never carries a floor.
#
# Where floors come from:
#   - the repo version (package.json) takes the floor in src/manifest.json;
#   - a listed registry pre-release takes the floor its OWN published bundle
#     manifest declares (read from the registry: the `manifest.json` layer of
#     ghcr.io/<org>/<name>:<version>). That is the floor enforcing hosts check
#     at install, and the repo manifest cannot know it: an rc is published from
#     a pull request whose manifest never reaches main (try-hola/apps#247);
#   - a registry pre-release whose own manifest declares no floor but is NEWER
#     than the repo version inherits the repo floor (floors only rise: a newer
#     bundle never needs less of the host);
#   - any other version keeps the floor the previous catalog.json recorded for
#     it under gatedVersions (an older stable's manifest is not in the tree).
#   A listed pre-release's manifest that cannot be fetched or read, or that
#   declares a malformed floor, fails the build: listing it as floor-free would
#   expose it to hosts that cannot run it.
#
# Old-host carry-forward: when the newest stable is gated, versions[] keeps the
# newest floor-free stable entry from the previous catalog.json, so older hosts
# keep installing the last version they can run instead of losing the app.
# An app with no floors emits no `gatedVersions` key at all (byte-identical to
# a pre-floor build).
#
# --- Qualification (try-hola/hola spec 017) ----------------------------------
#
# When qualification/<name>.json exists, the app gets a `qualification` summary
# (display-only: no Hola lifecycle decision reads it; criteria in
# docs/qualification.md). The level published is never higher than the record's
# evidence supports AT THE CURRENT package.json VERSION: a record declared
# `verified` whose qualifying VM run is for an older bundle is published as
# `community`, with `declaredLevel` and an `invalidated` reason, so the badge
# drops the moment a new bundle merges, before anyone re-runs the matrix.
# It also applies bin/validate-qualification.mjs's level rules itself, because
# that validator runs only on pull requests while this runs on every push to
# main (try-hola/apps#257): a `blocking` limitation or a failed case in the
# latest run publishes `experimental`, and a `verified` record with a scenario
# that has not passed publishes `community`, each with `declaredLevel` and an
# `invalidated` reason. Lowering only: a level is never raised.
# `assessed*`/`platform` come from that qualifying run when the level stands,
# else from the latest run. No record → no key (CI's
# bin/validate-qualification.mjs fails first; the generator stays tolerant).
#
# --- Unpublished versions --------------------------------------------------
#
# A package.json version is listed only once `ghcr.io/<org>/<name>:<version>`
# exists in the registry. The catalog is generated on main after the publish
# matrix, but a publish leg can fail before its push (the vulnerability gate, a
# registry error), and a later merge of another app
# regenerates every entry from package.json; listing such a version would send
# every install to a tag that does not exist. So when discovery is on (auto with
# ORAS, or require) and the repo version is not a registry tag, the app keeps
# its entry from the previous catalog.json VERBATIM, or is omitted when it has
# none (a new app whose first publish failed). The registry tag is the one test
# of "published", in this run and every later one: it is what the push writes,
# and the identical-content republish finds it already there. A failure AFTER
# the push (signature, provenance, SBOM/scan attestations) leaves the tag, and
# `:latest` for a release, on the new bundle, so the entry follows the registry;
# hosts refuse that bundle until a re-run signs and attests the same digest
# (docs/publishing-trust.md, "When a publish fails"). Every held app is reported
# on stderr and, when CATALOG_HELD_OUT names a file, written there one line
# each (the file is always written, empty when nothing is held), so CI can
# fail the job after committing. In skip mode nothing is checked.
#
# Env:
#   CATALOG_HELD_OUT        file listing the apps held back (see above)
#   CATALOG_EVIDENCE_BASE   where `evidenceUrl` points (default:
#                           https://github.com/try-hola/apps/blob/main/qualification)
#   CATALOG_PRERELEASES=auto|require|skip   (default: auto)
#     auto     Discover pre-releases when the ORAS CLI is installed; warn loudly
#              and emit a stable-only catalog when it isn't (local runs).
#     require  Discovery is mandatory; a missing ORAS CLI or a failed tag
#              listing is a hard error. CI uses this on main, so a registry
#              hiccup fails the workflow instead of quietly retiring every
#              published pre-release.
#     skip     Never contact the registry; emit stable entries only.
#   In auto and require, a tag listing that fails for any reason other than "this
#   package has never been published" is fatal — a partial listing would silently
#   drop versions from the public index.

ORG=${1:-try-hola}
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(dirname "$SCRIPT_DIR")"
OUTPUT=${2:-"$REPO_ROOT/catalog.json"}
PRERELEASES=${CATALOG_PRERELEASES:-auto}
EVIDENCE_BASE=${CATALOG_EVIDENCE_BASE:-https://github.com/try-hola/apps/blob/main/qualification}

# Mirrors isValidChannelName() in try-hola/hola packages/shared/src/index.ts.
CHANNEL_NAME_RE='^[a-z][a-z0-9-]{0,31}$'
SEMVER_RE='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'
# Mirrors HOLA_VERSION_PATTERN in try-hola/hola packages/shared/src/index.ts.
FLOOR_RE='^v?[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'

die() {
  echo "Error: $1" >&2
  exit 1
}

command -v jq > /dev/null 2>&1 || die "jq is required"

# Resolve the discovery mode once, up front: whether pre-releases are listed is a
# property of the run, never of an individual app.
DISCOVER=true
case "$PRERELEASES" in
  skip)
    DISCOVER=false
    ;;
  auto)
    if ! command -v oras > /dev/null 2>&1; then
      echo "Warning: ORAS CLI not installed — emitting STABLE versions only." >&2
      echo "         Pre-release (channel) entries are read from the registry;" >&2
      echo "         install oras (https://oras.land/docs/installation) or set" >&2
      echo "         CATALOG_PRERELEASES=skip to make a stable-only build explicit." >&2
      DISCOVER=false
    fi
    ;;
  require)
    command -v oras > /dev/null 2>&1 \
      || die "CATALOG_PRERELEASES=require but the ORAS CLI is not installed — refusing to emit a catalog without pre-release discovery"
    ;;
  *)
    die "unknown CATALOG_PRERELEASES='$PRERELEASES' (expected auto, require or skip)"
    ;;
esac

# Print the registry tags of one OCI repository, one per line.
list_registry_tags() { # list_registry_tags <repo-ref>
  local ref=$1 out status
  set +e
  out=$(oras repo tags "$ref" 2>&1)
  status=$?
  set -e
  if [ "$status" -ne 0 ]; then
    # A package that has never been published has no tags — normal for an app
    # added in the same commit that first regenerates the catalog. Anything else
    # (auth, network, registry error) is fatal: an empty listing is
    # indistinguishable from "every pre-release was retired", and acting on it
    # would drop live versions out of the public index.
    if grep -qiE 'not found|name unknown|repository name not known' <<< "$out"; then
      echo "note: $ref has no published tags yet" >&2
      return 0
    fi
    echo "$out" >&2
    die "failed to list tags for $ref (oras exit $status) — refusing to emit a partial catalog"
  fi
  printf '%s\n' "$out"
}

# Print the platform floor a published bundle's OWN manifest declares (empty when
# it declares none). Reads the `manifest.json` layer of <repo-ref>:<version>, the
# file bin/push-oci-package.sh publishes titled by its bare name. Every failure is
# fatal: a listed version whose floor cannot be read must not reach versions[],
# where hosts that predate floor enforcement would install it.
bundle_floor() { # bundle_floor <repo-ref> <version>
  local repo=$1 version=$2 manifest digest bundle_manifest floor_type floor
  manifest="$(oras manifest fetch "$repo:$version")" \
    || die "cannot read the published manifest of $repo:$version — refusing to list it without knowing its platform floor"
  digest="$(jq -r '[.layers[]? | select(.annotations["org.opencontainers.image.title"] == "manifest.json") | .digest] | if length == 1 then .[0] else "" end' <<< "$manifest" 2> /dev/null)" \
    || die "$repo:$version: its OCI manifest is not valid JSON"
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] \
    || die "$repo:$version: the bundle has no single manifest.json layer, so its platform floor cannot be read"
  bundle_manifest="$(oras blob fetch --output - "$repo@$digest")" \
    || die "cannot fetch manifest.json ($digest) of $repo:$version — refusing to list it without knowing its platform floor"
  floor_type="$(jq -r 'if type == "object" then (.minHolaVersion | type) else "not-an-object" end' <<< "$bundle_manifest" 2> /dev/null)" \
    || die "$repo:$version: its bundle manifest.json is not valid JSON"
  [ "$floor_type" != "not-an-object" ] || die "$repo:$version: its bundle manifest.json is not a JSON object"
  [ "$floor_type" = "null" ] || [ "$floor_type" = "string" ] \
    || die "$repo:$version: minHolaVersion in its bundle manifest.json is a $floor_type, not a version string"
  floor="$(jq -r '.minHolaVersion // empty' <<< "$bundle_manifest")"
  if [ -n "$floor" ]; then
    [[ "$floor" =~ $FLOOR_RE ]] \
      || die "$repo:$version: minHolaVersion '$floor' in its bundle manifest.json is not a version (expected [v]major.minor.patch[-prerelease])"
  fi
  printf '%s' "$floor"
}

cd "$REPO_ROOT"

# Retired pre-releases (see "Retired pre-releases" above), as a JSON array of
# { app, version } objects. Every problem is fatal: a silently ignored entry
# would leave a version listed that a maintainer asked to retire.
RETIRED='[]'
RETIRED_FILE="$REPO_ROOT/retired-versions.json"
if [ -f "$RETIRED_FILE" ]; then
  jq -e 'type == "object" and (.retired | type == "array")' "$RETIRED_FILE" > /dev/null 2>&1 \
    || die "retired-versions.json must be a JSON object with a \"retired\" array"
  bad="$(jq -r '.retired | to_entries[]
    | select((.value | type) != "object"
        or (.value.app | type) != "string"
        or (.value.version | type) != "string"
        or ((.value.reason | type) != "string" or (.value.reason | test("\\S") | not)))
    | "retired[\(.key)]"' "$RETIRED_FILE")"
  [ -z "$bad" ] || die "retired-versions.json: $(echo "$bad" | head -n 1) needs a string app, version and non-empty reason"
  while IFS=$'\t' read -r r_app r_version; do
    [[ "$r_version" =~ $SEMVER_RE ]] \
      || die "retired-versions.json: $r_app '$r_version' is not semver (major.minor.patch[-prerelease])"
    [[ "$r_version" == *-* ]] \
      || die "retired-versions.json: $r_app '$r_version' is a release version — only pre-releases are retired here; a release leaves the catalog when package.json moves off it"
  done < <(jq -r '.retired[] | [.app, .version] | @tsv' "$RETIRED_FILE")
  dup="$(jq -r '.retired | group_by([.app, .version])[] | select(length > 1) | "\(.[0].app) \(.[0].version)"' "$RETIRED_FILE" | head -n 1)"
  [ -z "$dup" ] || die "retired-versions.json: $dup is listed more than once"
  RETIRED="$(jq -c '[.retired[] | { app, version }]' "$RETIRED_FILE")"
fi
emitted_names='[]'

# The previous index, for carry-forward (see "Platform floors" above). Read
# before anything is written; absent or unreadable means "no history".
PREVIOUS='{"apps":[]}'
PREVIOUS_APPS='[]'
if [ -f "$OUTPUT" ] && jq -e '.apps | type == "array"' "$OUTPUT" > /dev/null 2>&1; then
  PREVIOUS="$(jq -c '{ apps: [ .apps[] | { id, versions: (.versions // []), gatedVersions: (.gatedVersions // []) } ] }' "$OUTPUT")"
  PREVIOUS_APPS="$(jq -c '.apps' "$OUTPUT")"
fi
held=()

apps=()
for pkg_dir in src/*/; do
  name_dir="$(basename "$pkg_dir")"
  pkg_json="$pkg_dir/package.json"
  manifest="$pkg_dir/src/manifest.json"

  # A publishable package needs package.json + the loose-layer files.
  [ -f "$pkg_json" ] || {
    echo "skip $name_dir: no package.json" >&2
    continue
  }
  [ -f "$pkg_dir/src/compose.yaml" ] || {
    echo "skip $name_dir: no src/compose.yaml" >&2
    continue
  }
  [ -f "$manifest" ] || {
    echo "skip $name_dir: no src/manifest.json" >&2
    continue
  }

  name="$(jq -r '.name // empty' "$pkg_json")"
  [ -n "$name" ] || name="$name_dir"
  version="$(jq -r '.version // empty' "$pkg_json")"
  [ -n "$version" ] || {
    echo "skip $name_dir: no version in package.json" >&2
    continue
  }
  [[ "$version" =~ $SEMVER_RE ]] \
    || die "$name_dir: version '$version' in package.json is not semver (major.minor.patch[-prerelease]); channel resolution needs semver precedence"

  oci_repo="ghcr.io/$ORG/$name"

  # A present but non-string floor (e.g. a bare number) is a declared
  # requirement this builder cannot read: fail, never list it as floor-free
  # (enforcing hosts would refuse it, older hosts would install it).
  floor_type="$(jq -r '.minHolaVersion | type' "$manifest")"
  [ "$floor_type" = "null" ] || [ "$floor_type" = "string" ] \
    || die "$name_dir: minHolaVersion in src/manifest.json is a $floor_type, not a version string (expected [v]major.minor.patch[-prerelease])"
  floor="$(jq -r 'if (.minHolaVersion | type) == "string" then .minHolaVersion else "" end' "$manifest")"
  if [ -n "$floor" ]; then
    [[ "$floor" =~ $FLOOR_RE ]] \
      || die "$name_dir: minHolaVersion '$floor' in src/manifest.json is not a version (expected [v]major.minor.patch[-prerelease]); enforcing hosts would refuse every install"
  fi
  previous_app="$(jq -c --arg id "$name" '[.apps[] | select(.id == $id)][0] // null' <<< "$PREVIOUS")"

  # Pre-release tags live only in the registry (published from a PR, never
  # merged into package.json), so listing them is the only way to see them.
  tags_json='[]'
  if [ "$DISCOVER" = true ]; then
    tags_json="$(list_registry_tags "$oci_repo" \
      | { grep -E "$SEMVER_RE" || true; } \
      | jq -R . | jq -s -c .)"
  fi

  # Retired pre-releases leave the tag set before retention, so they are never
  # listed and their bundle manifests are never read.
  retired_versions="$(jq -c --arg app "$name" '[.[] | select(.app == $app) | .version]' <<< "$RETIRED")"
  jq -e --arg v "$version" 'index($v) == null' <<< "$retired_versions" > /dev/null \
    || die "retired-versions.json: $name '$version' is the version in src/$name_dir/package.json — move package.json off it instead of retiring it"
  tags_json="$(jq -c --argjson retired "$retired_versions" '[.[] | select(. as $t | $retired | index($t) == null)]' <<< "$tags_json")"
  emitted_names="$(jq -c --arg n "$name" '. + [$n]' <<< "$emitted_names")"

  # Never list a version the registry does not hold (see "Unpublished versions").
  if [ "$DISCOVER" = true ] && jq -e --arg v "$version" 'index($v) == null' <<< "$tags_json" > /dev/null; then
    previous_entry="$(jq -c --arg id "$name" '[.[] | select(.id == $id)][0] // null' <<< "$PREVIOUS_APPS")"
    if [ "$previous_entry" != null ]; then
      apps+=("$previous_entry")
      held+=("$name $version is not published at $oci_repo:$version; kept the previous catalog entry")
    else
      held+=("$name $version is not published at $oci_repo:$version; omitted (no previous catalog entry)")
    fi
    continue
  fi

  # Resolve versions[]: the repo's stable, plus every registry pre-release newer
  # than it, newest first, each tagged with its channel. $1 maps a registry
  # pre-release to the floor its own bundle manifest declares (see below).
  resolve_versions() { # resolve_versions <bundle-floors-json>
    jq -n \
      --arg repo_version "$version" \
      --argjson tags "$tags_json" \
      --arg oci_repo "$oci_repo" \
      --arg floor "$floor" \
      --argjson bundle_floors "$1" \
      --argjson previous "$previous_app" '
    def parse:
      capture("^(?<maj>[0-9]+)\\.(?<min>[0-9]+)\\.(?<pat>[0-9]+)(?:-(?<pre>[0-9A-Za-z.-]+))?$");
    # Semver precedence as a comparable jq array. A release outranks any
    # pre-release of the same number (flag 1 > 0); within a pre-release,
    # identifiers compare element-wise — numeric ones numerically and below
    # alphanumeric ones (jq orders numbers before strings), and a shorter
    # identifier list below a longer one sharing its prefix.
    def key:
      parse
      | [ (.maj | tonumber), (.min | tonumber), (.pat | tonumber),
          (if .pre == null then 1 else 0 end),
          (if .pre == null then []
           else (.pre | split(".") | map(if test("^[0-9]+$") then tonumber else . end))
           end) ];
    def is_pre: parse | .pre != null;
    # Channel = the alphabetic prefix of the first prerelease identifier,
    # lower-cased: 0.11.0-rc.1 -> rc, 2.0.0-Beta.3 -> beta. An identifier with no
    # alphabetic prefix (1.0.0-1) yields "", which the caller rejects.
    def channel_of:
      parse | .pre | split(".")[0] | ([scan("^[A-Za-z]+")] | .[0] // "") | ascii_downcase;

    ([$repo_version] + $tags
      | map(select(test("^[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z.-]+)?$")))
      | unique) as $all
    # The repo decides stable. Only when package.json itself holds a pre-release
    # (an rc merged to main) does the newest released registry tag stand in.
    | (if ($repo_version | is_pre | not) then $repo_version
       else ($all | map(select(is_pre | not)) | sort_by(key) | last)
       end) as $stable
    # No release at all (an app launching on a pre-release channel): there is no
    # stable entry to list, and the pre-release in package.json is the floor —
    # it, plus every registry pre-release newer than it. Hola lists such an app
    # with no version and routes its Install to that channel, and only to
    # operators enrolled in pre-releases (try-hola/hola#568).
    | if $stable == null then
        ($all
          | map(select(is_pre))
          | map(select(key >= ($repo_version | key)))
          | sort_by(key) | reverse) as $prereleases
        | { versions: ($prereleases
            | map({ version: ., channel: channel_of, refs: { oci: ($oci_repo + ":" + .) } })) }
      else
        ($all
          | map(select(is_pre))
          | map(select(key > ($stable | key)))
          | sort_by(key) | reverse) as $prereleases
        | { versions: ([$stable] + $prereleases
            | map({ version: .,
                    channel: (if is_pre then channel_of else "stable" end),
                    refs: { oci: ($oci_repo + ":" + .) } })) }
      end
    # Platform floors: attach the floor of each entry, then split listed vs gated.
    | (($previous // {}).gatedVersions // []
        | map(select((.minHolaVersion | type) == "string") | { key: .version, value: .minHolaVersion })
        | from_entries) as $previous_floors
    | .versions
      |= map(. as $e
        | ($bundle_floors[$e.version]
           // (if $floor != "" and (($e.version | key) >= ($repo_version | key)) then $floor
               else $previous_floors[$e.version] end)) as $f
        | if $f == null then $e else $e + { minHolaVersion: $f } end)
    | (.versions | map(select(has("minHolaVersion") | not))) as $listed
    | (.versions | map(select(has("minHolaVersion")))) as $gated
    # Old-host carry-forward: keep the newest floor-free stable the previous
    # index listed when this build has none, so older hosts keep an installable
    # version. Never one that is now gated, never a duplicate.
    | ((($previous // {}).versions // [])
        | map(select(((.channel // "stable") == "stable") and (has("minHolaVersion") | not)
                     and (.version | test("^[0-9]+\\.[0-9]+\\.[0-9]+$"))))
        | map(. as $p | select(($gated | map(.version) | index($p.version)) == null))
        | sort_by(.version | key) | last) as $carried
    | (if ($listed | map(select(.channel == "stable")) | length) == 0
          and ($gated | map(select(.channel == "stable")) | length) > 0
          and $carried != null
       then [$carried] + $listed else $listed end) as $listed
    | { versions: $listed, gatedVersions: $gated }'
  }

  # A registry pre-release is published from a pull request, so its own bundle
  # manifest may declare a floor the repo manifest does not (try-hola/apps#247).
  # Read it for every pre-release this build lists, then resolve again with those
  # floors: retention does not depend on floors, so the listed set is unchanged
  # and only the versions[] / gatedVersions[] split moves. The repo version is
  # skipped — src/manifest.json IS its manifest.
  versions_result="$(resolve_versions '{}')"
  if [ "$DISCOVER" = true ]; then
    bundle_floors='{}'
    while IFS= read -r pre; do
      pre_floor="$(bundle_floor "$oci_repo" "$pre")"
      [ -z "$pre_floor" ] && continue
      bundle_floors="$(jq -c --arg v "$pre" --arg f "$pre_floor" '. + {($v): $f}' <<< "$bundle_floors")"
    done < <(jq -r --arg rv "$version" '(.versions + .gatedVersions)[].version | select(contains("-") and . != $rv)' <<< "$versions_result")
    versions_result="$(resolve_versions "$bundle_floors")"
  fi

  # The server drops a malformed channel (it never defaults it to stable), so a
  # bad marker would silently make the version invisible on every host. Assert
  # the grammar here, where it fails loudly instead.
  while IFS= read -r channel; do
    [[ "$channel" =~ $CHANNEL_NAME_RE ]] \
      || die "$name: derived channel '$channel' does not match the channel grammar $CHANNEL_NAME_RE (a prerelease identifier with no alphabetic prefix?)"
  done < <(jq -r '(.versions + .gatedVersions)[].channel' <<< "$versions_result")

  # Qualification summary (see "Qualification" above).
  qualification='null'
  qual_file="qualification/$name_dir.json"
  if [ -f "$qual_file" ]; then
    qualification="$(jq -c \
      --arg version "$version" \
      --arg evidence "$EVIDENCE_BASE/$name_dir.json" '
      def cases: ["anonymous-pull","image-pins","install","ingress","auth","initialization",
        "persistence-restart","upgrade","uninstall-reinstall","backup","restore","privileges",
        "resources","architecture","documentation"];
      # Latest by date; on a tie the later entry (runs are append-only).
      def latest: to_entries | sort_by(.value.date, .key) | last | .value;
      def qualifying: . as $r
        # A named Hola release, as bin/validate-qualification.mjs HOLA_RELEASE_RE.
        | ($r.environment.kind == "vm") and ($r.bundleDigest != null)
          and (($r.platform.release // "") | test("^(?:[a-z]+-)?v?[0-9]+\\.[0-9]+\\.[0-9]+(?:-[0-9A-Za-z.-]+)?$"))
          and ($r.os != null) and ($r.arch != null)
          and all(cases[]; ($r.cases[.].status // "") as $s | $s == "pass" or $s == "not-applicable");
      (.runs | map(select(qualifying))) as $qualifying
      | ($qualifying | map(select(.bundleVersion == $version))) as $current
      # The level rules of bin/validate-qualification.mjs, applied here too: that
      # validator runs only on pull requests, this on every push to main.
      | ([.limitations[]? | select(.severity == "blocking") | .id]) as $blocking
      | (if (.runs | length) > 0 then (.runs | latest) else null end) as $latest
      | ($latest != null and any(cases[]; ($latest.cases[.].status // "") == "fail")) as $latest_failed
      | ([.scenarios[]? | select(.status != "pass") | .id]) as $unpassed
      | (if .level != "experimental" and ($blocking | length) > 0 then
           { level: "experimental", declaredLevel: .level, run: $latest,
             invalidated: "Declared \(.level), but it lists a blocking limitation (\($blocking | join(", ")))" }
         elif .level != "experimental" and $latest_failed then
           { level: "experimental", declaredLevel: .level, run: $latest,
             invalidated: "Declared \(.level), but the latest run (\($latest.id)) has a failed case" }
         elif .level == "verified" and ($unpassed | length) > 0 then
           { level: "community", declaredLevel: "verified", run: $latest,
             invalidated: "Declared verified, but scenario\(if ($unpassed | length) > 1 then "s" else "" end) \($unpassed | join(", ")) \(if ($unpassed | length) > 1 then "have" else "has" end) not passed" }
         elif .level == "verified" and ($current | length) > 0 then
           { level: "verified", run: ($current | latest) }
         elif .level == "verified" then
           { level: "community", declaredLevel: "verified", run: (.runs | latest),
             invalidated: (if ($qualifying | length) > 0
               then "Verified at \($qualifying | latest | .bundleVersion); bundle \($version) has not been qualified"
               else "Declared verified without a qualifying run; bundle \($version) has not been qualified" end) }
         else { level: .level, run: (.runs | latest) } end) as $pick
      | { level: $pick.level }
        + (if $pick.declaredLevel then { declaredLevel: $pick.declaredLevel } else {} end)
        + { criteriaVersion: .criteriaVersion }
        + (if $pick.run then {
             assessedVersion: $pick.run.bundleVersion,
             assessedAt: $pick.run.date,
             assessedBy: $pick.run.environment.kind,
             platform: $pick.run.platform.release
           } else {} end)
        + { limitations: [ .limitations[] | { summary, severity, issues } ],
            evidenceUrl: $evidence }
        + (if $pick.invalidated then { invalidated: $pick.invalidated } else {} end)
      ' "$qual_file")" || die "$name_dir: could not read $qual_file"
  fi

  # Prefer manifest metadata; fall back to package.json / sensible defaults.
  # mapApp() on the server defaults missing fields, but we emit them explicitly.
  app_json="$(jq -n \
    --arg id "$name" \
    --arg name "$(jq -r '.title // .name // empty' "$manifest")" \
    --arg desc "$(jq -r '.description // empty' "$manifest")" \
    --arg pkgdesc "$(jq -r '.description // empty' "$pkg_json")" \
    --arg icon "$(jq -r '.icon // empty' "$manifest")" \
    --arg category "$(jq -r '.category // empty' "$manifest")" \
    --argjson tags "$(jq -c '(.tags // [])' "$manifest")" \
    --argjson versions "$(jq -c '.versions' <<< "$versions_result")" \
    --argjson gated "$(jq -c '.gatedVersions' <<< "$versions_result")" \
    --argjson qualification "$qualification" \
    '{
      id: $id,
      name: (if $name != "" then $name else $id end),
      description: (if $desc != "" then $desc else $pkgdesc end),
      icon: (if $icon != "" then $icon else "📦" end),
      category: (if $category != "" then $category else "apps" end),
      tags: $tags,
      versions: $versions
    } + (if $qualification != null then { qualification: $qualification } else {} end)
      + (if ($gated | length) > 0 then { gatedVersions: $gated } else {} end)')"
  apps+=("$app_json")
done

# An entry for an app this build did not emit retires nothing; fail rather than
# leave a stale or misspelled entry that looks like it is doing its job.
unknown="$(jq -r --argjson names "$emitted_names" '[.[] | select(.app as $a | $names | index($a) == null) | .app] | unique | join(", ")' <<< "$RETIRED")"
[ -z "$unknown" ] || die "retired-versions.json names no catalog app: $unknown (no publishable package under src/)"

if [ "${#apps[@]}" -eq 0 ]; then
  printf '{\n  "apps": []\n}\n' > "$OUTPUT"
else
  printf '%s\n' "${apps[@]}" | jq -s '{ apps: . }' > "$OUTPUT"
fi

if [ -n "${CATALOG_HELD_OUT:-}" ]; then
  : > "$CATALOG_HELD_OUT"
  if [ "${#held[@]}" -gt 0 ]; then printf '%s\n' "${held[@]}" > "$CATALOG_HELD_OUT"; fi
fi
for line in ${held[@]+"${held[@]}"}; do echo "held: $line" >&2; done

echo "Wrote $OUTPUT (${#apps[@]} app(s))"
