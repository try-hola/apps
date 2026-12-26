# Security policy

This repository publishes the official Hola app catalog: Compose bundles, manifests and the
`catalog.json` index that every Hola install trusts by default. A vulnerability here (for
example, a bundle that escapes Hola's Compose policy, a leaked credential, or a tampered
publish workflow) can affect every operator.

## Reporting a vulnerability

**Do not open a public issue with vulnerability details.**

Report it privately through GitHub's
[private vulnerability reporting](https://github.com/try-hola/apps/security/advisories/new)
for this repository.

Private vulnerability reporting is enabled on this repository (checked 2026-12-24).

Please include the affected app (`src/<app>`) or workflow, the impact, and the steps to
reproduce.

## Scope

- **In scope:** bundle Compose files and manifests, `catalog.json`, the build and publish
  workflows, and bundle signing.
- **Out of scope:** vulnerabilities in the upstream applications themselves. Report those to
  the upstream project. We will update the bundle once a fixed upstream version exists.
- **The Hola platform** (server, CLI, dashboard): see
  [try-hola/hola](https://github.com/try-hola/hola/blob/main/SECURITY.md).

## What to expect

The maintainer, [@pofallon](https://github.com/pofallon), acknowledges every report within 7 days. Once a report is confirmed, we share a plan for the fix; we do not promise a fix date. We follow a 90-day coordinated-disclosure window.

This is the same commitment as the
[Hola platform](https://github.com/try-hola/hola/blob/main/SECURITY.md#what-to-expect).
