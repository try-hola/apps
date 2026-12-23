# Qualification: how well each catalog app is known to work

Every app in the official catalog has a qualification record at
`qualification/<app>.json`. It says how well the app is known to work on Hola, what is
known not to work, and the dated runs that back both. Hola shows the level as a badge in
the catalog (dashboard, CLI, API), with the date, the limitations and a link to the record.

The level is **display-only**. No install, upgrade or policy decision reads it. It is there
so an operator can decide whether to trust an app with their data, not to gate anything.

Criteria version: **1** (`criteriaVersion` in every record). Changing a rule below raises it.

- Shape: [`schemas/qualification.schema.json`](../schemas/qualification.schema.json).
- Rules a schema cannot express: [`bin/validate-qualification.mjs`](../bin/validate-qualification.mjs),
  run in CI with its self-test.
- Background and decisions: try-hola/hola `specs/017-catalog-qualification/`.

## Levels

| Level | Means | Needs |
| --- | --- | --- |
| **Verified** | Installed, used, upgraded, backed up and restored on a real Hola host, at this bundle version, with nothing failing. | A *qualifying run* (below) at the current bundle version, every flagship scenario `pass`, the latest run has no `fail`, no `blocking` limitation. |
| **Community** | Packaged to the catalog's standards and checked mechanically, but not yet proved end to end on a host. The level every bundle starts at. | A valid record. |
| **Experimental** | Known to break in a way an operator will hit. | A `blocking` limitation, or a `fail` in the latest run. Either one forces Experimental. A maintainer may also declare it for a `degraded` limitation; an `informational` one alone is not a reason. |

**A qualifying run** is one with `environment.kind` `vm` (a disposable host running a real
Hola release), a recorded `bundleDigest`, a `platform.release` that names a Hola release
(`0.12.0`, `v0.12.0`, `cli-v0.12.0-rc.1` — not `local` or a branch), `os` and `arch`, and
every one of the 15 cases `pass` or `not-applicable`. Nothing else can carry Verified: not manifest CI,
not a registry check, not a local Docker run, not a dry run, not a desk review.

### What lowers a level without anyone editing the record

The level a host shows is never higher than the evidence supports *for what it is running*:

- **A new bundle version.** `bin/build-catalog.sh` publishes a record declared `verified`
  as `community` when its qualifying run is for an older bundle version, with
  `declaredLevel: "verified"` and `invalidated: "Verified at 1.3.0; bundle 1.4.0 has not
  been qualified"`. The badge drops the moment the new bundle merges.
- **Evidence that contradicts the declared level.** `bin/build-catalog.sh` applies the
  level rules above itself, not only the pull-request validator: a `blocking` limitation
  or a `fail` in the latest run publishes `experimental`, and a `verified` record with a
  scenario that has not passed publishes `community`, each with `declaredLevel` and an
  `invalidated` reason.
- **A different Hola release.** A Hola server shows a Verified app as Community when the
  run's `platform` major.minor is not the one it is running, or when it cannot tell what
  it is running, and says it was Verified.

Raising a level is always a pull request that adds a run.

## Statuses

Each case in a run has one status. Anything other than `pass` needs a `reason`.

| Status | Means |
| --- | --- |
| `pass` | Exercised and worked. Never in a `dry-run`; in a `registry-api` or `desk-review` run, only for `anonymous-pull`, `image-pins`, `architecture` and `documentation` (the other cases need a running host). |
| `fail` | Exercised and did not work. Must name a `limitation` (by id) or an issue — for a case and for a flagship scenario alike. |
| `skipped` | Started but not exercised to the end (the harness restarted the app but did not check the data). |
| `not-applicable` | Cannot apply to this app (no auth block, nothing elevated). Counts as passing. |
| `not-run` | Applies, but this run did not exercise it. |
| `blocked` | Could not be exercised for a reason outside the app (a registry unreachable from the machine, a bundle not published yet, a prerequisite readiness task). |

## The cases

Every run records all fifteen.

### `anonymous-pull`

The published bundle (`ghcr.io/try-hola/<app>:<version>`) and every image its compose names
resolve from their registries without credentials. A host must never need a login to
install a catalog app. `bin/check-registry.mjs` measures it.

### `image-pins`

Every image in `src/compose.yaml` is pinned `tag@sha256:<digest>`. A tag alone can move
under an installed app. `bin/check-registry.mjs` measures it.

### `install`

The bundle installs on a fresh host and its containers become healthy within the harness
timeout (`bin/vm-catalog-test` install stage).

### `ingress`

The app answers at `https://<app>.<base domain>` through Hola's front door with a non-error
status (`bin/vm-catalog-test` verify stage).

### `auth`

When the manifest puts Hola SSO in front of the app, signing in works in the mode it
declares (`forward-auth`, `native-oidc`, or a `forward-auth` fallback). `not-applicable`
when there is no auth block, or mode `none` with no fallback (the app keeps its own login).

### `initialization`

The first-run path a new operator follows works: the generated secret is where the README
says, the admin account can be created, the one-shot init service exits cleanly.

### `persistence-restart`

Data written through the app survives a container restart and a host reboot.

### `upgrade`

Promoting from the previous published bundle version, with data in place, completes; the
app comes up and the data is still there. The upgrade hazards in the record's
`upgradeAudit` say what to try.

