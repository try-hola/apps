#!/usr/bin/env bash
# The one pinned scanner (try-hola/hola spec 023, research R1/R2): Trivy from a
# release tarball checked against a pinned SHA-256, and one vulnerability-database
# snapshot per run, addressed by digest.
#
#   bin/lib/trivy.sh install <dir>       # downloads, verifies, prints <dir>/trivy
#   bin/lib/trivy.sh db <cache-dir>      # resolves and downloads the DB once, writes <cache-dir>/snapshot.json
#   bin/lib/trivy.sh verify-pins <dir>   # CI: the release's signed checksum file holds the pinned SHA-256 values
#
# TRIVY_BIN overrides the binary `db` runs (default: trivy on PATH); COSIGN_BIN the
# cosign `verify-pins` runs.
set -euo pipefail

# No call home from the scanner (version check or usage telemetry).
export TRIVY_SKIP_VERSION_CHECK=true TRIVY_DISABLE_TELEMETRY=true

TRIVY_VERSION=0.70.0
# trivy_0.70.0_checksums.txt of the v0.70.0 release.
SHA_AMD64=8b4376d5d6befe5c24d503f10ff136d9e0c49f9127a4279fd110b727929a5aa9
SHA_ARM64=2f6bb988b553a1bbac6bdd1ce890f5e412439564e17522b88a4541b4f364fc8d

DB_REPOSITORY=mirror.gcr.io/aquasec/trivy-db
DB_TAG=2
JAVA_DB_REPOSITORY=mirror.gcr.io/aquasec/trivy-java-db
JAVA_DB_TAG=1

die() {
  echo "trivy.sh: $1" >&2
  exit 2
}

install_trivy() {
  local dir="$1" arch sha tarball url
  case "$(uname -m)" in
    x86_64 | amd64) arch=Linux-64bit sha=$SHA_AMD64 ;;
    aarch64 | arm64) arch=Linux-ARM64 sha=$SHA_ARM64 ;;
    *) die "unsupported architecture $(uname -m)" ;;
  esac
  mkdir -p "$dir"
  tarball="$dir/trivy.tar.gz"
  url="https://github.com/aquasecurity/trivy/releases/download/v${TRIVY_VERSION}/trivy_${TRIVY_VERSION}_${arch}.tar.gz"
  curl -fsSL --retry 3 -o "$tarball" "$url" || die "could not download $url"
  if ! echo "$sha  $tarball" | sha256sum -c - > /dev/null 2>&1; then
    rm -f "$tarball"
    die "checksum mismatch for $url (expected $sha)"
  fi
  tar -xzf "$tarball" -C "$dir" trivy
  rm -f "$tarball"
  echo "$dir/trivy"
}

# Verify the publisher's signature on the release checksum file, then require the
# two pinned values to be in it: the pins were not copied from a tampered list.
verify_pins() {
  local dir="$1" base checksums
  base="https://github.com/aquasecurity/trivy/releases/download/v${TRIVY_VERSION}"
  checksums="trivy_${TRIVY_VERSION}_checksums.txt"
  mkdir -p "$dir"
  curl -fsSL --retry 3 -o "$dir/$checksums" "$base/$checksums" || die "could not download $checksums"
  curl -fsSL --retry 3 -o "$dir/$checksums.sigstore.json" "$base/$checksums.sigstore.json" \
    || die "could not download the signature of $checksums"
  "${COSIGN_BIN:-cosign}" verify-blob --bundle "$dir/$checksums.sigstore.json" \
    --certificate-identity "https://github.com/aquasecurity/trivy/.github/workflows/reusable-release.yaml@refs/tags/v${TRIVY_VERSION}" \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com \
    "$dir/$checksums" || die "the signature of $checksums does not verify"
  grep -qxF "$SHA_AMD64  trivy_${TRIVY_VERSION}_Linux-64bit.tar.gz" "$dir/$checksums" || die "the amd64 pin is not in $checksums"
  grep -qxF "$SHA_ARM64  trivy_${TRIVY_VERSION}_Linux-ARM64.tar.gz" "$dir/$checksums" || die "the arm64 pin is not in $checksums"
  echo "the pinned checksums are in the signed $checksums"
}

# The digest a tag points at right now.
resolve_digest() {
  local repository="$1" tag="$2" host path digest
  host="${repository%%/*}" path="${repository#*/}"
  digest="$(curl -fsSIL --retry 3 \
    -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json' \
    "https://$host/v2/$path/manifests/$tag" | tr -d '\r' \
    | awk -F': ' 'tolower($1) == "docker-content-digest" { d = $2 } END { print d }')" || die "could not resolve $repository:$tag"
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || die "could not resolve $repository:$tag to a digest"
  echo "$digest"
}

download_db() {
  local cache="$1" digest java_digest ref java_ref updated
  mkdir -p "$cache"
  digest="$(resolve_digest "$DB_REPOSITORY" "$DB_TAG")"
  java_digest="$(resolve_digest "$JAVA_DB_REPOSITORY" "$JAVA_DB_TAG")"
  ref="$DB_REPOSITORY@$digest"
  # The Java index is fetched only if a scan meets a JAR, from this same digest.
  java_ref="$JAVA_DB_REPOSITORY@$java_digest"
  "${TRIVY_BIN:-trivy}" image --skip-version-check --cache-dir "$cache" --download-db-only \
    --db-repository "$ref" > /dev/null || die "could not download the vulnerability database $ref"
  updated="$(jq -r '.UpdatedAt // empty' "$cache/db/metadata.json")" || updated=
  [ -n "$updated" ] || die "the downloaded database has no UpdatedAt"
  # RFC 3339 to the second.
  updated="$(date -u -d "$updated" +%Y-%m-%dT%H:%M:%SZ)"
  jq -n --arg ref "$ref" --arg at "$updated" --arg java "$java_ref" \
    '{db: {ref: $ref, updatedAt: $at}, javaDb: {ref: $java}}' > "$cache/snapshot.json"
  cat "$cache/snapshot.json"
}

case "${1:-}" in
  install) install_trivy "${2:?usage: trivy.sh install <dir>}" ;;
  db) download_db "${2:?usage: trivy.sh db <cache-dir>}" ;;
  verify-pins) verify_pins "${2:?usage: trivy.sh verify-pins <dir>}" ;;
  *) die "usage: trivy.sh install <dir> | db <cache-dir> | verify-pins <dir>" ;;
esac
