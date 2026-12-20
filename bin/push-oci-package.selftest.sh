#!/usr/bin/env bash
# Selftest for bin/push-oci-package.sh immutability (try-hola/hola spec 013,
# contracts/publish-script.md). Hermetic: a stub `oras` stands in for the registry.
# Run: bash bin/push-oci-package.selftest.sh
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
pass=0
fail=0
ok() {
  pass=$((pass + 1))
  echo "PASS $1"
}
ko() {
  fail=$((fail + 1))
  echo "FAIL $1"
  [ -n "${2:-}" ] && printf '%s\n' "$2" | sed 's/^/    /'
}

# A minimal repo with one package, so the script's own git/version logic runs as-is.
mk_repo() { # mk_repo <version>
  rm -rf "$T/repo"
  mkdir -p "$T/repo/bin" "$T/repo/src/demo/src"
  cp "$REPO_ROOT/bin/push-oci-package.sh" "$T/repo/bin/"
  printf '{"name":"demo","version":"%s"}\n' "$1" > "$T/repo/src/demo/package.json"
  printf 'services:\n  demo:\n    image: x\n' > "$T/repo/src/demo/src/compose.yaml"
  printf '{"id":"demo"}\n' > "$T/repo/src/demo/src/manifest.json"
  (cd "$T/repo" && git init -q && git add . && git -c user.name=t -c user.email=t@t commit -qm init)
}

# Stub oras. The local "build" digest is a hash of the files; the remote state comes
# from $STUB/remote: empty file = not found, "ERR" = registry error, else a digest,
# with the remote layer set in $STUB/remote-layers.
mkdir -p "$T/bin" "$T/stub"
cat > "$T/bin/oras" << 'ORAS'
#!/usr/bin/env bash
STUB="${STUB:?}"
echo "oras $*" >> "$STUB/calls"
layout_digest() { echo "sha256:$(cat "$1/files" | sha256sum | cut -c1-64)"; }
case "$1" in
  push)
    shift; dir=""; files=()
    while [ $# -gt 0 ]; do
      case "$1" in
        --oci-layout) dir="${2%%:*}"; shift 2 ;;
        --annotation) shift 2 ;;
        --disable-path-validation) shift ;;
        *) files+=("${1%%:*}"); shift ;;
      esac
    done
    [ -n "$dir" ] || { echo "stub: remote push is not allowed" >&2; exit 9; }
    for f in "${files[@]}"; do printf '%s %s\n' "$f" "sha256:$(sha256sum "$f" | cut -c1-64)"; done | sort > "$dir/files"
    ;;
  resolve)
    if [ "$2" = "--oci-layout" ]; then layout_digest "${3%%:*}"; exit 0; fi
    r="$(cat "$STUB/remote")"
    if [ -z "$r" ]; then echo "Error: $2: not found" >&2; exit 1; fi
    if [ "$r" = ERR ]; then echo "Error: unauthorized: authentication required" >&2; exit 1; fi
    echo "$r"
    ;;
  manifest)
    # manifest fetch [--oci-layout dir:tag | ref]
    if [ "$3" = "--oci-layout" ]; then src="${4%%:*}/files"; else src="$STUB/remote-layers"; fi
    # $STUB/remote-manifest, when present, is served verbatim; "ERR" fails the fetch.
    if [ "$3" != "--oci-layout" ] && [ -f "$STUB/remote-manifest" ]; then
      if [ "$(cat "$STUB/remote-manifest")" = ERR ]; then echo "Error: unauthorized" >&2; exit 1; fi
      cat "$STUB/remote-manifest"; exit 0
    fi
    jq -Rn '{layers: [inputs | split(" ") | {annotations: {"org.opencontainers.image.title": .[0]}, digest: .[1]}]}' < "$src"
    ;;
  cp) ;;
  tag) ;;
  *) echo "stub: unexpected oras $*" >&2; exit 9 ;;
esac
ORAS
chmod +x "$T/bin/oras"

run() { # run <version> [moving-tag]; sets OUT, RC
  : > "$T/stub/calls"
  rm -f "$T/stub/gh_output"
  OUT="$(cd "$T/repo" && PATH="$T/bin:$PATH" STUB="$T/stub" GITHUB_OUTPUT="$T/stub/gh_output" bash bin/push-oci-package.sh demo ghcr.io/acme apps "${2:-latest}" 2>&1)"
  RC=$?
}
local_digest() { # digest the stub computes for the current package files
  (cd "$T/repo/src/demo/src" && for f in compose.yaml manifest.json; do printf '%s %s\n' "$f" "sha256:$(sha256sum "$f" | cut -c1-64)"; done | sort) > "$T/stub/local-files"
  echo "sha256:$(sha256sum < "$T/stub/local-files" | cut -c1-64)"
}

# 1. Not published: copied up, :latest moved for a release version, digest reported.
mk_repo 1.2.3
: > "$T/stub/remote"
run 1.2.3
D="$(local_digest)"
if [ $RC -eq 0 ] && grep -q "^oras cp --from-oci-layout .* ghcr.io/acme/demo:1.2.3$" "$T/stub/calls" && grep -q "^oras tag ghcr.io/acme/demo:1.2.3 latest$" "$T/stub/calls" \
  && grep -qx "DIGEST=$D" <<< "$OUT" && grep -qx "digest=$D" "$T/stub/gh_output"; then
  ok "absent -> published, :latest moved, digest reported"
else ko "absent -> published" "$OUT"; fi

