# Publishing trust: signatures, immutable versions, review

What makes a bundle in this catalog trustworthy to a Hola server, and what a maintainer
has to keep true. Companion to the server-side reference,
[try-hola/hola `docs/release/ARTIFACT_TRUST.md`](https://github.com/try-hola/hola/blob/main/docs/release/ARTIFACT_TRUST.md)
(spec 013).

## Who signs

`build-and-publish.yml` signs every bundle digest it publishes with **keyless Sigstore**
(`cosign sign`, GitHub Actions OIDC, logged in Rekor) and adds a build-provenance
attestation. There is no signing key to keep. The certificate names the workflow run:

| Version | Published from | Identity the Hola server accepts |
|---|---|---|
| release (`1.2.3`) | merge to `main`, or a manual run on `main` | exactly `https://github.com/try-hola/apps/.github/workflows/build-and-publish.yml@refs/heads/main` |
| pre-release (`1.3.0-rc.1`) | its same-repository pull request (or `main`) | `^https://github\.com/try-hola/apps/\.github/workflows/build-and-publish\.yml@refs/(heads/main\|pull/[1-9][0-9]*/merge)$` |

Issuer: `https://token.actions.githubusercontent.com`. A stable version is **never**
accepted from a pull-request identity. Renaming this workflow file, or moving the
repository, changes the identity: that needs a Hola release first, or every bundle reads
`unsigned`.

Check one by hand:

```bash
cosign verify ghcr.io/try-hola/<app>:<version> \
  --certificate-identity https://github.com/try-hola/apps/.github/workflows/build-and-publish.yml@refs/heads/main \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

## SBOM and scan attestations

Every image a bundle pins (all services, sidecars and profile-gated helpers included) is
inventoried and scanned before the bundle is published, and the results are attested
against the **bundle digest** by the same workflow identity that signs the bundle
(try-hola/hola spec 023).

| Attestation | cosign `--type` | Predicate type | How many | Content |
|---|---|---|---|---|
| SBOM | `spdxjson` | `https://spdx.dev/Document` | one per image and platform | SPDX 2.3 JSON from Trivy; its `name` is the pinned image reference |
| Scan | `vuln` | `https://cosign.sigstore.dev/attestation/vuln/v1` | one per bundle | scanner and database snapshot; `scanner.result` is a [`scan-summary.v1`](../schemas/scan-summary.schema.json) |

The images are those of the rendered compose (`bin/lib/bundle-images.mjs`); every one must
be pinned `tag@sha256:…`, and a `build:` section is refused. Each is covered for
`linux/amd64` and `linux/arm64` where it publishes them. The scanner is Trivy 0.70.0 from a
checksummed release tarball, against one vulnerability-database snapshot per run, addressed
by digest and recorded in the summary. An identical re-publish or backfill is scanned, gated
and attested again; a re-run adds attestations and any one that verifies counts.

After attesting, the publish job verifies what it attested with the identity Hola pins for
that version and fails otherwise. If it fails after the bundle was published, re-run the
job: identical bytes push nothing, and the attestations are made again.

**What is not attested:** the third-party images themselves (nothing is signed or written to
their registries); that an image has no vulnerabilities (a scan reports the advisories in one
database snapshot at one time); bundles published before this pipeline, unless backfilled.

### Oldest supported Hola: 0.11.0-rc.21

The oldest Hola release the catalog supports is **0.11.0-rc.21** (tag `cli-v0.11.0-rc.21`,
2026-12-24): the scan summaries this repository attests are written for it and later releases.
It is the first release that verifies these attestations at all, and it accepts the summary
with both amendments below (A1 and A2). Releases up to 0.11.0-rc.20 still install from the
catalog exactly as before: they verify the bundle signature only and never read an SBOM or
scan attestation, so what a summary carries cannot change what they install. Builds of Hola
from between spec 023 and amendments A1/A2, which were never released, would refuse a summary
carrying the amended fields; they are not supported.

Supporting rc.21 and later therefore needs no `minHolaVersion` floor on any bundle: the floor
describes what a bundle's own files need from the host, and turning the amendments on changes
only the attested summary, never a bundle's bytes or digest. A version that is listed today
stays listed in `versions[]` exactly as before. Raise this release (and say so here) in the
same reviewed pull request that turns on a summary field an older supported release would
refuse.

### Verify an attestation by hand

```bash
REF=ghcr.io/try-hola/<app>@sha256:<bundle digest>
ID=https://github.com/try-hola/apps/.github/workflows/build-and-publish.yml@refs/heads/main
ISS=https://token.actions.githubusercontent.com
cosign verify-attestation --type spdxjson --certificate-identity "$ID" --certificate-oidc-issuer "$ISS" "$REF" \
  | jq -r '.payload' | base64 -d | jq '{subject, name: .predicate.name}'
cosign verify-attestation --type vuln --certificate-identity "$ID" --certificate-oidc-issuer "$ISS" "$REF" \
  | jq -r '.payload' | base64 -d | jq '.predicate.scanner.result'
```

For a pre-release, replace `--certificate-identity "$ID"` with
`--certificate-identity-regexp` and the pre-release pattern in [Who signs](#who-signs).

### Upstream publisher signatures (optional)

`src/<app>/supply-chain.json` may declare the keyless identity an image publisher documents
([schema](../schemas/supply-chain.schema.json)). CI then runs `cosign verify` on the pinned
digest and fails on a mismatch; the summary records `verified` for that image and
`not-declared` for every other. An undeclared image is not claimed to be signed. The file is
outside the published layers, so it never changes a bundle digest. No publisher is declared
yet.

## Vulnerability gate and waivers

- A **fixable CRITICAL** finding in any pinned image **fails the publish** before anything is
  pushed, unless a valid waiver covers it. Fixable means Trivy reports a fixed version.
- **HIGH** findings are reported in the job summary and the record; they never block.
- Findings without a fix never block; they are still counted.

Counts are distinct advisory ids per image and platform. The preferred remedy is to bump the
image (and the bundle version). Otherwise add an entry to
[`security/waivers.json`](../security/waivers.json) in a reviewed pull request:

```json
{
  "id": "CVE-2026-00000",
  "repository": "ghcr.io/example/app",
  "reason": "Upstream fix is pending in the next minor release.",
  "owner": "@maintainer",
  "created": "2026-12-22",
  "expires": "2027-01-21",
  "issue": "https://github.com/try-hola/apps/issues/000"
}
```

`id` is one exact CVE or GHSA id; `repository` is one image repository with its registry host
(`docker.io/library/postgres`), no tag or wildcard; `reason` is at least 20 characters;
`expires` is at most 90 days after `created`; `issue` is optional. There is no app-wide or
severity-wide entry. An **expired** waiver fails every pull request, publish and rescan that
reads the file, whether or not the advisory is still reported: remove it, or renew it after
review (a new `created` and `expires`). A finding with another id scheme cannot be waived.

A pull request shows the result in the `supply-chain-check` job; `supply-chain-perturbation`
proves the gate still fails on a deliberately outdated pinned image and on an expired waiver.
Run it locally with `bin/lib/trivy.sh install` and `bin/lib/trivy.sh db <cache>`, then
`node bin/supply-chain-scan.mjs --app <app> --out <dir> --cache-dir <cache>`.

The publish workflow records what it attested in
`qualification/<app>.json#security`, committed by the catalog bot together with
`catalog.json`.

### Waiver details in the scan summary

The attested scan summary lists each waiver that applied as `{ id, repository, expires }`.
`bin/supply-chain-scan.mjs finalize --waiver-details on` also copies the waiver's `reason` and
`issue` from this file, so Hola can show why a finding is waived and link its tracking issue
(try-hola/hola `specs/023-catalog-supply-chain/contracts/scan-summary.md`, amendment A1). Because
they are copied, `reason` is at most 500 characters on one line with no control characters, and
`issue` is at most 200 characters with no spaces.

The switch is **on** since 2026-12-24: `WAIVER_DETAILS: 'on'` in the "Attest the SBOMs and the
scan summary" step of `build-and-publish.yml`, pinned by `bin/scan-summary.test.mjs` (`off` is
still the default without the flag). Hola accepts A1 from 0.11.0-rc.21, the
[oldest supported release](#oldest-supported-hola-0110-rc21); a Hola build that verifies scan
summaries but predates A1 would treat a summary carrying `reason` or `issue` as malformed and,
under the official `required` policy, refuse the bundle. Summaries attested while the switch
was off stay valid; they just show no reason. Turning it off again is a reviewed change to the
same two lines.

### Superseded-version data in the scan summary

A Hola server warns before installing an official version whose waived vulnerability a newer
catalog version fixes, refuses (except for the server's operator) when that finding is known to
be exploited, and tells an installed deployment when its update fixes one (try-hola/hola
`specs/024-superseded-vulnerable-versions`). Hola works out "fixed by" itself, from the verified
summaries of the two versions. It needs two more facts from this repository, carried in the
summary as amendment A2 (`specs/024-superseded-vulnerable-versions/contracts/scan-summary-a2.md`):

- **`notAffected`** on a waiver (optional): one VEX justification —
  `component_not_present`, `vulnerable_code_not_present`, `vulnerable_code_not_in_execute_path`,
  `vulnerable_code_cannot_be_controlled_by_adversary` or `inline_mitigations_already_exist` —
  saying the finding cannot affect this app. Hola then never warns about that waiver. Add it
  only after review, in the waiver's pull request; `bin/validate-waivers.mjs` rejects any other
  value.
- **`kev`**: which advisory ids the reviewed snapshot of CISA's Known Exploited Vulnerabilities
  catalog lists, among the scan's fixable CRITICAL and HIGH ids, its applied waiver ids and the
  ids of the app's previously recorded version (`qualification/<app>.json#security`). Ids, the
  snapshot's catalog version and date, and the feed's digest only.

The snapshot is `security/kev-snapshot.json` (`schemas/kev-snapshot.schema.json`). A maintainer
refreshes it with `node bin/kev-snapshot.mjs refresh` (or `--feed <saved copy>`), reviews the
diff and commits it; `node bin/kev-snapshot.mjs check` validates its shape, ordering and the
digest of its id list. The build never fetches the feed. A snapshot older than 30 days is shown
by Hola as dated; nothing changes with age.

`finalize --supersession-data on --kev-snapshot security/kev-snapshot.json
--previous-record qualification/<app>.json` emits both. The switch is **on** since 2026-12-24
(`SUPERSESSION_DATA: 'on'` in the same workflow step, pinned by `bin/scan-summary.test.mjs`);
off, the summary is byte-identical to before. With it on, a missing or invalid snapshot fails
the job, and `bin/scan-summary.test.mjs` fails any pull request that leaves it on without a
valid committed snapshot. Hola accepts A2 from 0.11.0-rc.21, the
[oldest supported release](#oldest-supported-hola-0110-rc21); a Hola build that verifies scan
summaries but predates A2 would treat a summary carrying either field as malformed and, under
the official `required` policy, refuse the bundle.

What this does not cover: a finding first listed as exploited after a version was published is
only known to a later summary whose own ids, or the previously recorded version's, include it — a
finding fixed two or more versions back is not checked again, and a re-run that finalizes the
version already recorded in `qualification/<app>.json` considers that version's ids, not the one
before it. Hola compares only the official catalog's own versions.

## Weekly rescan

`supply-chain-rescan.yml` (Mondays 03:37 UTC, or manually on `main`) pulls every bundle
`catalog.json` lists and scans its pinned images against the current database. For each app
with unwaived fixable CRITICAL or HIGH findings it keeps **one** tracking issue (label
`supply-chain-rescan`), updated in place, reopened if findings return, and closed when the
app is clean. It never unpublishes, re-tags, re-attests or changes the catalog, and holds no
package or signing permission. A reference it could not scan never closes an issue.

## Immutable versions

A published `:<version>` never changes bytes. `bin/push-oci-package.sh` builds the bundle
into a local OCI layout first and compares it with the registry:

- not published yet: copied up, then signed;
- identical (same digest, or the same files encoded by an older oras): **nothing pushed**,
  and the already-published digest is signed;
- different files: refused with `IMMUTABLE_VERSION … Bump the version.` (exit 3);
- the registry (the tag, or the published manifest) cannot be read: refused (exit 4).

`:latest` moves only for a release version published with moving tag `latest` (a pre-release
or moving tag `none` never touches it), and it is applied whether or not this run pushed: on
the identical path it is pointed at the already-published digest, so re-running a run whose
copy landed but reported an error still moves `:latest`. On that path nothing is written when
`:latest` already resolves to that digest, `:latest` is left alone when it holds a newer
release version (re-running an old run never moves it backwards), and a `:latest` that cannot
be read is refused (exit 4). `bin/push-oci-package.selftest.sh` covers each case against a
stub registry and runs on every pull request.

## When a publish fails

`catalog.json` is regenerated on `main` even when a publish leg failed, so the catalog has
to know which versions were really published. Its one test is the registry: a
`package.json` version is listed only when `ghcr.io/try-hola/<app>:<version>` exists when
`bin/build-catalog.sh` runs. The push is the step that creates that tag, and the step after
which `:latest` names the new bundle, so the line falls there:

- **Before the push** (the vulnerability gate refuses, the registry cannot be read): there
  is no tag, and nothing in the registry changed. The app keeps its previous `catalog.json`
  entry exactly as it was, or is left out if it had none (a new app whose first publish
  failed), so no install is sent to a tag that does not exist. The catalog is still committed for every
  other app, and the `build-catalog` job then fails, naming each app it held back.
- **After the push** (signing, build provenance, or the SBOM and scan attestations fail):
  the tag exists and, for a release version, `:latest` already points at the new bundle.
  The catalog lists the new version, so it never contradicts the registry. That bundle is
  not installable on a host that requires a signature or attestations, which refuses it
  with the missing evidence named rather than installing it unchecked; the publish leg is
  red until it is fixed. Reverting the entry instead would leave the catalog naming an older
  version while `:latest` names the new one, and would need a second catalog change once
  the re-run succeeds.

An `IMMUTABLE_VERSION` refusal is neither: the tag already holds the bytes published
earlier, and the catalog keeps listing that version as it was.

To recover, fix the cause, then publish again. A transient failure (the registry, Sigstore)
only needs **Re-run failed jobs** on that workflow run. A fix that lands on `main` without
touching the package's bundle files (a waiver in `security/waivers.json`) does not put the
package in the next run's matrix, and re-running the old run replays the old commit, so run
the workflow manually on `main` with that package. An image bump changes the bundle and so
publishes on its own merge. The push is idempotent: an identical bundle pushes nothing, its
digest is signed and attested again, and the catalog job that follows lists it.

The hold is not remembered anywhere: every regeneration checks the registry again, so a later merge of another app neither lists an
unpublished version nor clears the failure; that run's `build-catalog` job fails too until
the version is published. A version that will never be published is retired by moving
`package.json` back to the published version.

## Concurrent merges to main

Every push to `main` starts its own run, so merges landing seconds apart run side by side.
A run whose merge publishes nothing reaches `build-catalog` within a minute, while an
earlier run's publish legs may still be pushing; looking the version up then finds no tag,
holds the app back and fails the job for a version that was seconds from being published
(2026-12-23: runs 765 and 766, while run 764 published backrest, code-server and
hindsight). So `build-catalog` first runs `bin/await-main-runs.mjs`, which waits until,
for every other push or manual run of this workflow on `main`:

- an **earlier** run (lower run number) has completed, so catalog regenerations run one at
  a time and in order; and
- a **later** run has finished publishing (`detect-changes` and every `build-and-publish`
  leg complete, its `build-catalog` job created). Never its catalog job, which waits for
  this one, so the waits cannot form a cycle;
- and the newest commit on `main` that changes a bundle (`src/<app>/package.json`,
  `src/<app>/src/**`) is covered by a listed push run, so a merge whose run GitHub has not
  created yet is waited for too.

The catalog is then generated from the commit `main` was at when that held. Anything merged
after it has a later run, which regenerates after this one. The wait is bounded at 60
minutes; past that the job fails naming the runs it waited for, and the catalog is left to
the next run. Use **Re-run failed jobs** on that run once they finish, so the scan summaries
it attested are recorded.

The wait changes **when** the registry is read, never **what** counts as published: once it
returns, a version with no `:<version>` tag is held back and fails the job exactly as in
[When a publish fails](#when-a-publish-fails).

Why not a `concurrency` group: GitHub keeps at most one job or run waiting per group and
cancels the older waiting one when another arrives.

- On the **workflow** (or the publish jobs) that would lose publishes: `detect-changes`
  diffs each push's own `before..after` range, so a cancelled run's packages are in no
  other run's matrix.
- On the **`build-catalog` job** it loses no catalog state (the newer run regenerates from a
  newer `main`, and the bot commit is `[skip ci]`), but it loses the cancelled run's scan
  summaries: they are artifacts of that run, and only its own catalog job writes them to
  `qualification/<app>.json#security`. The previous group did exactly this whenever a
  third catalog job arrived while one was waiting.

Waiting cancels nothing. The commit step's loop (fetch `main`, re-apply the generated files
on top, push, retry) is still there for a package merge landing between generation and
push; catalog commits no longer race each other, because no other run's catalog job starts
until this run completes.

## Who can publish

- Fork pull requests **never** publish (excluded by repository and by the fork flag), so
  untrusted code never reaches a job that holds `packages: write` or an OIDC token.
- A manual run publishes only from `main`.
- Every action is pinned to a commit SHA; each workflow's token has no permissions by
  default and each job is granted only what it uses. Inputs reach shell steps only
  through `env:` and are checked against the package-name grammar first.
- Renovate is notify-only: updates wait on the Dependency Dashboard until a maintainer
  approves them (vulnerability-fix updates included, which Renovate would otherwise
  open immediately), and action updates stay digest-pinned.

## Release order and the signing backfill

1. Merge the change that introduced this signing. New publishes are signed from then on.
2. **Backfill:** run *Build and Publish Changed Packages* manually on `main` with the
   package field **empty**. Every package's current version is identical, pushes nothing, and
   gets signed with the `main` identity (stable and pre-release entries alike); a release
   version's `:latest` is also pointed at it if it is not there already.
3. Hola cuts its first release that checks official bundles.
4. Confirm from a hola checkout:
   `bun run --cwd packages/release artifacts check --catalog <this repo>/catalog.json`
   — every reference should be anonymously pullable and signed.

Pre-releases that only exist in the registry (published from a pull request, never merged)
are not in `src/`, so step 2 does not re-sign them. What re-signs one depends on when it was
published:

- **After this signing landed:** its own pull request run already signed it. If that failed,
  re-run the run (identical bytes: no push, signed with its `refs/pull/<n>/merge` identity).
- **Before it:** re-running an old run replays the workflow as it was then, which has no
  signing step, and a fresh run of the pull request builds it merged with today's `main`:
  either the bundle's bytes change and the version is refused as immutable, or the branch no
  longer merges and the run never starts. It cannot be signed as published. Publish the next pre-release from the pull request (signed on
  publish), and retire the unsigned one in `retired-versions.json`
  ([release-channels.md](./release-channels.md)) so hosts that require a signature are not
  offered a version they will refuse.

`remo` 0.11.0-beta.1 and 0.11.0-beta.2 were the pre-signing case and are retired that way.

## Catalog regeneration and review

`catalog.json` is still regenerated automatically on every merge to `main` (one run at a
time, see [Concurrent merges to main](#concurrent-merges-to-main)) and committed by
`github-actions[bot]`, after `bin/validate-catalog.mjs` re-checks it. The same commit writes
the `security` block of `qualification/<app>.json` for bundles the run attested, after
`bin/validate-qualification.mjs` re-checks the records. Everything else
reaching `main` should go through a reviewed pull request. Those are repository settings,
listed below for a maintainer; nothing in this repository can assert them.

## Maintainer settings (verify; not visible to automation without admin)

- [ ] A ruleset on `main` requiring a reviewed pull request and the `validate-catalog`
      check, with a **bypass for `github-actions[bot]`** so the catalog regeneration commit
      keeps landing. The bypass must cover `catalog.json` **and** `qualification/*.json`
      (the recorded scan summaries).
- [ ] Settings → Actions → General → Workflow permissions: **Read repository contents**
      (default token read-only).
- [ ] Secret scanning and push protection enabled.
- [ ] Every `ghcr.io/try-hola/<app>` package **public** (anonymous pull).
