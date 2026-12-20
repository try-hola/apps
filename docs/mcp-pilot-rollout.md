# MCP pilot rollout

Two bundles, **Omnigraph** and **Hindsight**, declare an MCP endpoint for Hola's MCP gateway
(try-hola/hola spec 002). MCP aggregation is **not shipped**: no Hola release reads the `mcp`
block yet. This page records how the two bundles reach the catalog without publishing early.

## What changed in the bundles

| | Omnigraph `0.2.0` | Hindsight `0.3.0` |
| --- | --- | --- |
| Gateway credential | a second actor `hola-mcp` with its own generated token, no cluster right; it reaches only graphs whose graph policy names it | the MCP-only token, generated; it cannot use REST but reaches **every** memory bank over MCP |
| Endpoints | `graphs` | `bank1`, `bank2`, `bank3`, each bound to a memory-bank setting |
| Direct `/mcp` on a **new** install | closed (`gateway-only`) | closed (`gateway-only`) |
| Direct `/mcp` on an **upgraded** install | stays open (`direct`) until the operator changes the setting | stays open (`direct`) until the operator changes the setting |
| Floor | `minHolaVersion` set to the Hola release that honours `mcp@1` and the platform changes below | same |

An upgraded install keeps its direct route through the manifest field `upgradeValue` on the
direct-route setting (see the [manifest reference](contributing/manifest-reference.md#defaultenv)).

## Order

1. **Hola release** with `mcp@1`, the gateway's per-target `Host`, and `defaultEnv` `upgradeValue`.
2. **Set the floors** in this repository: `MCP_MIN_HOLA_VERSION` in `bin/validate-manifest.mjs` and
   both bundles' `minHolaVersion`, to that release. Until it exists they hold a placeholder
   (`0.11.0`, above the newest release candidate) and the pull request stays a **draft**. The value
   is a merge blocker, never a guessed version.
3. **Owner approval.**
4. **Merge.** Merging publishes the two bundle versions to GHCR; a pre-release version would publish
   from the pull request itself, so the bundles carry release versions.
5. **Catalog regeneration** lists the two versions under `gatedVersions` for hosts below the floor
   and keeps the previous versions (Omnigraph `0.1.1`, Hindsight `0.2.1`) in `versions[]`, so an older
   host is never offered a bundle it cannot run (`bin/build-catalog.selftest.sh`, case 17).

## Checks

`bin/pilot-bundles.selftest.sh` (start-up wrappers, the closed-by-default `/mcp`, the credential lint),
`bin/validators.selftest.sh` (the allow-list guard, `upgradeValue`, service names) and
`bin/build-catalog.selftest.sh` run in CI. Install, upgrade, rollback and backup of the real bundles are
exercised on a disposable Hola host and recorded in each app's qualification record.

## Building the bundles locally (no publish)

A bundle is its loose files (`compose.yaml`, `manifest.json`, an icon) under `src/<app>/src/`.
To try one on a disposable Hola host, push it to a **throwaway local registry** with
`bin/push-oci-package.sh <app> <local-registry-path>` (the script needs `oras`) and point that host's
catalog at it. Never run it against `ghcr.io/try-hola`: merging the pull request is the only publish
path, and it needs the owner's approval.
