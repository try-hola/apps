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
`github-actions[bot]`, after `bin/validate-catalog.mjs` re-checks it. Everything else
reaching `main` should go through a reviewed pull request. Those are repository settings,
listed below for a maintainer; nothing in this repository can assert them.

## Maintainer settings (verify; not visible to automation without admin)

- [ ] A ruleset on `main` requiring a reviewed pull request and the `validate-catalog`
      check, with a **bypass for `github-actions[bot]`** so the catalog regeneration commit
      keeps landing.
- [ ] Settings → Actions → General → Workflow permissions: **Read repository contents**
      (default token read-only).
- [ ] Secret scanning and push protection enabled.
- [ ] Every `ghcr.io/try-hola/<app>` package **public** (anonymous pull).
