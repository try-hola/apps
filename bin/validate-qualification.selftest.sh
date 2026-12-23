#!/usr/bin/env bash
# Self-test for bin/validate-qualification.mjs (try-hola/hola spec 017): every
# rule that stops a record claiming more than its evidence, perturbed one at a
# time from real records. Uses the same ajv-cli the validators use.
#
#   bash bin/validate-qualification.selftest.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(dirname "$SCRIPT_DIR")"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

# record_ok <app> <jq filter> [root] — the app's record, perturbed, against its own bundle.
# "Today" is pinned to the latest date in the unmodified record, so the run is
# deterministic and a real record that gains a newer run or scenario still passes.
record_ok() {
  local app="$1" filter="$2" root="${3:-$REPO_ROOT}" today
  today="$(jq -r '[.. | objects | .date? | strings] | max' "$REPO_ROOT/qualification/$app.json")"
  jq "$filter" "$REPO_ROOT/qualification/$app.json" > "$WORK/$app.json"
  node "$SCRIPT_DIR/validate-qualification.mjs" --today "$today" --root "$root" \
    --record "$WORK/$app.json" --bundle "$REPO_ROOT/src/$app" > "$WORK/out" 2>&1
}
rejects() { # rejects <app> <jq filter> <expected message> <what>
  if record_ok "$1" "$2"; then fail "$4 was accepted"; fi
  grep -q -- "$3" "$WORK/out" || {
    cat "$WORK/out" >&2
    fail "$4: expected \"$3\""
  }
}

# A qualifying VM run: every case pass, with a digest, a platform release, an OS and an arch.
VM_RUN='.runs[0] + {id: "2026-12-15-vm", environment: {kind: "vm", description: "Proxmox VM"},
  bundleDigest: ("sha256:" + ("a" * 64)), platform: {release: "0.12.0"}, os: "debian-13", arch: "amd64",
  cases: (.runs[0].cases | with_entries(.value = {status: "pass"}))}'

# --- accepted ---------------------------------------------------------------
for app in uptime-kuma immich postiz omnigraph craft-apps; do
  record_ok "$app" '.' || {
    cat "$WORK/out" >&2
    fail "unmodified $app record rejected"
  }
done
record_ok uptime-kuma ".runs += [$VM_RUN] | .level = \"verified\"" \
  || {
    cat "$WORK/out" >&2
    fail "a verified record with a qualifying run was rejected"
  }
record_ok uptime-kuma ".runs += [$VM_RUN | .cases.auth = {status: \"not-applicable\", reason: \"no auth\"}] | .level = \"verified\"" \
  || fail "not-applicable rejected in a qualifying run"

# --- levels never exceed the evidence ---------------------------------------
rejects uptime-kuma '.level = "verified"' 'needs a qualifying run' 'verified without a VM run'
rejects uptime-kuma ".runs += [$VM_RUN | .environment.kind = \"local-docker\"] | .level = \"verified\"" \
  'needs a qualifying run' 'verified on a local-docker run'
rejects uptime-kuma ".runs += [$VM_RUN | .bundleDigest = null | .bundleDigestReason = \"x\"] | .level = \"verified\"" \
  'needs a qualifying run' 'verified without a bundle digest'
rejects uptime-kuma ".runs += [$VM_RUN | .cases.backup = {status: \"skipped\", reason: \"x\"}] | .level = \"verified\"" \
  'needs a qualifying run' 'verified with a skipped case'
rejects uptime-kuma ".runs += [$VM_RUN, ($VM_RUN | .id = \"later\" | .cases.restore = {status: \"fail\", reason: \"x\", issues: [\"https://github.com/try-hola/apps/issues/1\"]})] | .level = \"verified\"" \
  'the latest run (later) has a failed case' 'verified whose latest run failed'
rejects immich ".runs += [$VM_RUN] | .level = \"verified\"" 'needs every scenario to pass' 'verified with scenarios not run'
rejects postiz '.level = "community"' 'must be "experimental"' 'a blocking limitation outside experimental'
rejects uptime-kuma '.level = "experimental" | .limitations = []' 'needs a degraded or blocking limitation or a failed case' 'experimental without a reason'
rejects uptime-kuma '.level = "experimental" | .limitations = [{id: "note", summary: "Worth knowing.", severity: "informational", issues: []}]' \
  'needs a degraded or blocking limitation or a failed case' 'experimental justified by an informational limitation alone'
record_ok uptime-kuma '.level = "experimental" | .limitations = [{id: "broken", summary: "A feature breaks.", severity: "degraded", issues: []}]' \
  || {
    cat "$WORK/out" >&2
    fail "experimental with a degraded limitation was rejected"
  }
rejects uptime-kuma ".runs += [$VM_RUN | .platform.release = \"local\"] | .level = \"verified\"" \
  'needs a qualifying run' 'verified on a run that names no Hola release'
