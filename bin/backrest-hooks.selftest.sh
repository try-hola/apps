#!/usr/bin/env bash
# Self-test for Backrest's backup@1 provider scripts (src/backrest): the prepare hook's handling of
# the broker's `exclude` list (try-hola/hola#705, apps#323) and the reconciler that gives every plan
# the `--exclude-file` flag. Needs Docker: everything runs in the bundle's own pinned images (BusyBox
# sh and awk in the Backrest image, yq in the reconciler's), with no network (or, for the end-to-end
# case, a private internal one) and no published port,
# and every container it starts is labelled and removed on exit.
#
#   bash bin/backrest-hooks.selftest.sh
#
# Proves: the exclusion file holds exactly this run's answer (empty when the answer has no `exclude`,
# rewritten every run, never a stale list); every path is matched literally by restic (glob and `$`
# characters escaped); a path restic could not match literally is left out (captured), never widened;
# the real restic in the Backrest image leaves out exactly the listed paths and, with an empty list,
# captures exactly what it captures without the flag; the reconciler adds the flag to every plan once,
# keeps the operator's other flags, and changes nothing on a second pass; and, end to end, a real
# Backrest wired by the real reconciler leaves exactly the listed paths out of a backup.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(dirname "$SCRIPT_DIR")"
COMPOSE="$REPO_ROOT/src/backrest/src/compose.yaml"
WORK="$(mktemp -d)"
RUN="apps-tmp-backrest-st-$(date +%s)-$$"
cleanup() {
  docker ps -aq --filter "label=$RUN" 2> /dev/null | xargs -r docker rm -f > /dev/null 2>&1 || true
  docker network ls -q --filter "label=$RUN" 2> /dev/null | xargs -r docker network rm > /dev/null 2>&1 || true
  # Containers ran as root on bind mounts: hand the files back before deleting them.
  docker run --rm --label "$RUN=1" -v "$WORK:/w" --entrypoint /bin/sh "${BACKREST_IMAGE:-busybox}" -c 'rm -rf /w/*' > /dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

if ! docker version > /dev/null 2>&1; then fail "docker is required (the scripts run in the bundle's own images)"; fi

image_of() { # image_of <service>: the service's pinned image
  awk -v svc="  $1:" '$0 == svc { f = 1; next } f && /^    image: / { print $2; exit }' "$COMPOSE"
}
BACKREST_IMAGE="$(image_of backrest-hooks-init)"
YQ_IMAGE="$(image_of backrest-hola-autowire)"
[ -n "$BACKREST_IMAGE" ] && [ -n "$YQ_IMAGE" ] || fail "cannot read the bundle's images from compose.yaml"

# service_script <service>: the service's `command:` literal block, with Compose's `$$` made `$`.
service_script() {
  awk -v svc="  $1:" '
    $0 == svc { insvc = 1; next }
    insvc && /^  [A-Za-z0-9_-]+:/ { insvc = 0 }
    insvc && /^    command:/ { incmd = 1; next }
    incmd && /^      - \|/ { inblock = 1; next }
    inblock {
      if ($0 ~ /^        / || $0 ~ /^$/) { sub(/^        /, ""); print; next }
      inblock = 0; incmd = 0
    }
  ' "$COMPOSE" | sed 's/\$\$/$/g'
}

# --- install the scripts the way the bundle does: run backrest-hooks-init in its own image -----------
mkdir -p "$WORK/config" "$WORK/stubs" "$WORK/bin"
service_script backrest-hooks-init > "$WORK/bin/hooks-init.sh"
[ -s "$WORK/bin/hooks-init.sh" ] || fail "no script found in backrest-hooks-init's command"

in_backrest() { # in_backrest [docker run args...] -- <sh -c script>
  local args=()
  while [ "$1" != "--" ]; do
    args+=("$1")
    shift
  done
  shift
  docker run --rm --label "$RUN=1" --network none --user 0:0 -v "$WORK/config:/config" -v "$WORK/stubs:/stubs:ro" \
    -v "$WORK/bin:/w:ro" "${args[@]}" --entrypoint /bin/sh "$BACKREST_IMAGE" -c "$1"
}

in_backrest -- 'sh /w/hooks-init.sh' > /dev/null || fail "backrest-hooks-init failed"
for f in backup-prepare.sh backup-exclude.awk backup-exclude.txt; do
  [ -e "$WORK/config/hola/$f" ] || fail "backrest-hooks-init did not write /config/hola/$f"
done
[ ! -s "$WORK/config/hola/backup-exclude.txt" ] || fail "a fresh install's exclusion list is not empty"

# A stand-in for curl: the prepare answer comes from FAKE_PREPARE, the job poll says completed.
cat > "$WORK/stubs/curl" << 'STUB'
#!/bin/sh
for a in "$@"; do last="$a"; done
case "$last" in
  */api/contracts/backup/prepare)
    [ -n "${FAKE_PREPARE_FAIL:-}" ] && exit 22
    printf '%s' "$FAKE_PREPARE" ;;
  */api/contracts/backup/status/*) printf '{"status":"completed"}' ;;
  *) exit 22 ;;
esac
STUB
chmod +x "$WORK/stubs/curl"

LIST="$WORK/config/hola/backup-exclude.txt"
prepare() { # prepare <answer json>: run the hook; its output is kept in $WORK/stdout and $WORK/stderr
  printf '%s' "$1" > "$WORK/bin/answer.json"
  in_backrest -e HOLA_API_URL=http://hola.invalid -e HOLA_CONTRACT_TOKEN=t ${FAKE_PREPARE_FAIL:+-e FAKE_PREPARE_FAIL=1} -- \
    'FAKE_PREPARE="$(cat /w/answer.json)" PATH="/stubs:$PATH" /bin/sh /config/hola/backup-prepare.sh' > "$WORK/stdout" 2> "$WORK/stderr"
}
list_is() { # list_is <expected file content> <what>
  [ "$(cat "$LIST")" = "$1" ] || {
    printf 'got:\n%s\n' "$(cat "$LIST")" >&2
    fail "$2"
  }
}

# --- the list follows the answer, every run -----------------------------------------------------------
prepare '{"apps":[],"participations":[]}' || fail "an answer without exclude failed the hook"
list_is "" "an answer without exclude did not leave an empty list"

prepare '{"jobId":"j1","apps":["a"],"participations":[{"deploymentId":"a","participationId":"default"}],"exclude":["/srv/hola/apps/a/cache","/srv/hola/apps/b/models/hf"]}' \
  || fail "an answer with a job and exclusions failed the hook"
list_is $'/srv/hola/apps/a/cache\n/srv/hola/apps/b/models/hf' "the exclusions were not written as given"
grep -q 'leaving 2 re-creatable path(s) out of this capture' "$WORK/stdout" || fail "the hook did not say how many paths it leaves out"

prepare '{"apps":[],"participations":[],"exclude":[]}' || fail "an empty exclude failed the hook"
list_is "" "an empty exclude did not replace the previous run's list"

prepare '{"apps":[],"participations":[],"exclude":["/srv/x/one"]}' || fail "a hook-free answer with exclusions failed"
list_is "/srv/x/one" "a hook-free answer (no jobId) did not write its exclusions"
prepare '{"apps":[],"participations":[],"exclude":null}' || fail "exclude: null failed the hook"
list_is "" "exclude: null did not clear the list"

# A failed prepare cancels the run (exit 1), so no capture reads the list it leaves.
prepare '{"apps":[],"participations":[],"exclude":["/srv/x/two"]}' || fail "setup run failed"
if FAKE_PREPARE_FAIL=1 prepare '{}'; then fail "an unreachable Hola did not cancel the backup"; fi

# --- literal matching: restic's pattern characters are escaped ----------------------------------------
prepare '{"apps":[],"participations":[],"exclude":["/srv/x/a*b","/srv/x/q?","/srv/x/[ab]","/srv/x/back\\slash","/srv/x/d$HOME","/srv/x/sp ace","\/srv\/x\/esc","/srv/x/qu\"ote","/srv/x/!bang","/srv/x/#hash"]}' \
  || fail "an answer with pattern characters failed the hook"
list_is '/srv/x/a\*b
/srv/x/q\?
/srv/x/\[ab\]
/srv/x/back\\slash
/srv/x/d$$HOME
/srv/x/sp ace
/srv/x/esc
/srv/x/qu"ote
/srv/x/!bang
/srv/x/#hash' "pattern characters were not escaped for a literal match"

# --- a path restic cannot match literally is left out (so captured), never widened ------------------
prepare '{"apps":[],"participations":[],"exclude":["relative/path","/","/a//b","/a/./b","/a/../b","/a/","/a/..","/a/."," /lead","/trail ","/tab\there","/new\nline","/u\u0041","/ok"]}' \
  || fail "an answer with unusable paths failed the hook"
list_is "/ok" "an unusable path was written (or a usable one dropped)"
[ "$(grep -c 'not excluding a path' "$WORK/stderr")" = 13 ] || fail "each unusable path was not reported on stderr"

prepare '{"apps":[],"participations":[],"exclude":["/ok1",5,"/ok2"]}' || fail "a non-string exclude entry failed the hook"
list_is "/ok1" "the list did not stop at a non-string entry"
prepare '{"apps":[{"exclude":["/nested"]}],"participations":[],"note":"exclude"}' || fail "a nested exclude key failed the hook"
list_is "" "an exclude key below the top level was read"
prepare '{"exclude":"/srv/x/not-a-list","apps":[]}' || fail "a non-array exclude failed the hook"
list_is "" "a non-array exclude was read"
prepare '{ "apps" : [ ] , "exclude" : [ "/srv/x/spaced" ] }' || fail "a spaced answer failed the hook"
list_is "/srv/x/spaced" "whitespace around the JSON tokens broke the parse"

# --- the real restic in the Backrest image ------------------------------------------------------------
# One tree, one capture with Hola's list and one with an empty list, compared with a capture without the
# flag at all. Paths are chosen so a glob reading would capture too little: `a*b` must not take `axb`,
# `q?` not `qz`, `[ab]` not `a`, and the symlink `link` must go without its target `kept`.
cat > "$WORK/bin/restic.sh" << 'SCRIPT'
set -e
export RESTIC_PASSWORD=selftest RESTIC_CACHE_DIR=/tmp/cache
R=/srv/hola/apps/app1
for d in cache/sub keep 'a*b' axb 'd$HOME' 'q?' qz '[ab]' a 'sp ace' 'back\slash' kept; do mkdir -p "$R/$d"; echo x > "$R/$d/f"; done
ln -s kept "$R/link"
restic init -q -r /tmp/repo > /dev/null
list() { restic -q -r /tmp/repo ls latest | sort; }
restic -q -r /tmp/repo backup /srv/hola/apps > /dev/null; list > /tmp/none.txt
cp /config/hola/backup-exclude.txt /tmp/excl.txt
: > /config/hola/backup-exclude.txt
restic -q -r /tmp/repo backup /srv/hola/apps --exclude-file=/config/hola/backup-exclude.txt > /dev/null; list > /tmp/empty.txt
cp /tmp/excl.txt /config/hola/backup-exclude.txt
restic -q -r /tmp/repo backup /srv/hola/apps --exclude-file=/config/hola/backup-exclude.txt > /dev/null; list > /tmp/excl-ls.txt
cmp -s /tmp/none.txt /tmp/empty.txt || { echo "EMPTY-LIST-DIFFERS"; diff /tmp/none.txt /tmp/empty.txt; }
echo "--- captured"
cat /tmp/excl-ls.txt
SCRIPT
prepare '{"apps":[],"participations":[],"exclude":["/srv/hola/apps/app1/cache","/srv/hola/apps/app1/a*b","/srv/hola/apps/app1/d$HOME","/srv/hola/apps/app1/q?","/srv/hola/apps/app1/[ab]","/srv/hola/apps/app1/sp ace","/srv/hola/apps/app1/back\\slash","/srv/hola/apps/app1/link"]}' \
  || fail "the restic case's prepare failed"
out="$(in_backrest -- 'sh /w/restic.sh')" || fail "restic run failed"
case "$out" in *EMPTY-LIST-DIFFERS*) fail "an empty exclusion list changed what restic captures" ;; esac
captured="$(printf '%s\n' "$out" | awk 'f; /^--- captured$/ { f = 1 }' | sed -n 's#^/srv/hola/apps/app1/##p')"
want=$'a\na/f\naxb\naxb/f\nkeep\nkeep/f\nkept\nkept/f\nqz\nqz/f'
[ "$captured" = "$want" ] || {
  printf 'captured:\n%s\n' "$captured" >&2
  fail "restic did not leave out exactly the listed paths"
}

# --- the reconciler: every plan gets the flag once, nothing else changes -----------------------------
FLAG=--exclude-file=/config/hola/backup-exclude.txt
service_script backrest-hola-autowire > "$WORK/bin/autowire.sh"
grep -q -- "$FLAG" "$WORK/bin/autowire.sh" || fail "the reconciler does not name the exclusion file"
cat > "$WORK/stubs/wget" << 'STUB'
#!/bin/sh
# Stand-in for BusyBox wget against Backrest's API: GetConfig serves /cfg/in.json, SetConfig records the body.
prev=
for a in "$@"; do
  [ "$prev" = "--post-file" ] && body="$a"
  prev="$a"
done
last="$prev"
case "$last" in
  */GetConfig) cat /cfg/in.json ;;
  */SetConfig) cp "$body" /cfg/out.json && echo '{}' ;;
  *) exit 1 ;;
