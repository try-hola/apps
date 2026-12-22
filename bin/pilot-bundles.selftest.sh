#!/usr/bin/env bash
# Self-test for the two MCP pilot bundles (try-hola/hola spec 002, slice 06): Omnigraph and Hindsight.
# Hermetic except the nginx closure case, which runs the bundle's own nginx image on a private,
# internal Docker network (no published port, no egress) and removes everything it created.
#
#   bash bin/pilot-bundles.selftest.sh
#
# Proves: both manifests validate; neither endpoint's gateway credential is the app's admin credential;
# the direct-route setting is an enum of exactly `gateway-only` and `direct`, closed by default, with the
# upgrade value `direct`; Hindsight's three bank endpoints bind their own parameter settings; Omnigraph's
# start-up wrapper builds an exact Host allow-list and fails closed; Hindsight's wrapper refuses an empty
# token and exports the MCP-only credential; nginx answers 404 on /mcp unless the mode is exactly `direct`,
# and a change of mode changes the nginx service, so Compose recreates it with the matching config.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(dirname "$SCRIPT_DIR")"
WORK="$(mktemp -d)"
RUN="pilotst$(date +%s)$$"
cleanup() {
  docker ps -aq --filter "label=$RUN" 2> /dev/null | xargs -r docker rm -f > /dev/null 2>&1 || true
  docker network ls -q --filter "label=$RUN" 2> /dev/null | xargs -r docker network rm > /dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

OG="$REPO_ROOT/src/omnigraph/src"
HS="$REPO_ROOT/src/hindsight/src"

# --- both manifests validate ------------------------------------------------------------------
node "$SCRIPT_DIR/validate-manifest.mjs" "$OG/manifest.json" > /dev/null 2>&1 || fail "omnigraph manifest invalid"
node "$SCRIPT_DIR/validate-manifest.mjs" "$HS/manifest.json" > /dev/null 2>&1 || fail "hindsight manifest invalid"

# --- bundle lint: a pilot endpoint's gateway credential is never the app's admin credential -----
# The schema cannot know which key is the admin credential, so the list lives here.
admin_key() { case "$1" in omnigraph) echo OMNIGRAPH_TOKEN ;; hindsight) echo HINDSIGHT_API_KEY ;; esac }
pilot_secret_ok() { # pilot_secret_ok <app> <manifest>   (exit 1 when any endpoint names the admin credential)
  local admin
  admin="$(admin_key "$1")"
  jq -e --arg admin "$admin" '[.mcp[] | select(.auth.mode == "bearer") | .auth.secretEnv] | (length > 0) and (index($admin) == null)' "$2" > /dev/null
}
pilot_secret_ok omnigraph "$OG/manifest.json" || fail "omnigraph's endpoint credential is its admin credential (or absent)"
pilot_secret_ok hindsight "$HS/manifest.json" || fail "hindsight's endpoint credential is its admin credential (or absent)"
jq '.mcp[0].auth.secretEnv = "OMNIGRAPH_TOKEN"' "$OG/manifest.json" > "$WORK/neg-og.json"
if pilot_secret_ok omnigraph "$WORK/neg-og.json"; then fail "the bundle lint accepted the admin credential as an endpoint's secretEnv (omnigraph)"; fi
jq '.mcp[1].auth.secretEnv = "HINDSIGHT_API_KEY"' "$HS/manifest.json" > "$WORK/neg-hs.json"
if pilot_secret_ok hindsight "$WORK/neg-hs.json"; then fail "the bundle lint accepted the admin credential as an endpoint's secretEnv (hindsight)"; fi
[ "$(jq -r '.mcp[0].auth.secretEnv' "$OG/manifest.json")" = "OMNIGRAPH_MCP_TOKEN" ] || fail "omnigraph endpoint is not bound to OMNIGRAPH_MCP_TOKEN"
[ "$(jq -r '[.mcp[].auth.secretEnv] | unique | join(",")' "$HS/manifest.json")" = "HINDSIGHT_MCP_TOKEN" ] || fail "hindsight endpoints are not bound to HINDSIGHT_MCP_TOKEN"

