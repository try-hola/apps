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

`catalog.json` is still regenerated automatically on every merge to `main` and committed by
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