rejects uptime-kuma '.runs[0].cases.install = {status: "fail", reason: "x", issues: ["https://github.com/try-hola/apps/issues/1"]}' \
  'so the level must be "experimental"' 'community whose latest run failed'
record_ok uptime-kuma '.runs[0].cases.install = {status: "fail", reason: "x", issues: ["https://github.com/try-hola/apps/issues/1"]} | .level = "experimental"' \
  || {
    cat "$WORK/out" >&2
    fail "experimental with a failed case in the latest run was rejected"
  }

# --- cases ------------------------------------------------------------------
rejects uptime-kuma '.runs[0].cases.install = {status: "not-run"}' 'needs a reason' 'a not-run case without a reason'
rejects uptime-kuma '.runs[0].cases.install = {status: "fail", reason: "x"}' 'must name a limitation or an issue' 'a failure with no limitation or issue'
rejects uptime-kuma '.runs[0].cases.install = {status: "fail", reason: "x", limitation: "nope"}' 'unknown limitation' 'a failure naming an unknown limitation'
rejects uptime-kuma '.runs[0].environment.kind = "dry-run"' 'a dry run cannot pass' 'a dry run that passes a case'
rejects uptime-kuma '.runs[0].cases.install = {status: "pass"}' 'cannot pass a case that needs a running Hola host' 'a registry run passing install'
rejects uptime-kuma '.runs[0].environment.kind = "desk-review" | .runs[0].cases.restore = {status: "pass"}' \
  'cannot pass a case that needs a running Hola host' 'a desk review passing restore'
rejects uptime-kuma 'del(.runs[0].cases.restore)' 'schema' 'a run missing a case'
rejects uptime-kuma '.runs[0].bundleDigest = null | del(.runs[0].bundleDigestReason)' 'without bundleDigestReason' 'a null digest without a reason'
rejects uptime-kuma '.runs[0].platform = {release: null}' 'without platform.reason' 'a null platform release without a reason'
rejects uptime-kuma '.runs += [.runs[0]]' 'run id is used twice' 'a repeated run id'

# --- dates ------------------------------------------------------------------
rejects uptime-kuma '.runs[0].date = "2026-02-30"' 'not a real calendar date' 'an impossible date'
rejects uptime-kuma '.runs[0].date = "2027-01-01"' 'is in the future' 'a future date'

# --- flagship scenarios -----------------------------------------------------
rejects gitea '.flagship = false' 'flagship must be true' 'a flagship app not marked flagship'
rejects uptime-kuma '.flagship = true' 'flagship must be false' 'a non-flagship app marked flagship'
rejects gitea '.scenarios |= map(select(.area != "auth"))' 'no "auth" scenario' 'a flagship record with no auth scenario'
rejects omnigraph '(.scenarios[] | select(.id == "private-ingress")) |= (.status = "pass" | del(.reason))' \
  'cannot pass without dependencyEvidence' 'a dependent scenario passing without evidence'
rejects gitea '.scenarios[0].reason = ""' 'needs a reason' 'a scenario not run without a reason'
rejects gitea '.scenarios[0].status = "fail"' 'a failed scenario must name a limitation or an issue' 'a failed scenario with no limitation or issue'
rejects gitea '.scenarios[0] += {status: "fail", limitation: "nope"}' 'names unknown limitation' 'a failed scenario naming an unknown limitation'
record_ok gitea '.scenarios[0] += {status: "fail", issues: ["https://github.com/try-hola/apps/issues/1"]}' \
  || {
    cat "$WORK/out" >&2
    fail "a failed scenario naming an issue was rejected"
  }

# --- the record agrees with its bundle --------------------------------------
rejects immich '.backupCoverage.hookedServices = []' 'disagrees with the manifest' 'hooked services that disagree with the manifest'
rejects immich '.backupCoverage.databaseServices = []' "disagrees with the compose" 'database services that disagree with the compose'
rejects uptime-kuma '.backupCoverage.accepts = false' 'accepts backup@1' 'backup acceptance that disagrees with the manifest'
rejects immich '.lockstep[0].companion |= sub("bcf6"; "0000")' 'must run with' 'a compose whose companion image left the lockstep pin'
rejects immich 'del(.lockstep)' 'must pin the' 'an immich record without its lockstep pin'
rejects uptime-kuma '.upgradeAudit.metadata = "partial" | .upgradeAudit.notes = "" | .upgradeAudit.issues = []' 'needs notes or issues' 'a partial upgrade audit with nothing explaining it'
rejects uptime-kuma '.limitations = [{id: "dup", summary: "A repeated limitation.", severity: "informational", issues: ["https://github.com/try-hola/apps/issues/84"]}] | .limitations += [.limitations[0]]' 'is used twice' 'a repeated limitation id'
rejects uptime-kuma '.app = "other"' 'does not match its file name' 'a record named for another app'