# 2. Pre-release never moves :latest, whatever moving-tag says.
mk_repo 1.3.0-rc.1
: > "$T/stub/remote"
run 1.3.0-rc.1 latest
if [ $RC -eq 0 ] && grep -q "^oras cp " "$T/stub/calls" && ! grep -q "^oras tag" "$T/stub/calls"; then
  ok "pre-release -> :latest untouched"
else ko "pre-release" "$OUT"; fi

# 3. moving-tag none publishes the version only.
mk_repo 1.2.3
: > "$T/stub/remote"
run 1.2.3 none
if [ $RC -eq 0 ] && ! grep -q "^oras tag" "$T/stub/calls"; then ok "moving-tag none -> version only"; else ko "moving-tag none" "$OUT"; fi

# 4. Identical digest already published: nothing pushed or retagged, digest reported.
mk_repo 1.2.3
D="$(local_digest)"
echo "$D" > "$T/stub/remote"
run 1.2.3
if [ $RC -eq 0 ] && ! grep -qE "^oras (cp|tag)" "$T/stub/calls" && grep -q "identical bytes already published" <<< "$OUT" && grep -qx "DIGEST=$D" <<< "$OUT"; then
  ok "identical digest -> no-op"
else ko "identical digest" "$OUT"; fi

# 5. Same files, different manifest encoding: no push, the PUBLISHED digest is reported.
mk_repo 1.2.3
local_digest > /dev/null
P="sha256:$(printf 'older-oras' | sha256sum | cut -c1-64)"
echo "$P" > "$T/stub/remote"
cp "$T/stub/local-files" "$T/stub/remote-layers"
run 1.2.3
if [ $RC -eq 0 ] && ! grep -qE "^oras (cp|tag)" "$T/stub/calls" && grep -qx "DIGEST=$P" <<< "$OUT" && grep -qx "digest=$P" "$T/stub/gh_output"; then
  ok "same files, other encoding -> no-op, published digest"
else ko "same files, other encoding" "$OUT"; fi

# 6. Different bytes under an existing version: refused with exit 3, nothing pushed.
mk_repo 1.2.3
local_digest > /dev/null
P="sha256:$(printf 'other' | sha256sum | cut -c1-64)"
echo "$P" > "$T/stub/remote"
printf 'compose.yaml sha256:%s\nmanifest.json sha256:%s\n' "$(printf a | sha256sum | cut -c1-64)" "$(printf b | sha256sum | cut -c1-64)" > "$T/stub/remote-layers"
run 1.2.3
if [ $RC -eq 3 ] && grep -q "IMMUTABLE_VERSION: ghcr.io/acme/demo:1.2.3 is already published at $P" <<< "$OUT" && ! grep -qE "^oras (cp|tag)" "$T/stub/calls" && [ ! -s "$T/stub/gh_output" ]; then
  ok "different bytes -> IMMUTABLE_VERSION (exit 3)"
else ko "different bytes (rc=$RC)" "$OUT"; fi

# 7. Registry error (not a not-found): refused with exit 4, nothing pushed.
mk_repo 1.2.3
echo ERR > "$T/stub/remote"
run 1.2.3
if [ $RC -eq 4 ] && grep -q "cannot determine whether ghcr.io/acme/demo:1.2.3 exists" <<< "$OUT" && ! grep -qE "^oras (cp|tag)" "$T/stub/calls"; then
  ok "registry error -> exit 4"
else ko "registry error (rc=$RC)" "$OUT"; fi

# 8. The registry is never pushed to directly (only the local layout is built, then copied).
mk_repo 1.2.3
: > "$T/stub/remote"
run 1.2.3
if ! grep -E "^oras push" "$T/stub/calls" | grep -vq -- "--oci-layout"; then ok "no direct registry push"; else ko "direct registry push" "$(cat "$T/stub/calls")"; fi

# 9. The published manifest cannot be read (digest differs): "cannot tell" (exit 4),
#    never "identical files" — two unreadable manifests must not compare equal.
mk_repo 1.2.3
local_digest > /dev/null
P="sha256:$(printf 'other' | sha256sum | cut -c1-64)"
echo "$P" > "$T/stub/remote"
echo ERR > "$T/stub/remote-manifest"
run 1.2.3
rm -f "$T/stub/remote-manifest"
if [ $RC -eq 4 ] && ! grep -qE "^oras (cp|tag)" "$T/stub/calls" && [ ! -s "$T/stub/gh_output" ]; then
  ok "unreadable published manifest -> exit 4, nothing signed"
else ko "unreadable published manifest (rc=$RC)" "$OUT"; fi

# 10. A layer TITLE crafted to spell out the local file list is not "identical files".
mk_repo 1.2.3
local_digest > /dev/null
P="sha256:$(printf 'forged' | sha256sum | cut -c1-64)"
echo "$P" > "$T/stub/remote"
first="$(head -1 "$T/stub/local-files")"
second="$(sed -n 2p "$T/stub/local-files")"
jq -n --arg t "$first"$'\n'"${second%% *}" --arg d "${second#* }" '{layers: [{annotations: {"org.opencontainers.image.title": $t}, digest: $d}]}' > "$T/stub/remote-manifest"
run 1.2.3
rm -f "$T/stub/remote-manifest"
if [ $RC -eq 3 ] && grep -q "IMMUTABLE_VERSION" <<< "$OUT" && [ ! -s "$T/stub/gh_output" ]; then
  ok "forged layer title -> IMMUTABLE_VERSION (exit 3)"
else ko "forged layer title (rc=$RC)" "$OUT"; fi

echo "push-oci-package selftest: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
