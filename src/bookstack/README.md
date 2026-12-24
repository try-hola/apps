# bookstack

[BookStack](https://www.bookstackapp.com) ([source](https://codeberg.org/bookstack/bookstack),
mirrored at [GitHub](https://github.com/BookStackApp/BookStack)) — a self-hosted wiki
and documentation platform organised as shelves, books, chapters and pages — packaged
for Hola.

> **Untested on a host.** This bundle was written and checked against upstream's
> source and the registries; it has not yet been installed on a real Hola host.
> Its qualification level is **Community** — see
> [`qualification/bookstack.json`](../../qualification/bookstack.json).

## What you get

| Service | Image | Role |
| --- | --- | --- |
| `bookstack` | `ghcr.io/linuxserver/bookstack:v26.12-ls305` (digest-pinned) | PHP app + nginx, the ingress service (port **80**) |
| `bookstack-admin-init` | same image as `bookstack` | One-shot: replaces the upstream default admin password with `BOOKSTACK_ADMIN_PASSWORD`, then exits |
| `bookstack-db` | `mariadb:11.8.10` (digest-pinned, MariaDB LTS) | Database, private to the app |

**Why the LinuxServer.io image:** BookStack publishes no Docker image of its own. Its
[installation docs](https://github.com/BookStackApp/website/blob/main/content/docs/admin/installation.md#docker)
list community images and name LinuxServer.io's first; that image's own docs pair it
with a MariaDB database. The database here is the official `mariadb` image rather
than LinuxServer's, for its built-in healthcheck and `mariadb-dump`. Both images
publish `linux/amd64` and `linux/arm64`.

No host ports: Hola routes `https://bookstack.<base domain>` through Traefik to
port 80, and `APP_URL` is set to that address from Hola's `${HOLA_APP_HOST}` token.

### Persistence (all under `${HOLA_APP_DATA}`)

| Host path | Container path | Holds |
| --- | --- | --- |
| `config/` | `/config` | The generated `.env`, uploaded images and attachments (`www/images`, `www/files`, `www/uploads`), themes, logs |
| `mysql/` | `/var/lib/mysql` | MariaDB data files |
| `backups/` | `/backups` (db) | The pre-backup dump, present only during a backup |

## Install-time settings

| Variable | Default | Notes |
| --- | --- | --- |
| `BOOKSTACK_APP_KEY` | generated (32 random bytes, padded standard base64) | Laravel's encryption key; the image refuses to start without one. Hola generates it (`generate.kind: "base64-standard"`) and the compose file hands it to BookStack as `base64:<key>`. Not used while `APP_KEY` is set. Keep it: a new key signs everyone out and makes saved MFA secrets unreadable. |
| `APP_KEY` | empty | The key of an install made before bundle 0.2.0 (32 hex characters), which Hola carries through the upgrade. When set, it wins over `BOOKSTACK_APP_KEY`. Never clear or change it on an install that has it — see [Upgrading](#upgrading). A `base64:…` key from the image's `appkey` command is also accepted here. |
| `BOOKSTACK_DB_PASSWORD` | generated | MariaDB password for the `bookstack` user, shared by both containers. Only read when the database is first created — changing it later breaks the connection. |
| `BOOKSTACK_ADMIN_PASSWORD` | generated (32 hex characters) | Password given to the upstream default admin, `admin@admin.com`, on first start. Read it from the app's settings in Hola. Only applied while that account still has the upstream password `password`; once you change it in BookStack, this setting is ignored. |

MariaDB's root password is random (`MARIADB_RANDOM_ROOT_PASSWORD`) and printed once in
the `bookstack-db` log; nothing in this bundle needs it.

## Sign-in

### With Hola SSO (native OIDC)

When Hola SSO is configured, Hola registers an OIDC client in Authentik and injects:

- `AUTH_METHOD=oidc` — BookStack's email/password login is **replaced** by
  "Login with Hola SSO".
- `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` and
  `OIDC_ISSUER_DISCOVER=true` (endpoints and keys come from
  `<issuer>/.well-known/openid-configuration`).
- Redirect URI `https://bookstack.<base domain>/oidc/callback`, registered by Hola.
- Group sync: `OIDC_USER_TO_GROUPS=true`, `OIDC_GROUPS_CLAIM=groups`
  (Authentik's `profile` scope carries the user's group names).

**Who becomes admin.** BookStack matches group names to roles. After deploy, Hola
runs a one-time setup in `bookstack-db` that adds `hola-admins` to the Admin role's
*External Authentication IDs* (keeping `admin`, so a group literally named `admin`
still matches). Members of Hola's `hola-admins` group therefore get the Admin role
on their first SSO login. The setup is skipped when `hola-admins` is already there,
and puts it back on the next deploy if someone removes it.

**Everyone else gets no role at first.** BookStack gives new SSO users the
"Default user role after registration", which a fresh install leaves unset, so they
can sign in but see nothing. As an admin, set it under **Settings → Registration →
Default user role after registration** (e.g. Viewer or Editor), or give users roles
by hand. `OIDC_REMOVE_FROM_GROUPS=false`, so roles you assign by hand are kept;
the flip side is that removing someone from `hola-admins` does not take the Admin
role away in BookStack — do that by hand too.

BookStack needs RS256-signed ID tokens, which is what Hola's Authentik provider
issues.

### Without Hola SSO

BookStack keeps its own email/password login and creates a default admin,
`admin@admin.com`, on first start with the well-known password `password`. The
`bookstack-admin-init` one-shot waits for that account to be created and replaces
its password with the generated `BOOKSTACK_ADMIN_PASSWORD`, so it is never reachable
with the upstream default after install completes. It changes the password only if it is
still `password`, so re-running it never undoes a change you made. Sign in as
`admin@admin.com` with the generated password, then change the account's email
(or create your own admin and delete it).

There is a short window between BookStack's first start and the one-shot finishing
(seconds, normally) in which the upstream default works.

(With SSO on, that default account still exists but cannot sign in, because
password login is disabled.)

## Backup and restore

`accepts: ["backup@1", "restore@1"]` with database hooks, the same pattern as
paperless-ngx's Postgres hooks:

- **preHook** (in `bookstack-db`):
  `mariadb-dump --single-transaction --no-tablespaces … --result-file=/backups/bookstack.sql bookstack`
  — a transaction-consistent dump inside the data root, so the snapshot captures it.
  It runs under `umask 077` after removing any stale dump, so the file is readable only
  by its owner (mode `0600`) while it exists.
- **postHook**: removes the dump.
- **restore**: discards the restored `mysql/` directory (a file copy of a live
  database is only crash-consistent), lets MariaDB initialise an empty database with
  the install's credentials, and loads `bookstack.sql` into it. Uploaded files under
  `config/` restore as plain files.

The restored app needs the same key it was backed up with (`APP_KEY` if the install
has one, otherwise `BOOKSTACK_APP_KEY`) for MFA secrets and other encrypted values to
stay readable.

## Upgrading

**0.1.x → 0.2.0: the encryption key.** Before 0.2.0, Hola generated `APP_KEY` as 32
hex characters. From 0.2.0 a new install gets a full 32-byte key in Laravel's
`base64:` form instead, generated by Hola as `BOOKSTACK_APP_KEY` (which needs Hola
0.11.0-rc.19 or later; older hosts keep being offered 0.1.1). An existing install
keeps its key: Hola carries the value of every setting the running version declares
through an upgrade, so `APP_KEY` arrives in 0.2.0 unchanged, and the compose file uses
`APP_KEY` whenever it is set (`${APP_KEY:-base64:${BOOKSTACK_APP_KEY}}`). The upgrade
also generates a `BOOKSTACK_APP_KEY` for that install, which stays unused. Nothing to
do — but **do not clear or change `APP_KEY` afterwards**: BookStack would switch to the
other key, sign everyone out and lose every saved MFA secret.

The LinuxServer image runs `php artisan migrate` on every start, so a newer BookStack
migrates the database forward and the old version cannot run on it afterwards; the
manifest requires a pre-upgrade backup (`preUpgradeBackup: "required"`). Read
BookStack's [update notes](https://www.bookstackapp.com/docs/admin/updates/) and the
release notes before bumping. `MARIADB_AUTO_UPGRADE=1` runs `mariadb-upgrade` when a
newer MariaDB image starts on older data files; stay within the 11.8 LTS line unless
you have read MariaDB's upgrade notes.

## Known limitations

- Without Hola SSO the upstream default admin `admin@admin.com` exists; its password
  is replaced with a generated one shortly after first start, so the upstream
  `password` works only during that first-start window.
- New SSO users have no role until an admin sets the default registration role.
- Demoting someone in Hola does not remove BookStack's Admin role.
- Uploads are capped at 100 MB by the image's PHP settings, and Hola's front door
  allows 60 s per request, so large uploads over slow links can time out.

## Publish

```bash
./bin/push-oci-package.sh bookstack ghcr.io/try-hola apps
```