# --- Renovate ---------------------------------------------------------------
mkdir -p "$WORK/root"
jq '.packageRules |= map(select((.matchPackageNames // []) | index("ghcr.io/immich-app/postgres") | not))' \
  "$REPO_ROOT/renovate.json" > "$WORK/root/renovate.json"
if record_ok immich '.' "$WORK/root"; then fail "a lockstep companion Renovate may bump was accepted"; fi
grep -q 'must be Renovate-disabled' "$WORK/out" || fail "expected the Renovate lockstep message"

node --input-type=module -e "
  import { checkRenovatePolicy } from '$SCRIPT_DIR/validate-qualification.mjs';
  import { readFileSync } from 'node:fs';
  const r = JSON.parse(readFileSync('$REPO_ROOT/renovate.json', 'utf8'));
  if (checkRenovatePolicy(r).length) throw new Error('the committed renovate.json fails the policy: ' + checkRenovatePolicy(r));
  if (!checkRenovatePolicy({ ...r, dependencyDashboardApproval: false }).length) throw new Error('approval off was accepted');
  const auto = structuredClone(r); auto.packageRules[0].automerge = true;
  if (!checkRenovatePolicy(auto).some((e) => e.includes('at packageRules.0'))) throw new Error('automerge was accepted');
" || fail "Renovate notify-only policy"

# --- the security block (try-hola/hola spec 023) ----------------------------
REFS="$(cd "$REPO_ROOT" && node --input-type=module -e "
  import { composeServiceImages } from './bin/validate-manifest.mjs';
  import { readFileSync } from 'node:fs';
  console.log(JSON.stringify([...composeServiceImages(readFileSync('src/uptime-kuma/src/compose.yaml', 'utf8'))]));
")"
VERSION="$(jq -r .version "$REPO_ROOT/src/uptime-kuma/package.json")"
SECURITY="$(jq -nc --argjson refs "$REFS" --arg v "$VERSION" '
  ("sha256:" + ("a" * 64)) as $d
  | {bundleVersion: $v, bundleDigest: $d, attestedAt: "2026-12-22T20:30:00Z", summary: {
      bundle: {ref: ("ghcr.io/try-hola/uptime-kuma:" + $v), version: $v, digest: $d},
      scanner: {name: "trivy", version: "0.70.0"},
      db: {ref: ("mirror.gcr.io/aquasec/trivy-db@" + $d), updatedAt: "2026-12-22T19:13:42Z"},
      scannedAt: "2026-12-22T20:23:06Z",
      images: [$refs[] | {service: .[0], ref: .[1], digest: (.[1] | split("@")[1]), platform: "linux/amd64", sbomName: .[1],
        counts: {critical: 0, high: 0, medium: 0, low: 0, unknown: 0}, fixable: {critical: 0, high: 0},
        fixableIds: {critical: [], high: []}, upstreamSignature: "not-declared"}],
      waivers: []}}')"
mkdir -p "$WORK/sec/security"
cp "$REPO_ROOT/renovate.json" "$WORK/sec/"
echo '{"waivers": []}' > "$WORK/sec/security/waivers.json"
record_ok uptime-kuma ".security = $SECURITY" "$WORK/sec" || {
  cat "$WORK/out" >&2
  fail "a valid security block was rejected"
}
sec_rejects() { # sec_rejects <jq filter on the block> <expected message> <what>
  if record_ok uptime-kuma ".security = ($SECURITY | $1)" "$WORK/sec"; then fail "$3 was accepted"; fi
  grep -q -- "$2" "$WORK/out" || {
    cat "$WORK/out" >&2
    fail "$3: expected \"$2\""
  }
}
sec_rejects '.summary.images[0].ref |= sub("@sha256:.*"; "@sha256:" + ("b" * 64))' 'but the compose pins' 'an image set that differs from the compose'
sec_rejects '.summary.waivers = [{id: "CVE-2026-0001", repository: "docker.io/louislam/uptime-kuma", expires: "2027-01-01"}]' \
  'not in security/waivers.json' 'a listed waiver that is not in the waiver file'
sec_rejects '.summary.images[0].note = "text"' 'not a scan summary' 'a summary with an extra field'
sec_rejects '.bundleDigest = "sha256:" + ("c" * 64)' 'does not name security.bundleVersion' 'a digest that disagrees with the summary'
record_ok uptime-kuma ".security = ($SECURITY | .bundleVersion = \"0.0.1\" | .summary.bundle.version = \"0.0.1\")" "$WORK/sec" || {
  cat "$WORK/out" >&2
  fail "a stale security block was rejected instead of warned"
}
grep -q 'stale security summary' "$WORK/out" || fail "expected the stale warning"

echo "validate-qualification selftest: OK"
