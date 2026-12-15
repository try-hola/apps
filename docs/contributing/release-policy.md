# Release and upstream-update policy

How a bundle version changes, and how upstream image updates reach the catalog.

## Bundle versions describe the Hola user's experience

A bundle's version (`package.json` and `manifest.json`, always equal) is semver about what
changes **for someone running the app on Hola**, not a copy of upstream's number:

| Change | Bump |
| --- | --- |
| A one-way data migration (the old image cannot run on the migrated data), a removed setting, anything that needs the operator to act | **major** |
| A new optional setting, a new contract accepted, a new upstream minor with no data hazard | minor |
| An upstream patch, a digest refresh, a manifest fix | patch |

A one-way migration is a bundle major even when upstream calls the release a patch: Hola
uses the major to force an acknowledgement before the promote (`upgrade.breaking`) and to
recommend or require a backup first (`upgrade.preUpgradeBackup`). The README's
[One-way data migrations are a bundle major bump](../../README.md#one-way-data-migrations-are-a-bundle-major-bump)
has the worked reasoning.

A pre-release version (`2.0.0-rc.1`) publishes from its pull request on its own channel and
never moves `:latest` ([release channels](../release-channels.md)). A published version
never changes bytes: fix a mistake with a new version.

## Upstream updates: Renovate is notify-only

[Renovate](../../renovate.json) watches every pinned image and opens a pull request when an
upstream publishes a new tag, **only after a maintainer approves it** on the Dependency
Dashboard. Nothing merges itself: `dependencyDashboardApproval` is on and `automerge` is
never true (`bin/validate-qualification.mjs` fails CI otherwise). A Renovate pull request
bumps only the image. Before merging it, the maintainer:

1. bumps the bundle version by the table above;
2. reviews the manifest's `upgrade` and `backup` blocks against upstream's release notes,
   and updates the record's `upgradeAudit`;
3. updates any lockstep companion (below);
4. leaves `catalog.json` alone — CI regenerates it on merge.

## Lockstep pins

A companion image that upstream pins per release of a primary moves only with that primary.
Today: `ghcr.io/immich-app/postgres` with `ghcr.io/immich-app/immich-server`. When bumping
`immich-server`, copy the Postgres image (tag and digest) from Immich's own
`docker/docker-compose.yml` for that release, and update the record's `lockstep` entry and
its `source` link. The companion is Renovate-disabled, and CI fails when the compose and the
record disagree.

## Qualification follows the version

A new bundle version has not been qualified. If the app was Verified, the catalog publishes
it as Community — with "Verified at <old>; bundle <new> has not been qualified" — the moment
the bump merges, until a new VM run at the new version is appended to the record. Do not
edit the old run, and do not re-declare a level the new version has not earned. See
[qualification](../qualification.md).
