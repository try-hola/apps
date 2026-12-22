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
# with the remote layer set in $STUB/remote-layers. `:latest` is separate:
# $STUB/remote-latest (absent or empty = not found, "ERR" = registry error, else a
# digest) and $STUB/remote-latest-manifest (served for `manifest fetch …:latest`;
# "ERR" fails the fetch).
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
    if [[ "$2" == *:latest ]]; then
      r="$(cat "$STUB/remote-latest" 2> /dev/null)"
      if [ -z "$r" ]; then echo "Error: $2: not found" >&2; exit 1; fi
      if [ "$r" = ERR ]; then echo "Error: unauthorized: authentication required" >&2; exit 1; fi
      echo "$r"; exit 0
    fi
    r="$(cat "$STUB/remote")"
    if [ -z "$r" ]; then echo "Error: $2: not found" >&2; exit 1; fi
    if [ "$r" = ERR ]; then echo "Error: unauthorized: authentication required" >&2; exit 1; fi
    echo "$r"
    ;;
  manifest)
    # manifest fetch [--oci-layout dir:tag | ref]
    if [[ "$3" == *:latest ]]; then
      m="$(cat "$STUB/remote-latest-manifest" 2> /dev/null)"
      if [ -z "$m" ] || [ "$m" = ERR ]; then echo "Error: unauthorized" >&2; exit 1; fi
      printf '%s\n' "$m"; exit 0
    fi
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
  rm -f "$T/stub/remote-latest" "$T/stub/remote-latest-manifest"
  [ -n "${LATEST:-}" ] && echo "$LATEST" > "$T/stub/remote-latest"
  [ -n "${LATEST_MANIFEST:-}" ] && echo "$LATEST_MANIFEST" > "$T/stub/remote-latest-manifest"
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

# 4. Identical digest already published (e.g. a re-run after a copy that landed but
#    reported an error): nothing pushed, :latest still moved to it, digest reported.
mk_repo 1.2.3
D="$(local_digest)"
echo "$D" > "$T/stub/remote"
run 1.2.3
if [ $RC -eq 0 ] && ! grep -q "^oras cp" "$T/stub/calls" && grep -q "identical bytes already published" <<< "$OUT" \
  && [ "$(grep -c "^oras tag" "$T/stub/calls")" -eq 1 ] && grep -q "^oras tag ghcr.io/acme/demo:1.2.3 latest$" "$T/stub/calls" \
  && grep -qx "DIGEST=$D" <<< "$OUT" && grep -qx "digest=$D" "$T/stub/gh_output"; then
  ok "identical digest -> nothing pushed, :latest moved, digest reported"
else ko "identical digest" "$OUT"$'\n'"$(cat "$T/stub/calls")"; fi

# 5. Same files, different manifest encoding: no push, :latest moved to the published
#    manifest, the PUBLISHED digest is reported.
mk_repo 1.2.3
local_digest > /dev/null
P="sha256:$(printf 'older-oras' | sha256sum | cut -c1-64)"
echo "$P" > "$T/stub/remote"
cp "$T/stub/local-files" "$T/stub/remote-layers"
run 1.2.3
if [ $RC -eq 0 ] && ! grep -q "^oras cp" "$T/stub/calls" && grep -q "^oras tag ghcr.io/acme/demo:1.2.3 latest$" "$T/stub/calls" \
  && grep -qx "DIGEST=$P" <<< "$OUT" && grep -qx "digest=$P" "$T/stub/gh_output"; then
  ok "same files, other encoding -> nothing pushed, :latest moved, published digest"
else ko "same files, other encoding" "$OUT"$'\n'"$(cat "$T/stub/calls")"; fi

# 5a. Identical + pre-release: :latest is never moved, digest still reported.
mk_repo 1.3.0-rc.1
D="$(local_digest)"
echo "$D" > "$T/stub/remote"
run 1.3.0-rc.1 latest
if [ $RC -eq 0 ] && ! grep -qE "^oras (cp|tag)" "$T/stub/calls" && ! grep -q ":latest" "$T/stub/calls" && grep -qx "DIGEST=$D" <<< "$OUT"; then
  ok "identical + pre-release -> :latest untouched"
else ko "identical + pre-release" "$OUT"$'\n'"$(cat "$T/stub/calls")"; fi

# 5b. Identical + moving-tag none: :latest is never moved, digest still reported.
mk_repo 1.2.3
D="$(local_digest)"
echo "$D" > "$T/stub/remote"
run 1.2.3 none
if [ $RC -eq 0 ] && ! grep -qE "^oras (cp|tag)" "$T/stub/calls" && ! grep -q ":latest" "$T/stub/calls" && grep -qx "DIGEST=$D" <<< "$OUT"; then
  ok "identical + moving-tag none -> :latest untouched"