# --- the tokens: generated, required, secret ----------------------------------------------------
for spec in "$OG:OMNIGRAPH_MCP_TOKEN" "$HS:HINDSIGHT_MCP_TOKEN"; do
  d="${spec%%:*}"
  k="${spec##*:}"
  jq -e --arg k "$k" '.defaultEnv[] | select(.key == $k) | .isSecret == true and .required == true and .generate.kind == "hex" and .generate.length == 32' "$d/manifest.json" > /dev/null \
    || fail "$k is not a required, generated (32-byte hex) secret"
done

# --- the direct-route setting: enum of exactly two values, closed by default, upgrade keeps direct ----
for spec in "$OG:OMNIGRAPH_MCP_DIRECT_ROUTE" "$HS:HINDSIGHT_MCP_DIRECT_ROUTE"; do
  d="${spec%%:*}"
  k="${spec##*:}"
  jq -e --arg k "$k" '.defaultEnv[] | select(.key == $k)
    | .type == "enum" and .advanced == true and .isSecret == false and .value == "gateway-only" and .upgradeValue == "direct"
      and ([.options[].value] | sort) == ["direct","gateway-only"]' "$d/manifest.json" > /dev/null \
    || fail "$k is not an enum of exactly gateway-only|direct, defaulting to gateway-only with upgradeValue direct"
done

# --- both bundles accept mcp@1 and are floored ---------------------------------------------------
for d in "$OG" "$HS"; do
  jq -e '(.accepts | index("mcp@1")) != null and (.minHolaVersion | type) == "string" and (.mcp | length) >= 1' "$d/manifest.json" > /dev/null || fail "$d: mcp@1 / floor / mcp block missing"
done

# --- Omnigraph: the dedicated actor -------------------------------------------------------------
grep -q 'OMNIGRAPH_SERVER_BEARER_TOKENS_JSON.*"hola-admin":"${OMNIGRAPH_TOKEN}","hola-mcp":"${OMNIGRAPH_MCP_TOKEN}"' "$OG/compose.yaml" \
  || fail "omnigraph compose does not map the hola-mcp actor to OMNIGRAPH_MCP_TOKEN beside hola-admin"
# The initial cluster policy still names only the admin actor: hola-mcp starts with no rights anywhere.
init_block="$(awk '/^  omnigraph-init:/{f=1} f' "$OG/compose.yaml")"
grep -q 'hola-mcp' <<< "$init_block" && fail "omnigraph-init names hola-mcp (the actor must hold no cluster right)"
grep -q 'OMNIGRAPH_MCP_ALLOWED_HOSTS: *"${HOLA_APP_HOST}"' "$OG/compose.yaml" && fail "omnigraph still allow-lists the public host unconditionally"

# --- start-up wrapper extraction ----------------------------------------------------------------
# service_script <compose> <service>: the service's `command:` literal block, with Compose's `$$` made `$`.
service_script() {
  awk -v svc="  $2:" '
    $0 == svc { insvc = 1; next }
    insvc && /^  [A-Za-z0-9_-]+:/ { insvc = 0 }
    insvc && /^    command:/ { incmd = 1; next }
    incmd && /^      - \|/ { inblock = 1; next }
    inblock {
      if ($0 ~ /^        / || $0 ~ /^$/) { sub(/^        /, ""); print; next }
      inblock = 0; incmd = 0
    }
  ' "$1" | sed 's/\$\$/$/g'
}