esac
STUB
cat > "$WORK/stubs/sleep" << 'STUB'
#!/bin/sh
# One pass is enough: stop the reconciler's loop at its first sleep.
kill -TERM "$PPID"
STUB
chmod +x "$WORK/stubs/wget" "$WORK/stubs/sleep"
mkdir -p "$WORK/cfg"

autowire() { # autowire <config json> [env...]: one reconciler pass; prints its output
  local cfg="$1"
  shift
  printf '%s' "$cfg" > "$WORK/cfg/in.json"
  rm -f "$WORK/cfg/out.json"
  docker run --rm --label "$RUN=1" --network none --user 0:0 -v "$WORK/stubs:/stubs:ro" -v "$WORK/bin:/w:ro" -v "$WORK/cfg:/cfg" \
    "$@" --entrypoint /bin/sh "$YQ_IMAGE" -c 'PATH="/stubs:$PATH" /bin/sh /w/autowire.sh; true' 2>&1 || true
}

cfg='{"modno":3,"repos":[{"id":"r1","hooks":[]}],"plans":[{"id":"p1","repo":"r1","paths":["/srv/hola/apps"]},{"id":"p2","repo":"r1","backup_flags":["--one-file-system"]},{"id":"p3","repo":"r1","backup_flags":["'"$FLAG"'"]}]}'
autowire "$cfg" > /dev/null
[ -s "$WORK/cfg/out.json" ] || fail "the reconciler wrote nothing for a config that needs wiring"
jq -e \
  '[.plans[].backup_flags] == [["'"$FLAG"'"], ["--one-file-system", "'"$FLAG"'"], ["'"$FLAG"'"]]
   and .modno == 3 and .plans[0].paths == ["/srv/hola/apps"]
   and ([.repos[0].hooks[].actionCommand.command] == ["/config/hola/backup-prepare.sh", "/config/hola/backup-finalize.sh"])' \
  "$WORK/cfg/out.json" > /dev/null || {
  cat "$WORK/cfg/out.json" >&2
  fail "the reconciler did not add the flag to every plan exactly once (keeping the operator's flags and hooks)"
}
cp "$WORK/cfg/out.json" "$WORK/cfg/wired.json"
autowire "$(cat "$WORK/cfg/wired.json")" > /dev/null
[ ! -e "$WORK/cfg/out.json" ] || fail "the reconciler rewrote a config that was already wired"

