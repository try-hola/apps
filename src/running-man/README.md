# running-man

[Running Man](https://github.com/get2knowio/running-man) — keep disposable,
native linux/arm64 GitHub Actions runners ready on your own Apple Silicon Mac,
for one trusted private repository, from a web dashboard — packaged for Hola.

On Hola this bundle runs the **dashboard and server only**. Jobs run on a
paired Mac: the Running Man worker on that Mac makes outbound HTTPS calls to
this server and starts each runner with the Mac's own Docker. Nothing on the
Hola host starts a container. Upstream's deployment notes for Hola are
[`docs/deploy/hola.md`](https://github.com/get2knowio/running-man/blob/main/docs/deploy/hola.md).

## Layout (Hola app package format)

```
src/running-man/
├── package.json        # name + version + OCI annotations
└── src/
    ├── compose.yaml    # one service: running-man
    └── manifest.json   # Hola defaults (ingress port, default env, auth, upgrade)
```

- **One service, no host ports** — Traefik routes to `manifest.ingress.port`
  (3000); the validator rejects any `ports:` host publishing.
- **No sidecar, no Docker socket, no privileged grant.** 0.1.x bundles ran a
  privileged Docker-in-Docker sidecar for runner pools; Running Man 0.4.0
  removed pools, so the sidecar and its consent are gone.
- **SQLite** under `${HOLA_APP_DATA}/data` (mounted at `/app/data`), the same
  path as 0.1.x. No named volumes.

## Settings

- **`APP_SECRET`** (generated) encrypts the GitHub App private key at rest. It
  is carried across upgrades; keep it, and back it up with the data, or Running
  Man cannot read the credential it stored.
- **`IDENTITY_SECRET`** (generated, see below) proves a request came through
  Hola's sign-in.
- `GITHUB_APP_PUBLIC` and `LOG_LEVEL` are optional (advanced).
- `SCALE_SETS` (advanced, off) switches on
  [runner scale sets](https://github.com/get2knowio/running-man/blob/main/docs/scale-sets.md),
  which are experimental. **Remove** every scale set in the dashboard before
  switching it off.

## Sign-in

`auth.mode: forward-auth`. Traefik sends every request to Authentik first and
then sets `X-authentik-username`, which Running Man reads as the operator
(`FORWARD_AUTH_HEADER`). Running Man has no login of its own.

**Only Hola admins can sign in.** Running Man treats everyone who gets through
the gate as an operator: they can connect GitHub, pair or revoke the Mac and
change how many runners it keeps. So the manifest limits the gate to Hola's own
`hola-admins` group (`auth.forwardAuth.allowedGroups`). To let someone in, add
them to `hola-admins` in Authentik.

The header alone is not proof: other containers on the shared ingress network
can reach the app directly and send any header. So the manifest declares
`auth.forwardAuth.identitySecretEnv: "IDENTITY_SECRET"`; Hola sends that value
as `X-Hola-Identity-Secret` on the signed-in route only, and Running Man
(`FORWARD_AUTH_SECRET_HEADER` / `FORWARD_AUTH_SECRET`) ignores the identity
header unless the secret matches. Hola strips client-sent copies of both
headers on every route.

**One exemption: `/worker/v1/`** (`auth.forwardAuth.bypassPaths`). The Mac
worker cannot follow an interactive sign-in; it authenticates on that path with
its own host token, and Running Man refuses a request without one (401). Every
other path, `/health` included, stays behind sign-in.

## Connecting GitHub and the Mac

1. Sign in and open **Settings** → **Connect GitHub**. Running Man registers a
   GitHub App for itself using `APP_URL` (`https://${HOLA_APP_HOST}`), and you
   install it on the repository it should serve.
2. Pair the Mac: follow upstream's
   [Mac worker](https://github.com/get2knowio/running-man/blob/main/docs/mac-worker.md)
   guide, pointing the worker at this app's URL. Whether the Mac trusts the
   host's certificate depends on how the Hola host's TLS is set up; a
   self-signed authority needs the worker's `--ca-cert`.

## Upgrading from 1.0.0-rc.22 (Running Man 0.15.1)

No setting, port, volume or database change (schema 12). Upgrade this app
first, then update each worker with **Update** on its host card.

## Upgrading from 1.0.0-rc.21 (Running Man 0.15.0)

No setting, port, volume or database change (schema 12). Upgrade this app
first, then update each worker with **Update** on its host card.

## Upgrading from 1.0.0-rc.20 (Running Man 0.14.2)

No setting, port, volume or database change (schema 12). Upgrade this app
first, then update each worker with **Update** on its host card.

## Upgrading from 1.0.0-rc.19 (Running Man 0.14.1)

No setting, port, volume or database change (schema 12). Upgrade this app
first, then update each worker with **Update** on its host card.

## Upgrading from 1.0.0-rc.18 (Running Man 0.14.0)

No setting, port, volume or database change (schema 12). Upgrade this app
first, then update each worker with **Update** on its host card.

## Upgrading from 1.0.0-rc.17 (Running Man 0.13.1)

No setting, port, volume or database change (schema 12). Upgrade this app
first, then update each worker with **Update** on its host card. The sandbox
kind of runner is experimental and stays off until it is turned on on a host;
see upstream's
[engine runners](https://github.com/get2knowio/running-man/blob/main/docs/engine-runners.md).

## Upgrading from 1.0.0-rc.16 (Running Man 0.13.0)

One new optional setting, `SCALE_SETS`, which is off. No port, volume or
database change (schema 12). The dashboard has a new look. Update each worker
with **Update** on its host card.

## Upgrading from 1.0.0-rc.15 (Running Man 0.12.0)

No setting, port or volume change, but a **database migration** (schema 11 to
12). An earlier version does not open the new database, so going back needs the
copy taken before the upgrade. The runner image gains `zip`, `wget`, `rsync` and
`file`; a host on the default image fetches it and starts nothing new until its
image check passes. Update each worker with **Update** on its host card in the
dashboard, which drains and resumes the host by itself. Runner scale sets are
experimental and stay off.

## Upgrading from 1.0.0-rc.14 (Running Man 0.11.1)

No setting, port or volume change, but a **database migration** (schema 10 to
11). An earlier version does not open the new database, so going back needs the
copy taken before the upgrade. The runner image gains a C compiler and `xz`; a
host on the default image fetches it and starts nothing new until its image
check passes. Update each worker once on its own machine
(`running-man-worker update --to 0.12.0 --wait`, with the host drained); later
versions can be installed from the dashboard.

## Upgrading from 1.0.0-rc.13 (Running Man 0.10.1)

No setting, port, volume or database change; 0.10.1 can open the same database.
Running Man now publishes its default runner image. An image named in
Settings → Runner image is kept.

## Upgrading from 1.0.0-rc.12 (Running Man 0.9.2)

No setting, port, volume or database change; 0.9.2 can open the same database.
An open dashboard now notices that its sign-in has ended.

## Upgrading from 1.0.0-rc.11 (Running Man 0.9.1)

No setting, port, volume or database change; 0.9.1 can open the same database.
The home page now shows every host, runner, account and repository.

## Upgrading from 1.0.0-rc.10 (Running Man 0.9.0)

No setting, port, volume or database change; 0.9.0 can open the same database.
Spend, waiting jobs and savings now count every repository served, so the
month's figure can rise.

## Upgrading from 1.0.0-rc.9 (Running Man 0.8.3)

No setting, port or volume change, but a **database migration** (schema 9 to
10). Copy the data first: 0.8.x cannot open the database afterwards, so that
copy is the only way back. Workers may be updated before, after or not at all;
an older one reads "not reported" for CPU and memory.

## Upgrading from 1.0.0-rc.8 (Running Man 0.8.1)

No setting, port, volume or database change. Copy the data first: once the
primary repository has been moved into a runner group, that copy is the clean
way back to 0.8.1.

## Upgrading from 1.0.0-rc.7 (Running Man 0.8.0)

No setting, port, volume or database change; 0.8.0 can open the same database.

## Upgrading from 1.0.0-rc.6 (Running Man 0.6.2)

No setting, port or volume changes. The database moves the GitHub App and its
repository into new tables on start (schema 9), so going back needs the copy taken
before the upgrade: a 0.6.x server on the migrated database shows first-run setup.
Do not create an App there. Paired hosts stay paired, and their 0.6.0 workers keep
working.

## Upgrading from 1.0.0-rc.5 (Running Man 0.6.0)

No setting, port or volume changes. The database gains one column on start, which
0.6.0 ignores. Paired hosts stay paired, and their 0.6.0 workers keep working.

## Upgrading from 1.0.0-rc.4 (Running Man 0.5.1)

No setting, port or volume changes. The database migrates on start and cannot go
back: returning to 0.5.1 means restoring a backup. Drain the paired Mac first; it
stays paired and becomes the first of several possible runner hosts.

## Upgrading from 1.0.0-rc.3 (Running Man 0.5.0)

No setting, port or volume changes, and no database migration. The change is in
the 0.5.1 Mac worker: runners are hardened by default, so `sudo` no longer works
in a job until `running-man-worker hardening off` is run on the Mac.

## Upgrading from 1.0.0-rc.2 (Running Man 0.4.0)

No setting, port or volume changes. The database migrates on start, and a paired
Mac worker keeps working. The GitHub App created by 0.4.0 lacks the new
**Variables: Read and write** permission, which only the cloud switch uses; add
it in GitHub without re-creating the App. `APP_SECRET` now also encrypts the
optional usage credentials, so keep it unchanged.

## Upgrading from 0.1.x

Bundle 1.0.0 is a breaking upgrade (`upgrade.breaking`, pre-upgrade backup
required):

- Pools are removed and their data is not migrated; the database migrates
  forward on start.
- The GitHub App created by 0.1.x lacks permissions this release needs: use
  **Settings → Re-create GitHub App**.
- Hola does not remove services a new release no longer declares, so the
  0.1.x `running-man-dind` container keeps running after the upgrade. Remove it
  by hand (`docker rm -f` on the app's `running-man-dind` container), then
  delete `${HOLA_APP_DATA}/dind-docker` and `${HOLA_APP_DATA}/dind-sock`.
  A fresh install has none of this.

## Publish

```bash
./bin/push-oci-package.sh running-man ghcr.io/try-hola apps
# → ghcr.io/try-hola/running-man:<version> as loose OCI file layers
```

A pre-release version (`1.0.0-rc.23`) publishes from its pull request on the
`rc` channel and never moves `:latest` ([release channels](../../docs/release-channels.md)).

## Deploy

```bash
hola install running-man --channel rc
```