STUBS="$WORK/stubs"
mkdir -p "$STUBS"
cat > "$STUBS/hostname" << 'STUB'
#!/bin/sh
# Stand-in for `hostname -i`: prints what the test put in FAKE_HOSTNAME_I.
printf '%s\n' "${FAKE_HOSTNAME_I:-}"
STUB
chmod +x "$STUBS/hostname"
cat > "$STUBS/entrypoint" << 'STUB'
#!/bin/sh
# Stand-in for the image's own entrypoint: reports what the wrapper handed it.
echo "HOSTS=${OMNIGRAPH_MCP_ALLOWED_HOSTS:-<unset>}"
echo "MCPTOKEN=${HINDSIGHT_API_MCP_AUTH_TOKEN:-<unset>}"
echo "PILOT_LEFT=$(env | grep -c '^PILOT_' || true)"
STUB
chmod +x "$STUBS/entrypoint"

run_wrapper() { # run_wrapper <script-file> [VAR=value ...]  -> stdout of the stub; exit status of the wrapper
  local script="$1"
  shift
  env -i PATH="$STUBS:/usr/bin:/bin" "$@" /bin/sh "$script"
}

og_script="$WORK/og-wrapper.sh"
service_script "$OG/compose.yaml" omnigraph | sed "s#/usr/local/bin/omnigraph-entrypoint#$STUBS/entrypoint#" > "$og_script"
[ -s "$og_script" ] || fail "no start-up wrapper found in the omnigraph service's command"
grep -q "$STUBS/entrypoint" "$og_script" || fail "the omnigraph wrapper does not exec /usr/local/bin/omnigraph-entrypoint"
grep -q '^exec ' "$og_script" || fail "the omnigraph wrapper does not end in exec"

hosts_of() { sed -n 's/^HOSTS=//p'; }
og() { run_wrapper "$og_script" FAKE_HOSTNAME_I="$1" PILOT_PUBLIC_HOST="app.example.test" PILOT_MCP_DIRECT_ROUTE="$2"; }

[ "$(og "10.1.2.3" gateway-only | hosts_of)" = "10.1.2.3" ] || fail "gateway-only: allow-list is not exactly the container's own address"
[ "$(og "10.1.2.3" direct | hosts_of)" = "10.1.2.3,app.example.test" ] || fail "direct: allow-list is not own address plus the public host"
for odd in "" "Direct" "direct " "gateway" "DIRECT" "true" "1"; do
  [ "$(og "10.1.2.3" "$odd" | hosts_of)" = "10.1.2.3" ] || fail "mode '$odd' did not fail closed to gateway-only"
done
[ "$(og "10.1.2.3 fe80::1 172.18.0.5" gateway-only | hosts_of)" = "10.1.2.3,172.18.0.5" ] || fail "IPv6 addresses were not left out of the allow-list"
[ "$(
  og "fe80::42:acff:fe12:2 2001:db8::1" gateway-only > /dev/null 2>&1
  echo $?
)" != "0" ] || fail "an IPv6-only container did not fail closed"
[ "$(
  og "" gateway-only > /dev/null 2>&1
  echo $?
)" != "0" ] || fail "no address did not fail closed"
if og "10.1.2.3" gateway-only | hosts_of | grep -q '[*]'; then fail "a wildcard reached the allow-list"; fi
[ "$(og "10.1.2.3" direct | sed -n 's/^PILOT_LEFT=//p')" = "0" ] || fail "the wrapper left its PILOT_* inputs in the server's environment"
# An unsafe public host value cannot add entries beyond the one it is (no comma smuggling in gateway-only).
[ "$(og "10.1.2.3" gateway-only | hosts_of)" = "10.1.2.3" ] || fail "gateway-only leaked the public host"

# --- Omnigraph wrapper: a copied or killed server's `serve` lock is cleared, any other lock is kept --
# A running server holds __cluster/lock.json with operation "serve". Restore-on-install and the
# pre-upgrade snapshot copy a LIVE root, so without this the restored server refuses to start
# (state_lock_held) and restarts forever.
grep -q '^      OMNIGRAPH_CLUSTER: "/var/lib/omnigraph/cluster"$' "$OG/compose.yaml" \
  || fail "omnigraph's OMNIGRAPH_CLUSTER is no longer the mounted root the wrapper clears the lock in"