autowire '{"modno":1,"repos":[{"id":"r1"}]}' > /dev/null
jq -e '(has("plans") | not) and ([.repos[0].hooks[].actionCommand.command] | length) == 2' "$WORK/cfg/out.json" > /dev/null \
  || fail "a config with no plans was not wired (or grew a plans key)"
cp "$WORK/cfg/out.json" "$WORK/cfg/wired.json"
autowire "$(cat "$WORK/cfg/wired.json")" > /dev/null
[ ! -e "$WORK/cfg/out.json" ] || fail "the reconciler rewrote a wired config that has no plans"

out="$(autowire "$cfg" -e BACKREST_HOLA_AUTOWIRE=false)"
case "$out" in *"$FLAG"*) ;; *) fail "with autowire off, the reconciler does not tell the operator about the exclusion flag" ;; esac
[ ! -e "$WORK/cfg/out.json" ] || fail "with autowire off, the reconciler still wrote Backrest's config"

# --- end to end: Backrest itself, the reconciler against its API, one backup -----------------------
# Proves what the pieces above cannot: that Backrest accepts the flag under the JSON name the
# reconciler writes (`backup_flags`), and that it runs the SNAPSHOT_START hook BEFORE it starts restic,
# so the list the hook writes is the one restic reads. On a private internal network; Hola is the curl
# stand-in, put first on Backrest's PATH so the hook finds it.
cat > "$WORK/stubs/curl-e2e" << 'STUB'
#!/bin/sh
for a in "$@"; do last="$a"; done
case "$last" in
  */api/contracts/backup/prepare) printf '{"apps":[],"participations":[],"exclude":["/srv/hola/apps/app1/cache","/srv/hola/apps/app1/a*b"]}' ;;
  */api/contracts/backup/finalize) printf '{}' ;;
  *) exit 22 ;;
