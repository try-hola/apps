#!/usr/bin/env bash
set -euo pipefail

# Publish a Hola app package to an OCI registry as LOOSE FILE LAYERS.
#
# Each top-level file under src/<package>/src/ (compose.yaml, manifest.json,
# icon, …) is pushed as its own OCI layer, titled by its bare filename. A
# consumer therefore gets the files directly with `oras pull -o <dir>` — no
# tarball to unpack. This matches what the Hola server's bundle reader expects
# (compose.yaml + manifest.json at the bundle root).
#
# Usage:
#   ./bin/push-oci-package.sh <package-name> <registry-path> [repository] [moving-tag]
# Example:
#   ./bin/push-oci-package.sh gitea ghcr.io/try-hola apps latest
#
# Arguments:
#   package-name   Directory under src/ to publish (src/<package-name>/).
#   registry-path  Registry + namespace the package is pushed under, without the
#                  package name — e.g. `ghcr.io/try-hola` publishes
#                  `ghcr.io/try-hola/<package-name>`. Required.
#   repository     GitHub repository name, used only for the
#                  org.opencontainers.image.source annotation. Optional; when
#                  empty the annotation is omitted.
#   moving-tag     `latest` (default) or `none`. See "Tags" below.
#
# Tags:
#   The immutable `:<version>` tag (version from src/<package>/package.json) is
#   ALWAYS pushed. The moving `:latest` tag is pushed IN ADDITION when
#   moving-tag=latest AND <version> is a release version.
#
#   A PRE-RELEASE version (semver: the version contains a `-`, e.g.
#   `0.11.0-rc.1`) NEVER moves `:latest`, whatever moving-tag says. `:latest` is
#   what an unpinned `oras pull` resolves to, so moving it to an rc would make a
#   pre-release the default bundle for every install. Release channels
#   (try-hola/hola ADR 0005) express "this rc exists" through a catalog.json
#   `versions[]` entry with a `channel` marker instead — see
#   docs/release-channels.md. Mirrors the guard in try-hola/hola's
#   cli-release.yml.
#
#   Pass `none` to publish only `:<version>` (CI uses it for pull-request
#   publishes, so a PR can never move a moving tag even by accident).
#
#   `:latest` is applied on EVERY successful run under those conditions, not
#   only after a fresh copy: when `:<version>` is already published with this
#   content, `:latest` is still pointed at it. Otherwise a run whose copy landed
#   but reported an error, re-run, would find identical bytes and leave
#   `:latest` on the previous version for good. On that path the tag is applied
#   idempotently: nothing is written when `:latest` already resolves to the
#   published digest, and `:latest` is left alone when it holds a NEWER release
#   version (its org.opencontainers.image.version annotation), so re-running an
#   old run can never move it backwards.
#
# Immutability (try-hola/hola spec 013, docs/publishing-trust.md):
#   A published `:<version>` NEVER changes bytes. The bundle is first built into a
#   local OCI layout, then compared with what the registry already holds:
#     - not published yet        -> copied up as built (exit 0)
#     - same manifest digest     -> nothing pushed (exit 0)
#     - same files, other digest -> nothing pushed (an older oras encoded the same
#                                   layers differently); the PUBLISHED digest is the
#                                   one reported, so it is what gets signed (exit 0)
#     - different files          -> IMMUTABLE_VERSION refusal: bump the version (exit 3)
#     - registry error           -> cannot tell, refuse (exit 4); also when the
#                                   published manifest cannot be read, or when
#                                   `:latest` cannot be read on a republish
#   `:<version>` itself is never rewritten; in every exit-0 case `:latest` is then
#   handled as described under "Tags".
#   On success it prints `DIGEST=<digest>` and, under GitHub Actions, writes
#   `digest=<digest>` to $GITHUB_OUTPUT so the workflow can sign exactly that digest.

