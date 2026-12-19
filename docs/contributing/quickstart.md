# Contributor quickstart: your first catalog app

This walks a new bundle from nothing to a pull request. Everything it asks you to run is
also run in CI, against the sample bundle in [`examples/hello-hola/`](../../examples/hello-hola/),
so if a command here stops working, CI goes red first.

You need Node.js 22+, `jq`, and network access to npm (the validators fetch `ajv-cli`
with `npx` on first use). You do not need Docker, a registry login or a Hola host.

## 1. Look at the sample

[`examples/hello-hola/`](../../examples/hello-hola/) is a complete, minimal bundle: one
service, pinned by digest, with ingress and SSO, and a qualification record. It lives
outside `src/`, so it is never published to the catalog.

```bash
node bin/validate-manifest.mjs examples/hello-hola/src/manifest.json
node bin/validate-qualification.mjs --record examples/hello-hola/qualification.json --bundle examples/hello-hola
```

Both print `OK`.

## 2. Scaffold

```bash
./bin/create-package.sh <name>
```

creates `src/<name>/` with `package.json`, `src/compose.yaml` and `src/manifest.json`.
`<name>` is the app id: lowercase letters, digits and dashes.

## 3. Write the compose file

`src/<name>/src/compose.yaml`:

- **Pin every image by tag and digest**: `image: repo/app:1.2.3@sha256:<digest>`. Find the
  digest with `docker buildx imagetools inspect repo/app:1.2.3`, or run
  `node bin/check-registry.mjs --apps <name>` once the compose names the tag.
- **No host ports.** Hola's front door reaches the service on the compose network.
- **Persist under `${HOLA_APP_DATA}`**: `- ${HOLA_APP_DATA}/data:/data`. That directory is
  what backup, restore and uninstall act on.
- Use the upstream image as published. If it needs a first-run step, add a one-shot init
  service rather than a custom image.

## 4. Write the manifest

`src/<name>/src/manifest.json` tells Hola how to run and show the app. Every property is in
the [manifest reference](manifest-reference.md). At minimum: `name`, `version`, `title`,
`description` and `ingress` (the service and port Hola routes to).

Then, as they apply:

- SSO: declare `auth` and include `auth@1` in `accepts`. Use `forward-auth` to put Hola's
  login in front of the app, or `native-oidc` when the app speaks OIDC. For apps with their
  own login and no SSO, omit `auth`.
- Data: `accepts: ["backup@1"]` for any app with data worth keeping, and a `backup` block
  with a pre-hook for each database service.
- Elevated permissions: `security` — each is shown to the operator for consent.
- Upgrades: `upgrade` when a version migrates data one way or needs a backup first.

```bash
node bin/validate-manifest.mjs src/<name>/src/manifest.json
```

## 5. Write the README

`src/<name>/README.md`: what you get at install, where the generated secrets are, how to
upgrade, and what is known not to work. The `documentation` qualification case checks
exactly this.

## 6. Write the qualification record

Copy [`examples/hello-hola/qualification.json`](../../examples/hello-hola/qualification.json)
to `qualification/<name>.json` and adjust it. A new app is **Community**: say so in
`levelReason`, list what you know does not work under `limitations`, fill `upgradeAudit`
and `backupCoverage` from your manifest and compose, and give it one run. A desk-review run
— what you checked by reading the files — is enough to start.

Then record a registry run, which adds the pull, pin and architecture checks:

```bash
node bin/check-registry.mjs --apps <name> --record "$(date -u +%F)"
```

Never mark a case `pass` you did not exercise, and never mark an app Verified: that needs a
run on a real Hola host ([qualification](../qualification.md)).

## 7. Run every check

```bash
npm ci
npm run format:check
node bin/validate-manifest.mjs
node bin/validate-qualification.mjs
node bin/check-docs.mjs
```

and add your app to the **Available apps** table in the [README](../../README.md)
(`check-docs` fails until you do).

## 8. Open the pull request

Work through the [review checklist](review-checklist.md) and the
[release and upstream-update policy](release-policy.md), then open the pull request. Do not
edit `catalog.json`: CI regenerates it when the pull request merges.