esac
STUB
mkdir -p "$WORK/e2e-stubs" "$WORK/data" "$WORK/repos"
cp "$WORK/stubs/curl-e2e" "$WORK/e2e-stubs/curl"
chmod +x "$WORK/e2e-stubs/curl"
NET="$RUN-net"
docker network create --internal --label "$RUN=1" "$NET" > /dev/null
in_backrest -- 'sh /w/hooks-init.sh' > /dev/null || fail "backrest-hooks-init failed (end to end)"
docker run -d --name "$RUN-backrest" --label "$RUN=1" --network "$NET" --network-alias backrest --user 0:0 \
  -e BACKREST_DATA=/data -e BACKREST_CONFIG=/config/config.json -e XDG_CACHE_HOME=/tmp/cache -e BACKREST_PORT=0.0.0.0:9898 \
  -e HOLA_API_URL=http://hola.invalid -e HOLA_CONTRACT_TOKEN=t -e PATH=/e2e-stubs:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
  -v "$WORK/config:/config" -v "$WORK/data:/data" -v "$WORK/repos:/repos" -v "$WORK/e2e-stubs:/e2e-stubs:ro" \
  "$BACKREST_IMAGE" > /dev/null
br() { docker exec "$RUN-backrest" "$@"; }
api() { br /usr/bin/curl -fsS -X POST -H 'Content-Type: application/json' -d "$2" "http://127.0.0.1:9898/v1.Backrest/$1"; }
for _ in $(seq 30); do
  api GetConfig '{}' > /dev/null 2>&1 && break
  sleep 1