if [ $# -lt 2 ]; then
  echo "Usage: $0 <package-name> <registry-path> [repository] [moving-tag]" >&2
  echo "Example: $0 gitea ghcr.io/try-hola apps latest" >&2
  exit 1
fi

PACKAGE_NAME=$1
REGISTRY_PATH=$2
REPOSITORY=${3:-}
MOVING_TAG=${4:-latest}

die() {
  echo "Error: $1" >&2
  exit 1
}

case "$MOVING_TAG" in
  latest | none) ;;
  *) die "unknown moving tag '$MOVING_TAG' (expected 'latest' or 'none')" ;;
esac

command -v oras > /dev/null 2>&1 || die "ORAS CLI not installed — https://oras.land/docs/installation"
command -v jq > /dev/null 2>&1 || die "jq is required"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(dirname "$SCRIPT_DIR")"
cd "$REPO_ROOT"

PKG_DIR="src/$PACKAGE_NAME"
SRC_DIR="$PKG_DIR/src"
[ -d "$SRC_DIR" ] || die "package '$PACKAGE_NAME' not found ($SRC_DIR missing)"
[ -f "$PKG_DIR/package.json" ] || die "missing $PKG_DIR/package.json"
[ -f "$SRC_DIR/compose.yaml" ] || die "missing $SRC_DIR/compose.yaml (Hola requires compose.yaml)"
[ -f "$SRC_DIR/manifest.json" ] || die "missing $SRC_DIR/manifest.json (Hola requires manifest.json)"

VERSION=$(jq -r .version "$PKG_DIR/package.json")
[ "$VERSION" != "null" ] && [ -n "$VERSION" ] || die "unable to read version from $PKG_DIR/package.json"

GITHUB_ORG=$(echo "$REGISTRY_PATH" | awk -F'/' '{print $2}')

# Reproducibility: oras stamps org.opencontainers.image.created with the wall
# clock unless we set it, so pushing byte-identical content twice produces two
# different manifest digests under the same tag — a re-published tag that looks
# like a real change to anything comparing digests. (ORAS 1.2.3 does NOT honour
# SOURCE_DATE_EPOCH; an explicit --annotation is the only override.) Pin it to
# the commit that last touched the files that actually go into the bundle, so
# the digest is a pure function of the content. An explicit SOURCE_DATE_EPOCH in
# the environment still wins, for callers that want a fixed value.
if [ -n "${SOURCE_DATE_EPOCH:-}" ]; then
  CREATED=$(date -u -d "@$SOURCE_DATE_EPOCH" +%Y-%m-%dT%H:%M:%SZ 2> /dev/null || true)
else
  # Needs full history to be accurate — a shallow clone whose HEAD didn't touch
  # these paths falls back to HEAD, then to the epoch.
  CREATED=$(TZ=UTC git log -1 --format=%cd --date=format-local:%Y-%m-%dT%H:%M:%SZ \
    -- "$SRC_DIR" "$PKG_DIR/package.json" 2> /dev/null || true)
  [ -n "$CREATED" ] || CREATED=$(TZ=UTC git log -1 --format=%cd --date=format-local:%Y-%m-%dT%H:%M:%SZ 2> /dev/null || true)
fi
[ -n "$CREATED" ] || CREATED="1970-01-01T00:00:00Z"

# Base + package.json annotations (substituting ${npm_package_version}). The base
# keys (version, source, created) are set here; we exclude them from the
# package.json pass so oras never sees a duplicate annotation key (it errors on
# duplicates, and package.json templates commonly repeat
# org.opencontainers.image.version).
ANNOTATIONS=(
  --annotation "org.opencontainers.image.version=$VERSION"
  --annotation "org.opencontainers.image.created=$CREATED"
)
if [ -n "$REPOSITORY" ] && [ -n "$GITHUB_ORG" ]; then
  ANNOTATIONS+=(--annotation "org.opencontainers.image.source=https://github.com/$GITHUB_ORG/$REPOSITORY")