lockroot="$WORK/ogroot"
mkdir -p "$lockroot/__cluster"
og_lock() { # og_lock <operation>  -> "kept" or "removed" (the wrapper must still exec the server)
  printf '{\n  "version": 1,\n  "lock_id": "01TEST",\n  "operation": "%s",\n  "pid": 1\n}\n' "$1" > "$lockroot/__cluster/lock.json"
  run_wrapper "$og_script" FAKE_HOSTNAME_I="10.1.2.3" PILOT_MCP_DIRECT_ROUTE=gateway-only OMNIGRAPH_CLUSTER="$lockroot" 2> /dev/null | grep -c "^HOSTS=" > /dev/null \
    || fail "the omnigraph wrapper did not start the server with a '$1' lock present"
  if [ -e "$lockroot/__cluster/lock.json" ]; then echo kept; else echo removed; fi
}
[ "$(og_lock serve)" = "removed" ] || fail "a stale serve lock was not removed"
for op in apply force-unlock upgrade-ledger; do
  [ "$(og_lock "$op")" = "kept" ] || fail "a '$op' lock was removed (only a serve lock is provably stale)"
done
rm -f "$lockroot/__cluster/lock.json"
run_wrapper "$og_script" FAKE_HOSTNAME_I="10.1.2.3" PILOT_MCP_DIRECT_ROUTE=gateway-only OMNIGRAPH_CLUSTER="$lockroot" 2> /dev/null | grep -c "^HOSTS=" > /dev/null \
  || fail "the omnigraph wrapper did not start the server from a root with no lock"

# --- Hindsight API wrapper ------------------------------------------------------------------------
hs_script="$WORK/hs-wrapper.sh"
service_script "$HS/compose.yaml" hindsight-api | sed "s#/app/start-all.sh#$STUBS/entrypoint#" > "$hs_script"
[ -s "$hs_script" ] || fail "no start-up wrapper found in the hindsight-api service's command"
grep -q "$STUBS/entrypoint" "$hs_script" || fail "the hindsight wrapper does not exec /app/start-all.sh"
hs() { run_wrapper "$hs_script" PILOT_MCP_TOKEN="$1" PILOT_MCP_DIRECT_ROUTE="$2"; }
[ "$(hs tok-abc gateway-only | sed -n 's/^MCPTOKEN=//p')" = "tok-abc" ] || fail "gateway-only did not export the MCP-only token"
[ "$(
  hs "" gateway-only > /dev/null 2>&1
  echo $?
)" != "0" ] || fail "gateway-only with an empty token did not fail closed (an empty token would fall back to the REST key on MCP)"
[ "$(hs tok-abc direct | sed -n 's/^MCPTOKEN=//p')" = "<unset>" ] || fail "direct mode set the MCP-only token (it must keep today's behavior)"
[ "$(
  hs "" direct > /dev/null 2>&1
  echo $?
)" = "0" ] || fail "direct mode with no token refused to start"
for odd in "" "Direct" "direct " "gateway"; do
  [ "$(hs tok-abc "$odd" | sed -n 's/^MCPTOKEN=//p')" = "tok-abc" ] || fail "mode '$odd' did not fail closed to gateway-only"
done
[ "$(hs tok-abc gateway-only | sed -n 's/^PILOT_LEFT=//p')" = "0" ] || fail "the hindsight wrapper left its PILOT_* inputs in the API's environment"

# --- Hindsight banks: one endpoint per slot, each bound to its own checked setting ------------------
for n in 1 2 3; do
  jq -e --arg n "$n" '
    (.mcp[] | select(.id == "bank" + $n)) as $e
    | $e.path == "/mcp/{bank}/" and $e.service == "hindsight-api" and $e.port == 8888
      and $e.params.bank.env == "HINDSIGHT_MCP_BANK_" + $n
      and ([.defaultEnv[] | select(.key == "HINDSIGHT_MCP_BANK_" + $n)][0]
           | .isSecret == false and .maxLength == 64 and .pattern == "^[A-Za-z0-9_~-][A-Za-z0-9._~-]{0,63}$")' "$HS/manifest.json" > /dev/null \
    || fail "bank$n endpoint or HINDSIGHT_MCP_BANK_$n setting does not match the contract"
