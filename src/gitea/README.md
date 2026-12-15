# gitea

[Gitea](https://gitea.com) — a lightweight, self-hosted Git service — packaged for Hola.

## Layout (Hola app package format)

```
src/gitea/
├── package.json        # name + version + OCI annotations
└── src/
    ├── compose.yaml    # Traefik-only: prebuilt image, no host ports, named volume
    └── manifest.json   # Hola defaults (ingress port, default env, volumes)
```

- **No host ports** — Hola routes ingress through Traefik. `manifest.ingress.port`
  (3000) is the container port Traefik forwards to; the validator rejects any
  `ports:` host publishing.
- **SQLite** keeps it a single container. Swap to PostgreSQL by adding a `db`
  service and the matching `GITEA__database__*` env.
- `GITEA__server__ROOT_URL` is filled from `${HOLA_APP_HOST}` at deploy time. Since
  Gitea 28 it is the only source of the instance domain (`[server] DOMAIN` is
  ignored, [go-gitea/gitea#39400](https://github.com/go-gitea/gitea/pull/39400)).
- **Versioning.** Gitea dropped its `1.` prefix: **28.0.0 is the release after
  1.27.x** (it was 1.28 in development), not a jump of 27 majors
  ([release post](https://blog.gitea.com/release-of-28.0.0)). Its database
  migrations are one-way, so bundle 3.x **requires** a pre-upgrade snapshot: a
  rollback to a 1.27 bundle without restoring that data refuses to start.

## Authentication (SSO-only)

This package provisions OIDC (Authentik) via `manifest.auth` and locks the
instance down to SSO:

- `GITEA__service__DISABLE_REGISTRATION=true` — no self-service sign-ups.
- `GITEA__service__ENABLE_PASSWORD_SIGNIN_FORM=false` — the local
  username/password login form is hidden, so the only sign-in is the **OIDC
  (Authentik)** button ([go-gitea/gitea#32687](https://github.com/go-gitea/gitea/pull/32687),
  needs Gitea ≥ 1.23.1).
- `GITEA__oauth2_client__ENABLE_AUTO_REGISTRATION=true` — the first OIDC login
  creates the user automatically.
- `GITEA__oauth2_client__ACCOUNT_LINKING=auto` — an SSO login links to an
  existing local account only when that account matches the identity (same
  email as the provider's, or the same username derived from
  `preferred_username`). Since Gitea 28.3 that match is enforced; linking any
  other existing account asks for its password
  ([go-gitea/gitea#40121](https://github.com/go-gitea/gitea/pull/40121)).

### Git over HTTPS (use a token, not a password)

Gitea is `native-oidc`, **not** forward-auth — its Traefik route has no Authentik
gate, so Gitea applies its own auth per request. Git clone/push and the API are
**not** redirected into the SSO browser flow; they keep using Gitea's HTTP Basic
auth (which stays enabled — only the *web* login form is hidden).

But SSO users have no Gitea password, so authenticate git with a **personal
access token** as the password:

```bash
# Gitea UI → Settings → Applications → Generate New Token (repo scopes)
git clone https://<your-username>:<token>@gitea.<HOLA_BASE_DOMAIN>/owner/repo.git
# or omit the token and paste it when git prompts for a password
```

The `tea` CLI authenticates the same way (token over HTTPS). Note that SSH isn't
exposed (Traefik is HTTP-only; the validator forbids host ports), so **HTTPS +
token is the only remote git transport**.

### Admin via OIDC group claim

The provisioned OAuth source maps an Authentik **group** to Gitea **site admin**,
so you don't need the CLI to bootstrap an admin:

- `--group-claim-name groups` — read group names from the token's `groups` claim.
  Authentik's default `profile` scope mapping (which Hola attaches) emits the
  user's group names there.
- `--admin-group "hola-admins"` — members of the Hola-owned **`hola-admins`**
  group become Gitea site admins. Gitea re-evaluates this on every SSO login.

Hola provisions the `hola-admins` group and seeds your superuser(s) into it, so
your first SSO login lands you as a Gitea admin with no extra steps. The same
group governs dashboard admin (`HOLA_OIDC_ADMIN_GROUP`), so admin is consistent
across the platform. To use a different group, change `--admin-group` and add
your user to that group in your IdP.

**Emergency access.** Even if OIDC/groups are misconfigured, the instance keeps
`INSTALL_LOCK=true`, so the CLI still works:

```bash
# on the Hola host
docker exec -u git <gitea-container> gitea admin user create --admin ...
```

> Note: the group→admin flags are applied when the OAuth source is *created*.
> Deployments from before this version (or that already have an `authentik`
> source) need a re-provision, or a one-off
> `gitea admin auth update-oauth --id <n> --group-claim-name groups --admin-group "hola-admins"`.
> The `hola-admins` group is provisioned by the Hola server (≥ the release with
> try-hola/hola#168); on older servers, create the group and add your user in
> Authentik, or point `--admin-group` at an existing group.

## Actions (CI/CD)

This package ships a built-in **Gitea Actions** runner (`gitea-runner`), so
`.gitea/workflows` (and `.github/workflows`) run out of the box.

**How registration works.** Gitea Actions needs a runner registered against the
instance. Normally you copy a registration token from the web UI; instead Hola
injects one shared secret, `GITEA_RUNNER_REGISTRATION_TOKEN`, into **both**
services:

- On the **gitea** service, Gitea reads it at startup and seeds a *global*
  (instance-scoped) registration token — created on first boot, a no-op
  afterwards. The value **must be ≥ 32 characters** or Gitea won't start
  (`openssl rand -hex 32`). It's a plain env var read directly by Gitea, not a
  `GITEA__…` app.ini override.
- On the **gitea-runner** service, the same secret is used once to self-register;
  the resulting `.runner` credentials persist under
  `${HOLA_APP_DATA}/runner`, so restarts don't re-register.

The runner waits on Gitea's `/api/healthz` healthcheck so the token is seeded
before it connects.

**Run history expires.** Since Gitea 28, completed runs (with their jobs, logs
and artifacts) are deleted after 400 days by the `cleanup_action_runs` cron
([go-gitea/gitea#38855](https://github.com/go-gitea/gitea/pull/38855)). To keep
them forever, add `GITEA__actions__RUN_RETENTION_DAYS: "0"` to the `gitea` service.

**Runner version.** The runner image stays `gitea/act_runner:0.6.1` for now: it
still talks to Gitea 28 (the runner protocol negotiates capabilities), but
upstream renamed the project to **Gitea Runner** (`gitea/runner`, now 5.x) and
`act_runner` receives no further releases. Moving to `gitea/runner` is a separate
upgrade with its own breaking changes.

**Why Docker-in-Docker (and `privileged`).** Hola is Traefik-only with **no host
ports**, and the compose validator also **rejects any bind mount outside
`${HOLA_APP_DATA}`** — including `/var/run/docker.sock`. So the common "mount the
host Docker socket" runner pattern is not available here. The runner therefore
uses the **`-dind`** image, which runs its *own* Docker daemon inside the
container; that requires `privileged: true`. Job containers run inside the
runner, isolated from the host's Docker.

> **Trust note.** A `privileged` container is a meaningful grant — privileged
> code in the runner can escape to the host. Treat the Actions runner like any
> CI executor: only run workflows you trust. (This is *more* isolated than the
> host-socket pattern, which would hand jobs full control of the host's Docker.)
>
> The manifest declares it (`security.elevated`, type `privileged`, service
> `gitea-runner`), and Hola asks an administrator to consent to
> `privileged:gitea-runner` at install (`--accept-elevated privileged:gitea-runner` on the
> CLI). Hola refuses to start a privileged service nobody consented to.

**Rootless hardening (optional).** To drop in-container root, switch the image to
`gitea/act_runner:0.6.1-dind-rootless`. It runs as UID 1000, so you must ensure
`${HOLA_APP_DATA}/runner` is writable by that UID (the rootless image won't
`chown` a server-created bind dir for you) — otherwise registration fails on
first boot.

**No Actions?** Remove the `gitea-runner` service and the
`GITEA_RUNNER_REGISTRATION_TOKEN` env from the `gitea` service (per-app compose
profiles aren't supported yet — try-hola/hola#162 — so the runner is otherwise
always on). Gitea itself keeps the Actions UI; workflows just stay queued with no
runner.

## Publish

```bash
./bin/push-oci-package.sh gitea ghcr.io/try-hola apps
# → ghcr.io/try-hola/gitea:1.0.0 (+ :latest) as loose OCI file layers
```

## Deploy

Once a Hola server is running, deploy this package with the CLI (works today,
reads `compose.yaml` directly):

```bash
hola bundle deploy -p src/gitea/src --app-id gitea --port 3000
```