fi
if jq -e '.oci.annotations' "$PKG_DIR/package.json" > /dev/null 2>&1; then
  while IFS="=" read -r key value; do
    value=${value//\$\{npm_package_version\}/$VERSION}
    ANNOTATIONS+=(--annotation "$key=$value")
  done < <(jq -r '
    .oci.annotations
    | to_entries[]
    | select(.key != "org.opencontainers.image.version"
             and .key != "org.opencontainers.image.source"
             and .key != "org.opencontainers.image.created")
    | "\(.key)=\(.value)"' "$PKG_DIR/package.json")
fi

# Sensible media type per extension (consumers key off the layer title, but a
# correct media type keeps the artifact self-describing).
media_type() {
  case "$1" in
    *.yaml | *.yml) echo "application/yaml" ;;
    *.json) echo "application/json" ;;
    *.png) echo "image/png" ;;
    *.svg) echo "image/svg+xml" ;;
    *.md) echo "text/markdown" ;;
    *) echo "application/octet-stream" ;;
  esac
}

# Collect top-level files as loose layers, titled by bare filename (cwd = SRC_DIR).
cd "$SRC_DIR"
LAYERS=()
for f in *; do
  [ -f "$f" ] || continue # top-level files only (no build contexts — use prebuilt images)
  LAYERS+=("$f:$(media_type "$f")")
done
[ "${#LAYERS[@]}" -gt 0 ] || die "no files to publish in $SRC_DIR"

echo "Publishing $PACKAGE_NAME v$VERSION to $REGISTRY_PATH/$PACKAGE_NAME"
echo "  layers:  ${LAYERS[*]}"
echo "  created: $CREATED (pinned — identical content republishes to the same digest)"

REF="$REGISTRY_PATH/$PACKAGE_NAME:$VERSION"
LAYOUT="$(mktemp -d)"
trap 'rm -rf "$LAYOUT"' EXIT

