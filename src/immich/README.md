# immich

[Immich](https://immich.app) — a high-performance, self-hosted photo and video
management solution (a self-hosted alternative to Google Photos, with mobile apps,
automatic backup from your phone, facial recognition, and smart search) — packaged
for Hola.

## Layout (Hola app package format)

```
src/immich/
├── package.json        # name + version + OCI annotations
├── README.md
└── src/
    ├── compose.yaml    # Traefik-only: pinned images, no host ports, bind mounts
    └── manifest.json   # Hola defaults (ingress port, default env, volumes, auth)
```

- **No host ports** — Hola routes ingress through Traefik. `manifest.ingress.port`
  (**2283**) is the container port Traefik forwards to (Immich's web UI + API on
  the `immich-server` service); the validator rejects any `ports:` host publishing.
- **Pinned images** — every container pins a specific tag (the four runtime
  services on Immich release `v2.7.5`, plus the `immich-oidc-init` SSO sidecar on
  `mikefarah/yq:4.44.6`); the Postgres and Valkey images are pinned by digest
  exactly as Immich ships them. No `latest`.
- **Persistence** is bind-mounted under `${HOLA_APP_DATA}` (no top-level named
  volumes).

## Datastores

Immich is a multi-container stack:

- **`immich-server`** — the web UI + API (the ingress service, port 2283). The
  photo/video library lives in `${HOLA_APP_DATA}/library` (`/data`).
- **`immich-machine-learning`** — facial recognition and smart-search inference;
  its model cache lives in `${HOLA_APP_DATA}/model-cache`.
- **`immich-postgres`** — Postgres with the vector extension (VectorChord +
  pgvecto.rs) that Immich requires for smart search. Data in
  `${HOLA_APP_DATA}/postgres`.
- **`immich-redis`** — a Valkey (Redis-compatible) cache/queue, data in
  `${HOLA_APP_DATA}/redis`.

## Backup

The manifest declares `accepts: ["backup@1"]` plus pre/post hooks, so Hola dumps
the database before any snapshot of this app — its own pre-upgrade snapshot, and a
scheduled run by an installed backup provider (Backrest). The `preHook` runs
upstream's recommended dump inside `immich-postgres`:

```
pg_dump --clean --if-exists --dbname=immich --username=immich -f /backups/immich.sql
```

It runs under `umask 077` after removing any stale dump, so the file is readable only by
its owner (mode `0600`) while it exists. `/backups` is `${HOLA_APP_DATA}/backups`, so the
dump lands inside the data root the snapshot captures; the `postHook` removes it
afterwards. Copying
`${HOLA_APP_DATA}/postgres` while Postgres is running is crash-consistent at best,
so **`immich.sql` is the restorable copy of the database** — the library files
under `${HOLA_APP_DATA}/library` restore directly.

## Required configuration

| Env | Required | Notes |
| --- | --- | --- |
| `DB_PASSWORD` | yes (secret) | Password for the internal Postgres database. Generate one, e.g. `openssl rand -hex 32` (alphanumeric only). |

Everything else (DB host/user/name, Redis host) is wired internally in
`compose.yaml` and needs no input.

## Authentication (SSO via Immich's native OIDC — automatic)

This package uses `auth: { "mode": "native-oidc", … }`. When you deploy on a Hola
server with SSO enabled (Authentik, the default), Hola **provisions Immich's OAuth
client automatically and wires it in** — no clicking through the admin UI:

- Hola creates an Authentik OAuth2 application for Immich and registers all three
  redirect URIs Immich needs: the web login (`/auth/login`), web account-linking
  (`/user-settings`), and the **mobile** callback (`app.immich:///oauth-callback`).
  So SSO works in the **web app and the mobile apps** alike.
- Because Immich reads OAuth **only from a config file** (it has no OAuth env vars,
  and the admin UI is read-only while a config file is present), the wiring is a
  two-step, bundle-owned render: Hola drops the provisioned creds as a generic
  `${HOLA_APP_DATA}/oidc/oidc.json` (`auth.oidc.credentialsFile`), and the
  **`immich-oidc-init` sidecar** in this package renders them into
  `${HOLA_APP_DATA}/config/immich.json` **before `immich-server` starts**
  (`depends_on: service_completed_successfully`). The sidecar mounts only
  `${HOLA_APP_DATA}/oidc` (read-only) and `${HOLA_APP_DATA}/config`, never the
  data root: Hola refuses a bundle in which one bind source is inside another. Hola also injects
  `IMMICH_CONFIG_FILE` (via `auth.oidc.staticEnv`) only when SSO is provisioned.
  The config sets `autoLaunch: true`, so opening Immich **redirects straight to
  Authentik** (no "Login with Authentik" click): since you already have an
  Authentik session from the Hola dashboard, clicking the Immich tile lands you
  in the app, already signed in — the same first-use feel as the rest of the
  catalog. First-time SSO users are auto-registered (`autoRegister: true`).
  Keeping the Immich-specific config format in a bundle sidecar (not in Hola)
  follows the same pattern as Homepage's registry renderer (ADR 0002).
- **Admin by group.** Hola provisions an Authentik claim mapping (manifest
  `auth.oidc.roleClaim`) that emits `immich_role=admin` for members of the
  platform admin group (`hola-admins`), else `user`. Immich reads `roleClaim`
  at user creation, so a `hola-admins` member's **first** SSO login lands them as
  an Immich **admin with no manual promotion** — which also means the very first
  login on a fresh instance bootstraps the admin. (Immich applies the role claim
  only at creation, not on every login — a known upstream limitation, so plan
  admin membership before first sign-in.)
- This is **native OIDC, not a reverse-proxy forward-auth gate** — deliberately. A
  proxy auth gate would block Immich's mobile apps, public API, and external
  sharing. Native OIDC keeps all of those working (Immich issues its own
  session/API tokens after the OIDC login) and is the upstream-recommended SSO
  approach.

> **Emergency / local login.** Password login stays enabled. Because
> `autoLaunch` is on, reach the email/password form at
> `https://immich.<HOLA_BASE_DOMAIN>/auth/login?autoLaunch=0`.

### Upgrading from 2.1.6

No action needed, and no files move. Hola writes the credentials file at every deploy, the
upgrade included, before the stack starts, so the new `oidc/oidc.json` exists before the
sidecar runs; the rendered `config/immich.json` stays where it was. The `oidc.json` an earlier
version left at the data root is no longer read by any container.

### Without an SSO backend

If Hola is running with no auth backend, the OAuth client isn't provisioned: the
config file is never written and `IMMICH_CONFIG_FILE` stays unset, so Immich simply
falls back to its own email/password login with a fully editable settings UI. To
wire OIDC by hand in that case, see the upstream
[OAuth docs](https://docs.immich.app/administration/oauth/).

## Large uploads

The manifest declares `ingress.largeUploads: true`. On a Hola host whose stack
has the large-upload lane (try-hola/hola spec 015), this app's host gets a
one-hour request window instead of the platform's 60 s, so slow uploads finish.
On any other host the app installs and runs normally, with the 60 s window.
Hola adds no upload size limit either way; the app's own limit applies.

## Deploy

Once a Hola server is running, deploy this package with the CLI:

```bash
hola bundle deploy -p src/immich/src --app-id immich --port 2283
```

Or install it from the Hola web catalog once published.