done
br sh -c 'R=/srv/hola/apps/app1; for d in cache keep "a*b" axb; do mkdir -p "$R/$d"; echo x > "$R/$d/f"; done'
api SetConfig "$(api GetConfig '{}' | jq -c '.instance = "selftest"')" > /dev/null || fail "could not name the Backrest instance"
api AddRepo '{"repo":{"id":"r1","uri":"/repos/r1","password":"selftest","autoInitialize":true}}' > /dev/null || fail "could not add a repository"
api SetConfig "$(api GetConfig '{}' | jq -c '.plans = [{id: "p1", repo: "r1", paths: ["/srv/hola/apps"], schedule: {disabled: true}}]')" > /dev/null \
  || fail "could not add a plan"
docker run -d --name "$RUN-autowire" --label "$RUN=1" --network "$NET" --user 0:0 -v "$WORK/bin:/w:ro" \
  --entrypoint /bin/sh "$YQ_IMAGE" /w/autowire.sh > /dev/null
for _ in $(seq 30); do
  api GetConfig '{}' | jq -e --arg f "$FLAG" '.plans[0].backup_flags == [$f] and (.repos[0].hooks | length) == 2' > /dev/null 2>&1 && break
  sleep 1
done
api GetConfig '{}' | jq -e --arg f "$FLAG" '.plans[0].backup_flags == [$f]' > /dev/null || fail "Backrest does not hold the flag the reconciler wrote"
api Backup '{"value":"p1"}' > /dev/null || fail "could not start a backup"
captured=
for _ in $(seq 60); do
  captured="$(br sh -c 'RESTIC_PASSWORD=selftest restic -q -r /repos/r1 ls latest 2> /dev/null' | sed -n 's#^/srv/hola/apps/app1/##p')" && [ -n "$captured" ] && break
  sleep 1
done
[ "$captured" = $'axb\naxb/f\nkeep\nkeep/f' ] || {
  printf 'captured:\n%s\n' "$captured" >&2
  docker logs "$RUN-backrest" 2>&1 | tail -20 >&2
  fail "a Backrest backup did not leave out exactly the paths Hola listed"
}

echo "backrest hooks selftest: OK"