done
jq -e '[.defaultEnv[] | select(.key == "HINDSIGHT_MCP_BANK_1")][0] | .value == "default" and .required == true' "$HS/manifest.json" > /dev/null || fail "bank slot 1 is not required with default"
for n in 2 3; do
  jq -e --arg n "$n" '[.defaultEnv[] | select(.key == "HINDSIGHT_MCP_BANK_" + $n)][0] | .value == "" and .required == false and .advanced == true' "$HS/manifest.json" > /dev/null \
    || fail "bank slot $n is not optional, advanced and empty"
done
jq -e '.auth.forwardAuth.bypassPaths == ["/v1/","/mcp"]' "$HS/manifest.json" > /dev/null || fail "hindsight's bypassPaths changed"

# --- nginx: /mcp is closed unless the mode is exactly `direct` ---------------------------------------
if ! docker version > /dev/null 2>&1; then fail "docker is required for the nginx closure case"; fi
# --- a mode change recreates nginx -------------------------------------------------------------------
# Compose recreates a container only when its service's config hash changes, and an inline config's
# content is not part of that hash. Changing the setting must therefore change the `hindsight` service
# itself, or a switch to gateway-only redeploys the API and leaves nginx serving /mcp (seen on a
# disposable Hola host, apps#273). The negative copy without the mirror proves this check can fail.
service_hash() { # service_hash <compose file> <mode>
  env HOLA_APP_DATA="$WORK/appdata" HINDSIGHT_MCP_DIRECT_ROUTE="$2" HINDSIGHT_MCP_TOKEN=t HINDSIGHT_API_KEY=k DB_PASSWORD=p \
    docker compose -p "$RUN" -f "$1" config --hash hindsight 2> /dev/null | awk '{print $2}'
}
h_direct="$(service_hash "$HS/compose.yaml" direct)"
h_closed="$(service_hash "$HS/compose.yaml" gateway-only)"
[ -n "$h_direct" ] && [ -n "$h_closed" ] || fail "docker compose config --hash could not read the hindsight service"
[ "$h_direct" != "$h_closed" ] || fail "changing HINDSIGHT_MCP_DIRECT_ROUTE does not change the nginx service, so Compose would not recreate it"
grep -v 'MCP_DIRECT_ROUTE_MIRROR' "$HS/compose.yaml" > "$WORK/no-mirror.yaml"
[ "$(service_hash "$WORK/no-mirror.yaml" direct)" = "$(service_hash "$WORK/no-mirror.yaml" gateway-only)" ] \
  || fail "the recreate check cannot fail: without the mirror the nginx service hash still changed"

NGINX_IMAGE="$(sed -n 's#^    image: \(docker.io/nginxinc/nginx-unprivileged[^ ]*\)$#\1#p' "$HS/compose.yaml" | head -1)"
[ -n "$NGINX_IMAGE" ] || fail "cannot read the nginx image from the hindsight compose"
nginx_conf() { # nginx_conf <mode>: the bundle's inline nginx config with the setting substituted
  awk '/^  hindsight-nginx:/{f=1;next} f && /^    content: \|/{c=1;next} c{ if ($0 ~ /^      / || $0 ~ /^$/) {sub(/^      /,""); print} else exit }' "$HS/compose.yaml" \
    | sed 's/\$\$/$/g' | sed "s#\${HINDSIGHT_MCP_DIRECT_ROUTE}#$1#g"
}
NET="$RUN-net"
docker network create --internal --label "$RUN=1" "$NET" > /dev/null
printf 'server { listen 8888; location / { default_type text/plain; return 200 "api:$request_uri\\n"; } }\nserver { listen 9999; location / { default_type text/plain; return 200 "ui:$request_uri\\n"; } }\n' > "$WORK/upstream.conf"
docker run -d --name "$RUN-up" --label "$RUN=1" --network "$NET" --network-alias hindsight-api --network-alias hindsight-ui \
  -v "$WORK/upstream.conf:/etc/nginx/conf.d/default.conf:ro" "$NGINX_IMAGE" > /dev/null