# 1) Build the bundle locally (no network): the exact bytes a push would publish.
oras push --oci-layout "$LAYOUT:$VERSION" "${LAYERS[@]}" "${ANNOTATIONS[@]}" --disable-path-validation > /dev/null
LOCAL_DIGEST="$(oras resolve --oci-layout "$LAYOUT:$VERSION")"
[[ "$LOCAL_DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] || die "could not resolve the locally built bundle ($LOCAL_DIGEST)"

# The published files as ONE canonical JSON line: the sorted [title, layer digest]
# pairs (encoding-independent). JSON, not "title digest" text lines, so no title can
# forge another entry; fails (non-zero) when the manifest cannot be read or has no
# layers, so two unreadable manifests can never compare equal.
layer_set() { # layer_set <oras manifest fetch args...>
  local manifest
  manifest="$(oras manifest fetch "$@")" || return 1
  jq -ce '[.layers[] | [.annotations["org.opencontainers.image.title"], .digest]] | sort | select(length > 0)' <<< "$manifest"
}

# 2) What does the registry hold under this version?
set +e
REMOTE_OUT="$(oras resolve "$REF" 2>&1)"
REMOTE_RC=$?
set -e
PUBLISHED=""
if [ "$REMOTE_RC" -eq 0 ] && [[ "$REMOTE_OUT" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  PUBLISHED="$REMOTE_OUT"
elif printf '%s' "$REMOTE_OUT" | grep -qiE 'not ?found|name unknown|manifest unknown|404'; then
  PUBLISHED=""
else
  echo "Error: cannot determine whether $REF exists: $REMOTE_OUT" >&2
  exit 4
fi

report() { # report <digest>
  echo "DIGEST=$1"
  if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "digest=$1" >> "$GITHUB_OUTPUT"; fi
}

# FRESH=1 when this run copied the bundle up; 0 when the identical content was
# already published (a re-run, a backfill, or a copy that landed but errored).
if [ -z "$PUBLISHED" ]; then
  oras cp --from-oci-layout "$LAYOUT:$VERSION" "$REF" > /dev/null
  DIGEST="$LOCAL_DIGEST"
  FRESH=1
  echo "Published $REF at $DIGEST"
elif [ "$PUBLISHED" = "$LOCAL_DIGEST" ]; then
  DIGEST="$PUBLISHED"
  FRESH=0
  echo "identical bytes already published: $REF at $PUBLISHED (nothing pushed)"
else
  REMOTE_SET="$(layer_set "$REF")" || {
    echo "Error: cannot determine what $REF holds: its manifest could not be read" >&2
    exit 4
  }
  LOCAL_SET="$(layer_set --oci-layout "$LAYOUT:$VERSION")" || die "could not read the locally built bundle's manifest"
  if [ "$REMOTE_SET" != "$LOCAL_SET" ]; then
    echo "IMMUTABLE_VERSION: $REF is already published at $PUBLISHED; this content is $LOCAL_DIGEST. Bump the version." >&2
    exit 3
  fi
  DIGEST="$PUBLISHED"
  FRESH=0
  echo "identical files already published: $REF at $PUBLISHED (manifest encoded differently; nothing pushed)"
fi

# 3) The moving tag. `:latest` moves only for a release version. A pre-release
# (`0.11.0-rc.1`) is offered through a catalog.json `versions[]` entry with a
# `channel` marker, never by becoming the default bundle every unpinned pull
# resolves to.
#
# It is applied on the identical-content paths too: a copy that landed but
# reported an error, re-run, takes the identical path, and stopping there left
# `:latest` on the previous version. There the write is skipped when `:latest`
# already points at this digest, and refused (left alone) when `:latest` holds a
# newer release version, so re-running an old run cannot move it backwards.
LATEST_REF="$REGISTRY_PATH/$PACKAGE_NAME:latest"
is_release() { [[ "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; }
# version_gt A B: A is strictly newer than B (both release versions).
version_gt() { [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | tail -1)" = "$1" ]; }

if [[ "$VERSION" == *-* ]]; then
  echo "Done: $REF (pre-release — :latest left untouched)"
elif [ "$MOVING_TAG" != "latest" ]; then
  echo "Done: $REF (moving-tag=none — :latest left untouched)"
elif [ "$FRESH" = 1 ]; then
  oras tag "$REF" latest > /dev/null
  echo "Done: $REF (+ :latest)"
else
  set +e
  LATEST_OUT="$(oras resolve "$LATEST_REF" 2>&1)"
  LATEST_RC=$?
  set -e
  if [ "$LATEST_RC" -eq 0 ] && [[ "$LATEST_OUT" =~ ^sha256:[0-9a-f]{64}$ ]]; then
    if [ "$LATEST_OUT" = "$DIGEST" ]; then
      echo "Done: $REF (:latest already at $DIGEST — nothing written)"
      report "$DIGEST"
      exit 0
    fi
    LATEST_MANIFEST="$(oras manifest fetch "$LATEST_REF")" || {
      echo "Error: cannot determine what $LATEST_REF holds: its manifest could not be read" >&2
      exit 4
    }
    LATEST_VERSION="$(jq -r '.annotations["org.opencontainers.image.version"] // empty' <<< "$LATEST_MANIFEST" 2> /dev/null || true)"
    if is_release "$LATEST_VERSION" && version_gt "$LATEST_VERSION" "$VERSION"; then
      echo "Done: $REF (:latest holds newer $LATEST_VERSION — left untouched)"
      report "$DIGEST"
      exit 0
    fi
  elif ! printf '%s' "$LATEST_OUT" | grep -qiE 'not ?found|name unknown|manifest unknown|404'; then
    echo "Error: cannot determine whether $LATEST_REF exists: $LATEST_OUT" >&2
    exit 4
  fi
  oras tag "$REF" latest > /dev/null
  echo "Done: $REF (+ :latest, moved to the already-published $DIGEST)"
fi
report "$DIGEST"
