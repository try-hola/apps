# Review checklist

For the author before opening a pull request that adds or changes a bundle, and for the
reviewer before approving it. CI checks the items marked **(CI)**; the rest need a person.

## Images

- [ ] Every image is pinned `tag@sha256:<digest>` (`node bin/check-registry.mjs --apps <app>`; the `image-pins` case).
- [ ] Every image is the upstream's official image, or one built in this repo under `images/`.
- [ ] Every image resolves anonymously and publishes `linux/amd64` (`node bin/check-registry.mjs --apps <app>`).
      An image without `linux/arm64` is a limitation in the record.
- [ ] No pinned image has a fixable CRITICAL advisory without a waiver **(CI: `supply-chain-check`)**; a new entry
      in `security/waivers.json` has a reason, an owner and an expiry ([waivers](../publishing-trust.md#vulnerability-gate-and-waivers)).
- [ ] A lockstep companion (Immich's Postgres) is exactly the one upstream pins for the primary's release, and stays Renovate-disabled **(CI)**.

## Compose

- [ ] No host ports, no host paths outside `${HOLA_APP_DATA}`, no Docker socket (a reviewer check: nothing in this repo's CI enforces it).
- [ ] Every stateful path is under `${HOLA_APP_DATA}`.
- [ ] Init work runs in a one-shot service, not a custom image.

## Manifest

- [ ] Validates **(CI: `validate-manifest`)**; `version` matches `package.json`.
- [ ] `ingress.service` and `port` are the service and port the app listens on.
- [ ] `auth` matches what the app really supports; secrets come from `defaultEnv` generators, not literals.
- [ ] `accepts: ["backup@1"]` if the app keeps data; a `backup` pre-hook for every database service, or a named gap.
- [ ] `backupExclude`, if any, names only re-creatable data: never a pre-hook's dump directory (or a parent of it), nothing a restore hook reads.
- [ ] Every `security.elevated` entry and every `provides` grant has a reason an operator can judge.
- [ ] `upgrade` reflects the hazards in the record's `upgradeAudit`; a one-way migration is a bundle major ([release policy](release-policy.md)).

## Qualification record

- [ ] `qualification/<app>.json` exists and validates **(CI: `validate-qualification`)**.
- [ ] The level is not above the evidence: Community for a new app; Verified only with a VM run at this bundle version **(CI)**.
- [ ] Every known problem is a limitation with an issue link and the right severity; a `blocking` one makes it Experimental **(CI)**.
- [ ] `backupCoverage` and `upgradeAudit` describe this bundle **(CI cross-checks backup coverage)**.
- [ ] No case is `pass` that nobody exercised; every other status has a reason **(CI checks the reason)**.
- [ ] A bump of a Verified app does not edit the old run; the catalog shows it as Community until a new VM run lands.

## Docs

- [ ] `src/<app>/README.md`: what you get at install, where the secrets are, how to upgrade, what does not work.
- [ ] The app is in the README's **Available apps** table **(CI: `check-docs`)**.
- [ ] `catalog.json` is not edited by hand (CI regenerates it on merge).