else ko "identical + moving-tag none" "$OUT"$'\n'"$(cat "$T/stub/calls")"; fi

# 5c. Identical + :latest already at this digest: nothing written at all.
mk_repo 1.2.3
D="$(local_digest)"
echo "$D" > "$T/stub/remote"
LATEST="$D" run 1.2.3
if [ $RC -eq 0 ] && ! grep -qE "^oras (cp|tag)" "$T/stub/calls" && grep -q "^oras resolve ghcr.io/acme/demo:latest$" "$T/stub/calls" \
  && grep -qx "DIGEST=$D" <<< "$OUT" && grep -qx "digest=$D" "$T/stub/gh_output"; then
  ok "identical + :latest already at digest -> nothing written"
else ko "identical + :latest already at digest" "$OUT"$'\n'"$(cat "$T/stub/calls")"; fi

# 5d. Identical files (other encoding) + :latest already at the PUBLISHED digest: no write.
mk_repo 1.2.3
local_digest > /dev/null
P="sha256:$(printf 'older-oras' | sha256sum | cut -c1-64)"
echo "$P" > "$T/stub/remote"
cp "$T/stub/local-files" "$T/stub/remote-layers"
LATEST="$P" run 1.2.3
if [ $RC -eq 0 ] && ! grep -qE "^oras (cp|tag)" "$T/stub/calls" && grep -qx "DIGEST=$P" <<< "$OUT"; then
  ok "identical files + :latest already at published digest -> nothing written"
else ko "identical files + :latest already at published digest" "$OUT"$'\n'"$(cat "$T/stub/calls")"; fi

# 5e. Identical + :latest on an OLDER release (the stuck state): moved forward.
mk_repo 1.2.3
D="$(local_digest)"
echo "$D" > "$T/stub/remote"
O="sha256:$(printf 'older-release' | sha256sum | cut -c1-64)"
LATEST="$O" LATEST_MANIFEST='{"annotations":{"org.opencontainers.image.version":"1.1.9"},"layers":[]}' run 1.2.3
if [ $RC -eq 0 ] && grep -q "^oras tag ghcr.io/acme/demo:1.2.3 latest$" "$T/stub/calls" && grep -qx "DIGEST=$D" <<< "$OUT"; then
  ok "identical + :latest on an older release -> moved forward"
else ko "identical + :latest on an older release" "$OUT"$'\n'"$(cat "$T/stub/calls")"; fi

# 5f. Identical + :latest on a NEWER release (re-running an old run): never moved back.
#     1.10.0 vs 1.9.0 also checks the comparison is numeric, not lexical.
mk_repo 1.9.0
D="$(local_digest)"
echo "$D" > "$T/stub/remote"
N="sha256:$(printf 'newer-release' | sha256sum | cut -c1-64)"
LATEST="$N" LATEST_MANIFEST='{"annotations":{"org.opencontainers.image.version":"1.10.0"},"layers":[]}' run 1.9.0
if [ $RC -eq 0 ] && ! grep -qE "^oras (cp|tag)" "$T/stub/calls" && grep -q "newer 1.10.0" <<< "$OUT" && grep -qx "DIGEST=$D" <<< "$OUT"; then
  ok "identical + :latest on a newer release -> left untouched"
else ko "identical + :latest on a newer release" "$OUT"$'\n'"$(cat "$T/stub/calls")"; fi

# 5g. Identical + :latest cannot be read (registry error): exit 4, nothing written or signed.
mk_repo 1.2.3
D="$(local_digest)"
echo "$D" > "$T/stub/remote"
LATEST=ERR run 1.2.3
if [ $RC -eq 4 ] && grep -q "cannot determine whether ghcr.io/acme/demo:latest exists" <<< "$OUT" && ! grep -qE "^oras (cp|tag)" "$T/stub/calls" && [ ! -s "$T/stub/gh_output" ]; then
  ok "identical + unreadable :latest -> exit 4"
else ko "identical + unreadable :latest (rc=$RC)" "$OUT"; fi

# 5h. Identical + :latest at another digest whose manifest cannot be read: exit 4.
mk_repo 1.2.3
D="$(local_digest)"
echo "$D" > "$T/stub/remote"
O="sha256:$(printf 'other-latest' | sha256sum | cut -c1-64)"
LATEST="$O" LATEST_MANIFEST=ERR run 1.2.3
if [ $RC -eq 4 ] && grep -q "cannot determine what ghcr.io/acme/demo:latest holds" <<< "$OUT" && ! grep -qE "^oras (cp|tag)" "$T/stub/calls" && [ ! -s "$T/stub/gh_output" ]; then
  ok "identical + unreadable :latest manifest -> exit 4"
else ko "identical + unreadable :latest manifest (rc=$RC)" "$OUT"; fi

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