### `uninstall-reinstall`

Uninstalling and installing again works, and what the README says about data left behind
is true.

### `backup`

When the manifest accepts `backup@1`, a backup completes and its database pre-hooks run
(`backupCoverage` lists which services are hooked).

### `restore`

When the manifest accepts `backup@1`, restoring that backup returns the data.

### `privileges`

Every elevated permission the manifest requests (`security.elevated`), every provider
grant it takes (`provides`) and every capability it reads (`consumes`) is shown to the
operator at install, and the app works with exactly those. `not-applicable` when it
requests nothing.

### `resources`

Memory and CPU at idle, after first use, are recorded and fit the host sizes the docs
recommend.

### `architecture`

Every image publishes `linux/amd64`. `linux/arm64` is noted in the reason; its absence is a
limitation, not a failure.

### `documentation`

The app's README says what you get at install, where the secrets are, how to upgrade and
what is known not to work.

## A record

```jsonc
{
  "app": "immich",
  "criteriaVersion": 1,
  "level": "community",
  "levelReason": "Why this level, in a sentence or two.",
  "flagship": true,                       // true exactly for the eight flagship apps
  "limitations": [
    { "id": "url-default-placeholder", "summary": "What the operator will notice.", "severity": "informational",
      "issues": ["https://github.com/try-hola/apps/issues/84"], "mitigation": "optional" }
  ],
  "upgradeAudit": {                       // hazard taxonomy H1–H8: try-hola/hola#284
    "datastores": ["postgres:immich-postgres"], "hazards": ["H1", "H3"],
    "metadata": "partial",                // complete | partial | none-needed | missing
    "notes": "…", "issues": ["https://github.com/try-hola/apps/issues/45"]
  },
  "backupCoverage": {                     // checked against the bundle
    "accepts": true, "databaseServices": ["immich-postgres"], "hookedServices": ["immich-postgres"],
    "gaps": []                            // "<service>: why" for every unhooked database
  },
  "lockstep": [ { "primary": "…:v3.4.1", "companion": "…@sha256:…", "source": "https://…" } ],
  "scenarios": [ { "id": "upload-persists", "title": "…", "area": "persistence",
                   "status": "not-run", "date": "2026-12-15", "reason": "…" } ],
  "runs": [ { "id": "2026-12-15-registry", "date": "2026-12-15", "bundleVersion": "2.1.4",
              "bundleDigest": null, "bundleDigestReason": "…", "platform": { "release": null, "reason": "…" },
              "os": null, "arch": null, "environment": { "kind": "registry-api", "description": "…" },
              "command": "node bin/check-registry.mjs --record 2026-12-15", "harnessRef": "…",
              "cases": { "anonymous-pull": { "status": "pass" }, "…": {} } } ]
}
```

Severity: `blocking` (an operator will hit it and lose work or access; forces Experimental),
`degraded` (a feature does not work, the app does), `informational` (worth knowing before
installing).

Runs are **append-only**. A new run is added; an old one is never edited, so the record is
the history. The latest run is the one with the latest date (the last of a same-day tie).

### Flagship apps

Gitea, Immich, Paperless-ngx, Mealie, Backrest, Homepage, Dozzle and Omnigraph carry the
launch story. Their records also list `scenarios` — named end-to-end checks beyond the
matrix — and must cover at least `persistence`, `backup-restore`, `auth` and `upgrade`. A
scenario that needs another readiness task names it in `dependsOn` and cannot `pass`
without `dependencyEvidence`. A `fail`ed scenario names a `limitation` (by id) or `issues`, as a failed case does.

### Lockstep pins

Some companion images may move only with their primary: Immich's Postgres is the image
upstream pins for each `immich-server` release. The record pins the pair, the validator
checks the compose runs exactly that pair, and the companion stays Renovate-disabled.

## The `security` block

Optional, and written only by the catalog bot on `main`: what the publish workflow scanned
and attested for one bundle version and digest (images and platforms, counts by severity,
fixable CRITICAL and HIGH advisory ids, database snapshot, waivers applied). It does not
change a level and is not edited by hand. The validator checks that it covers the images the
compose pins and lists only waivers that exist; a block for an older version is reported as
stale. See [publishing-trust.md](./publishing-trust.md#sbom-and-scan-attestations).

## Recording a run

**Registry run** (anywhere with network): records `anonymous-pull`, `image-pins` and
`architecture` for every app, the rest `not-run`.

```bash
node bin/check-registry.mjs                      # report only
node bin/check-registry.mjs --record 2026-12-15  # append a run to every record
```

Recording twice on the same day appends a second run (`2026-12-15-registry-2`); an
existing run is never replaced.

A bundle version that is merged but not yet published reports `blocked`, not `fail`:
CI publishes it on merge.

**VM run** (the only run that can qualify): in try-hola/hola, on a disposable Proxmox VM,

```bash
bin/vm-catalog-test --lifecycle --qualification-out ./rows <apps…>
```

writes one run per app in this format (see try-hola/hola `docs/MCP_VM_TESTING.md`). The
harness covers `install`, `ingress`, `persistence-restart` (restart only) and
`uninstall-reinstall` (uninstall only); add what you exercised by hand, with evidence, and
append the run to the record in a pull request.

Then:

```bash
node bin/validate-qualification.mjs
```
