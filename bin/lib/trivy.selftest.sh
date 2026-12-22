#!/usr/bin/env bash
# Self-test for bin/lib/trivy.sh, hermetic (curl and trivy are stubbed): a
# tampered download and an unresolvable database digest both fail.
#
#   bash bin/lib/trivy.selftest.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

mkdir -p "$WORK/bin"
# A curl stub: a tarball that does not match the pinned checksum for downloads;
# for HEAD requests, the digest header only when STUB_DIGEST is set.
cat > "$WORK/bin/curl" << 'STUB'
#!/usr/bin/env bash
out=
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
  [ "${args[$i]}" = "-o" ] && out="${args[$((i + 1))]}"
done
if [ -n "$out" ]; then
  echo "not the released tarball" > "$out"
  exit 0
fi
printf 'HTTP/2 200\r\n'
[ -n "${STUB_DIGEST:-}" ] && printf 'docker-content-digest: %s\r\n' "$STUB_DIGEST"
exit 0
STUB
cat > "$WORK/bin/trivy" << 'STUB'
#!/usr/bin/env bash
echo "$@" >> "$TRIVY_LOG"
cache=
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
  [ "${args[$i]}" = "--cache-dir" ] && cache="${args[$((i + 1))]}"
done
mkdir -p "$cache/db"
echo '{"UpdatedAt":"2026-12-22T19:13:42.899523926Z"}' > "$cache/db/metadata.json"
STUB
chmod +x "$WORK/bin/curl" "$WORK/bin/trivy"
export PATH="$WORK/bin:$PATH" TRIVY_LOG="$WORK/trivy.log"

if bash "$SCRIPT_DIR/trivy.sh" install "$WORK/install" > "$WORK/out" 2>&1; then
  fail "a tarball with another checksum was installed"
fi
grep -q 'checksum mismatch' "$WORK/out" || fail "expected a checksum mismatch message"
[ ! -e "$WORK/install/trivy.tar.gz" ] || fail "the rejected tarball was kept"
[ ! -e "$WORK/install/trivy" ] || fail "a binary was extracted from a rejected tarball"

if bash "$SCRIPT_DIR/trivy.sh" db "$WORK/cache" > "$WORK/out" 2>&1; then
  fail "a database that resolves to no digest was accepted"
fi
grep -q 'could not resolve' "$WORK/out" || fail "expected a resolution failure message"
[ ! -e "$WORK/trivy.log" ] || fail "trivy ran without a resolved digest"

digest="sha256:$(printf 'a%.0s' {1..64})"
STUB_DIGEST="$digest" bash "$SCRIPT_DIR/trivy.sh" db "$WORK/cache" > "$WORK/out" 2>&1 || {
  cat "$WORK/out" >&2
  fail "a resolvable database was rejected"
}
grep -q -- "--db-repository mirror.gcr.io/aquasec/trivy-db@$digest" "$WORK/trivy.log" || fail "the DB was not pinned by digest"
grep -q -- '--skip-version-check' "$WORK/trivy.log" || fail "trivy ran without --skip-version-check"
[ "$(jq -r .db.ref "$WORK/cache/snapshot.json")" = "mirror.gcr.io/aquasec/trivy-db@$digest" ] || fail "snapshot ref"
[ "$(jq -r .db.updatedAt "$WORK/cache/snapshot.json")" = "2026-12-22T19:13:42Z" ] || fail "snapshot time"
[ "$(jq -r .javaDb.ref "$WORK/cache/snapshot.json")" = "mirror.gcr.io/aquasec/trivy-java-db@$digest" ] || fail "java snapshot"

# verify-pins: the signature must verify AND both pinned values must be listed.
cat > "$WORK/bin/cosign" << 'STUB'
#!/usr/bin/env bash
echo "$@" >> "$COSIGN_LOG"
exit "${STUB_COSIGN_STATUS:-0}"
STUB
chmod +x "$WORK/bin/cosign"
cat > "$WORK/bin/curl" << 'STUB'
#!/usr/bin/env bash
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
  [ "${args[$i]}" = "-o" ] && cp "$STUB_CHECKSUMS" "${args[$((i + 1))]}"
done
exit 0
STUB
export COSIGN_LOG="$WORK/cosign.log" STUB_CHECKSUMS="$WORK/checksums"
pin() { grep -o "^$1=[0-9a-f]*" "$SCRIPT_DIR/trivy.sh" | cut -d= -f2; }
printf '%s  trivy_0.70.0_Linux-64bit.tar.gz\n%s  trivy_0.70.0_Linux-ARM64.tar.gz\n' \
  "$(pin SHA_AMD64)" "$(pin SHA_ARM64)" > "$STUB_CHECKSUMS"
bash "$SCRIPT_DIR/trivy.sh" verify-pins "$WORK/pins" > "$WORK/out" 2>&1 || {
  cat "$WORK/out" >&2
  fail "good checksums were refused"
}
grep -q 'verify-blob --bundle .*reusable-release.yaml@refs/tags/v0.70.0' "$COSIGN_LOG" || fail "cosign identity"
if STUB_COSIGN_STATUS=1 bash "$SCRIPT_DIR/trivy.sh" verify-pins "$WORK/pins" > "$WORK/out" 2>&1; then
  fail "a checksum file whose signature does not verify was accepted"
fi
sed -i '1s/^./0/' "$STUB_CHECKSUMS"
if bash "$SCRIPT_DIR/trivy.sh" verify-pins "$WORK/pins" > "$WORK/out" 2>&1; then
  fail "a checksum file without the pinned value was accepted"
fi

echo "trivy selftest: OK"