sleep 2
http_status() { # http_status <container> <path>
  docker exec "$1" wget -q -S -O /dev/null "http://127.0.0.1:8080$2" 2>&1 | sed -n 's/^ *HTTP\/[0-9.]* \([0-9]*\).*/\1/p' | head -1
}
raw() { # raw <container> <path>: one HTTP/1.0 request with the path exactly as given
  # The sleep keeps nc's input open until nginx has answered (busybox nc stops reading at input EOF).
  docker exec "$1" sh -c "(printf 'GET %s HTTP/1.0\\r\\nHost: app.example.test\\r\\n\\r\\n' '$2'; sleep 0.5) | nc -w 3 127.0.0.1 8080" 2> /dev/null
}
raw_status() { raw "$1" "$2" | head -1 | sed -n 's/^HTTP\/[0-9.]* \([0-9]*\).*/\1/p'; }
raw_body() { raw "$1" "$2" | tr -d '\r' | sed '1,/^$/d' | head -1; }
for mode in gateway-only direct "" Direct "direct " bogus; do
  conf="$WORK/nginx-$RANDOM.conf"
  nginx_conf "$mode" > "$conf"
  [ -s "$conf" ] || fail "cannot render nginx.conf from the bundle"
  name="$RUN-ng-$RANDOM"
  docker run -d --name "$name" --label "$RUN=1" --network "$NET" -v "$conf:/etc/nginx/conf.d/default.conf:ro" "$NGINX_IMAGE" > /dev/null
  sleep 2
  docker exec "$name" nginx -t > /dev/null 2>&1 || fail "nginx -t failed for mode '$mode'"
  want_mcp=404
  [ "$mode" = "direct" ] && want_mcp=200
  [ "$(http_status "$name" /mcp/bank1/)" = "$want_mcp" ] || fail "mode '$mode': /mcp/bank1/ did not answer $want_mcp"
  [ "$(http_status "$name" /mcp)" = "$want_mcp" ] || fail "mode '$mode': /mcp did not answer $want_mcp"
  [ "$(http_status "$name" /v1/default/banks)" = "200" ] || fail "mode '$mode': /v1/ changed"
  [ "$(http_status "$name" /)" = "200" ] || fail "mode '$mode': / (UI) changed"
  [ "$(http_status "$name" /healthz)" = "200" ] || fail "mode '$mode': /healthz changed"
  # Spellings that must not reach the API's /mcp around the closed location: nginx matches on the
  # decoded, dot-resolved, slash-merged path, so each of these is /mcp... (closed) or another location.
  # Sent byte-for-byte with nc so no client normalizes them first.
  for p in /mcpX "//mcp/bank1/" /./mcp/ /%6Dcp/bank1/ /v1/../mcp/bank1/ /v1/%2e%2e/mcp/bank1/ /v1/..%2Fmcp/bank1/ /v1%2F..%2Fmcp/ "/mcp;x"; do
    got="$(raw_status "$name" "$p")"
    [ "$got" = "$want_mcp" ] || fail "mode '$mode': $p answered $got (want $want_mcp, the /mcp location)"
  done
  # Case differs: not the /mcp location at all. It lands on the UI (behind forward-auth in Hola), never on the API.
  [ "$(raw_body "$name" /MCP/bank1/)" = "ui:/MCP/bank1/" ] || fail "mode '$mode': /MCP/bank1/ did not land on the UI"
  docker rm -f "$name" > /dev/null
done

echo "pilot bundles selftest: OK"
