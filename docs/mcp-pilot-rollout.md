# MCP pilot rollout

Two bundles, **Omnigraph** and **Hindsight**, declare an MCP endpoint for Hola's MCP gateway
(try-hola/hola spec 002). The first Hola release that reads the `mcp` block is the release
candidate `0.11.0-rc.19` (try-hola/hola#769); no stable Hola release reads it yet. This page records
how the two bundles reach the catalog without publishing early.

## What changed in the bundles

| | Omnigraph `0.2.0` | Hindsight `0.3.0` |
| --- | --- | --- |
| Gateway credential | a second actor `hola-mcp` with its own generated token, no cluster right; it reaches only graphs whose graph policy names it | the MCP-only token, generated; it cannot use REST but reaches **every** memory bank over MCP |
| Endpoints | `graphs` | `bank1`, `bank2`, `bank3`, each bound to a memory-bank setting |
| Direct `/mcp` on a **new** install | closed (`gateway-only`) | closed (`gateway-only`) |
| Direct `/mcp` on an **upgraded** install | stays open (`direct`) until the operator changes the setting | stays open (`direct`) until the operator changes the setting |
| Floor | `minHolaVersion` `0.11.0-rc.20`: `0.11.0-rc.19` is the first Hola release that honours `mcp@1` and the platform changes below, and rc.20 is the first with try-hola/hola#779, which the MCP route needs under enforced app-network isolation | same |

An upgraded install keeps its direct route through the manifest field `upgradeValue` on the
direct-route setting (see the [manifest reference](contributing/manifest-reference.md#defaultenv)).

## Order

1. **Hola release** with `mcp@1`, the gateway's per-target `Host`, and `defaultEnv` `upgradeValue`.
   Done: `cli-v0.11.0-rc.19` contains try-hola/hola#769, and `cli-v0.11.0-rc.20` adds the fix for
   the MCP route under enforced app-network isolation (try-hola/hola#779).
2. **Set the floors** in this repository. `MCP_MIN_HOLA_VERSION` in `bin/validate-manifest.mjs` is
   `0.11.0-rc.19`, the first release that honours `mcp@1`, and stays there. Both bundles'
   `minHolaVersion` is `0.11.0-rc.20`, because on rc.19 Hola's public MCP route answered 502 under
   enforced app-network isolation (try-hola/hola#779, first fixed in `cli-v0.11.0-rc.20`). Hola orders
   versions by semver, so this pre-release floor admits rc.20, every later release candidate and the
   stable `0.11.0`, and refuses rc.19 and older.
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

On 2026-12-21 both bundles ran on a disposable Hola `cli-v0.11.0-rc.19` host, built with Docker
inside a CI container (not a VM, so the run does not qualify). The bundles were built from this
branch and pushed to a throwaway local registry. The published `0.1.1` and `0.2.1` came from GHCR.
The records hold each case, the digests and the commands (`local-docker` runs). The run found two
bundle defects, both fixed on this branch with self-test cases:

- Hindsight's nginx kept serving `/mcp` after a switch to `gateway-only`, because Compose did not
  recreate it.
- A restored or rolled-back Omnigraph copy refused to start on the source's `serve` lock.

It also found Hola defects, reported to the Hola repository and not fixed here. One of them: the
public MCP route answers 502 under enforced network isolation (try-hola/hola#779). Hola
`cli-v0.11.0-rc.20` carries the fix, so both bundles are now floored at `0.11.0-rc.20`.

On 2026-12-22 the same cases ran again on a disposable `cli-v0.11.0-rc.20` host, again built with
Docker inside a CI container (not a VM). Every gateway scenario went through the public MCP route
under enforced isolation and answered, and containers outside the `hola` network were still refused
by the gateway. The upgrade from the published `0.1.1` now shows the new release's harvested values
(try-hola/hola#781), and restore-on-install from a `0.1.1` source gives `0.2.0`'s values to untouched
harvested settings while keeping the operator's own (try-hola/hola#784). That host cannot reach
Sigstore, so it ran with `HOLA_SIGNATURE_POLICY=optional`, which rc.20 requires for the published
`ghcr.io/try-hola/*` bundles there. Signature verification itself was not run. The records hold the
cases (`local-docker` runs). A run on a VM, private ingress and signature verification are still owed.

## Building the bundles locally (no publish)

A bundle is its loose files (`compose.yaml`, `manifest.json`, an icon) under `src/<app>/src/`.
To try one on a disposable Hola host, push it to a **throwaway local registry** with
`bin/push-oci-package.sh <app> <local-registry-path>` (the script needs `oras`) and point that host's
catalog at it. Never run it against `ghcr.io/try-hola`: merging the pull request is the only publish
path, and it needs the owner's approval.

## Hangar

Hangar `2.0.0-rc.8` (Hangar 0.5.5, [apps#263](https://github.com/try-hola/apps/pull/263)) is the third
bundle on the allow-list in `bin/validators.selftest.sh`. It declares one endpoint, `hangar`
(`/mcp` on port 8000), authenticated with a generated bearer token, `HANGAR_AGENT_SERVICE_TOKEN`.
Hangar treats that token as a read-only service credential: it reads findings and fix plans, cannot
request verifications, open pull requests or reach an admin route, and is refused while agent access
is switched off inside Hangar. Its floor is `0.11.0-rc.20`, as for the two pilots.

Unlike the pilots, the bundle has **no direct-route setting**. It runs Hangar in platform mode
(`HANGAR_AGENT_AUTH=platform`): Hangar issues no agent tokens and accepts only the gateway's service
token, and since Hangar 0.5.5 it answers `/mcp` only to its own networks
(`HANGAR_AGENT_PLATFORM_PEERS=local`), without forwarding headers and addressed by its container IP,
which is how the gateway calls it. A request through the public route gets what any unknown page gets.
Refusing that route at Traefik is still left to Hola rather than built into each bundle. It ships on the `rc` channel from the pull
request and is qualified on the owner's Hola host before it graduates.
