# Nextcloud

[Nextcloud](https://nextcloud.com) is a self-hosted file sync and share platform:
web file browser, desktop and mobile sync clients, WebDAV, calendars and contacts
(CalDAV/CardDAV), and an app store for everything else. Packaged for Hola from the
official [`nextcloud`](https://github.com/nextcloud/docker) Docker image (Apache
variant), with PostgreSQL and Redis, following upstream's own compose example.

## What you get at install

| Service | Image | Role |
| --- | --- | --- |
| `nextcloud` | `nextcloud:35.0.4-apache` | Apache + PHP + Nextcloud. The ingress service (port 80). |
| `nextcloud-cron` | same image | Upstream's `/cron.sh`: runs `cron.php` every 5 minutes as `www-data` (background jobs: file scans, previews, notifications, trash/version expiry). |
| `db` | `postgres:18.7-alpine` | The database (PostgreSQL 18, the version Nextcloud 35 recommends). |
| `redis` | `redis:8.12.2-alpine` | Memory cache, transactional file locking and PHP sessions. |

All four images publish `linux/amd64` and `linux/arm64`.

The first start is a **fully automated install**: the database settings and the admin
user/password are all set, so the image's entrypoint runs `occ maintenance:install`
instead of showing the setup wizard. Expect the first start to take a few minutes (it
copies the code into the data root and creates the database); Hola waits for it, because
the app only reports healthy once `status.php` says Nextcloud is installed.

Nextcloud switches its background-job mode to **Cron** by itself the first time the
`nextcloud-cron` container runs `cron.php`, so *Administration settings → Basic settings*
shows Cron after at most five minutes.

### Running behind Hola's front door

Set through the image's environment variables, so nothing needs editing by hand:

- `trusted_domains`: the app's host (`${HOLA_APP_HOST}`), written right after the install.
- `overwritehost` / `overwriteprotocol=https` / `overwrite.cli.url`: links, redirects,
  WebDAV URLs and URLs built by background jobs use `https://<app host>`, although
  Traefik talks plain HTTP to the container.
- `trusted_proxies`: the private address ranges (`10.0.0.0/8 172.16.0.0/12
  192.168.0.0/16`) Traefik reaches the container from, so Nextcloud reads the real client
  address from `X-Forwarded-For` (brute-force protection, logs); the image's `X-Real-IP`
  rewrite is turned off as upstream documents for this approach. The list is not narrower
  on purpose: Traefik has no fixed address, and under enforced app-network isolation it
  reaches the container over the app's own network, whose subnet Docker picks from its
  address pools (`172.17.0.0/16`–`172.31.0.0/16` and `192.168.0.0/16` by default, or any
  pool the host's Docker is configured with, often `10.x`). A narrower list could leave
  Traefik untrusted and every client logged, and rate-limited, as Traefik's address. It
  narrows once Hola gives Traefik a fixed address.
- **HSTS**: the bundle adds a `Strict-Transport-Security` header (180 days) in Apache.
- **Uploads**: `ingress.largeUploads` puts the app on Hola's upload lane (one-hour
  request window instead of 60 s). PHP's upload limit defaults to 16G
  (`NEXTCLOUD_UPLOAD_LIMIT`) and Apache's request-body limit is off. The browser and the
  sync clients upload large files in chunks anyway.
- `/.well-known/caldav` and `/.well-known/carddav` are answered by Nextcloud's own
  `.htaccess` rules.

### Data

| Host (under the app's data root) | In the container | Holds |
| --- | --- | --- |
| `html/` | `nextcloud:/var/www/html` (also mounted in `nextcloud-cron`) | the installation: `config/config.php` (instance secret, password salt, database password), `data/` (every user's files), `custom_apps/` (`user_oidc` and anything you install), `themes/`, and the code, which the image re-syncs on every upgrade |
| `postgres/` | `db:/var/lib/postgresql` | the PostgreSQL 18 cluster |
| `backups/` | `db:/backups` | the database dump the backup hook writes (removed after each backup) |
| `redis/` | `redis:/data` | cache, locks and sessions; rebuildable |

## Sign-in (SSO via Nextcloud's `user_oidc` app — automatic)

The manifest uses `auth.mode: native-oidc`. Nextcloud reads OpenID Connect settings
only from its own database, so Hola configures it after deploy with a command
(`auth.oidc.setup`, the same mechanism as Gitea's `admin auth add-oauth`). As `www-data`
in the `nextcloud` container, it:

1. installs the [`user_oidc`](https://github.com/nextcloud/user_oidc) app from the
   Nextcloud app store (or updates it, when it is already installed) and enables it;
2. runs `occ user_oidc:provider Authentik` with the client id, secret and discovery
   URL Hola provisioned. The command creates or updates the provider, so it is safe
   to run on every deploy, and it does.

The login page then shows **Log in with Authentik** next to the local login form. Each
Hola user gets a Nextcloud account on first sign-in (user_oidc's default: the account id
is a hash of the provider and the Authentik user, the display name and email come from
Authentik), so a Hola user can never take over a local account of the same name.

**Admins.** Hola adds a `nextcloud_groups` claim (`auth.oidc.roleClaim`): `admin` for
members of `hola-admins`, `user` for everyone else. `user_oidc` group provisioning is
on, limited to the group `admin` (`--group-whitelist-regex=/^admin$/`), so each SSO
sign-in adds `hola-admins` members to Nextcloud's `admin` group and removes everyone
else from it. Promote SSO users through `hola-admins`, not inside Nextcloud (a manual
promotion is undone at the user's next sign-in). Other Nextcloud groups are untouched.

**Sync clients and WebDAV.** The desktop and mobile clients sign in through the browser
(Login Flow v2), which works with the SSO button and leaves the client with an app
password. For other WebDAV/CalDAV/CardDAV clients, create an app password under
*Personal settings → Security → Devices & sessions*. This is why Nextcloud uses its own
OIDC login rather than Hola's forward-auth gate: a proxy login in front of `/remote.php`
would break every sync client.

**Needs internet access** at deploy: `occ app:install` downloads `user_oidc` from the
Nextcloud app store. If it cannot, Hola retries for about 90 seconds and then reports the
deploy's auth setup as failed; Nextcloud itself is up, and the local admin can sign in.

### Break-glass admin and secrets

| Env | Where it comes from | Notes |
| --- | --- | --- |
| `NEXTCLOUD_ADMIN_USER` | `admin` (Advanced) | Local administrator created by the automated install. |
| `NEXTCLOUD_ADMIN_PASSWORD` | generated at install (32 hex characters) | That administrator's password, kept with the app's settings in Hola. |
| `NEXTCLOUD_DB_PASSWORD` | generated at install (64 hex characters, Advanced) | Internal database password. |
| `NEXTCLOUD_UPLOAD_LIMIT` | `16G` (Advanced) | PHP upload limit. |

All three account and database values are read **once**, on first start, and kept by
Nextcloud and Postgres from then on: changing them in Hola later changes nothing (and a
different database password breaks the connection). To reset the admin password, run `occ` as `www-data` in the `nextcloud` container, e.g.
from the app's Compose project on the host:

```bash
docker compose exec -u www-data nextcloud php occ user:resetpassword admin
```

## Backup and restore

`accepts: ["backup@1", "restore@1"]`.

- **Backup.** The pre-hook runs `pg_dump -U nextcloud -d nextcloud -f
  /backups/nextcloud.sql` in `db` under `umask 077`, so the dump is readable only by its
  owner (mode `0600`) while it exists; the snapshot then copies the data root (the dump,
  the files under `html/`) and the post-hook removes the dump. Users' files are copied
  as they are at that moment; Nextcloud is not put in maintenance mode, so a file
  changed during the backup can disagree slightly with the database (fixed by
  `occ files:scan --all`).
- **Restore.** `postgres/` is discarded (a copy of a live cluster is only
  crash-consistent), Postgres starts empty, and the restore hook loads the dump with
  `psql`. Restore **requires the captured configuration** (`requiresEnv`): the database
  password in `config.php` must match the one Postgres is initialized with.

## Upgrading

- The image upgrades Nextcloud by itself on start: when the image is newer than the
  data, the entrypoint syncs the code and runs `occ upgrade` before Apache starts.
  The migration is **one-way**: an older image refuses to start on upgraded data
  ("downgrading is not supported"). A pre-upgrade backup is therefore **required**
  (`upgrade.preUpgradeBackup`); rolling back means restoring that snapshot.
- **One major version at a time.** The entrypoint refuses to upgrade across more than
  one major (34 → 36 fails; go 34 → 35 → 36). A bundle that crosses majors must declare
  the intermediate one in `upgrade.waypoints`.
- Apps under `custom_apps/` that are not compatible with a new major are disabled by
  `occ upgrade`; the post-deploy OIDC setup runs `occ app:update user_oidc` for that
  reason.
- The image's own files in `html/config/` (`reverse-proxy.config.php`,
  `redis.config.php`, …) are copied only on the first install; when a newer image ships
  changed ones, the container log warns `… differs from the latest version of this
  image`. Upstream's fix: `docker compose exec nextcloud sh -c "cp
  /usr/src/nextcloud/config/*.php /var/www/html/config"`.
- PostgreSQL is pinned to major 18 and is not upgraded in place: moving to another
  major needs a dump and restore. Nextcloud 35 supports PostgreSQL 14–18.

Upstream: <https://github.com/nextcloud/docker#update-to-a-newer-version>.

## Known limitations

- Office editing (Collabora/OnlyOffice), Talk's high-performance backend and other
  separate servers are not bundled.
- The admin overview may still report items this bundle does not configure, for example
  a default phone region or a mail server (*Administration settings → Overview*).
- The `user_oidc` app comes from the app store at deploy time (internet needed) and its
  version is not pinned by the bundle.
- `trusted_domains` is written once at install. If the app's host changes later (a
  rename), add the new host with `occ config:system:set trusted_domains 2
  --value=<new host>`.
- Not yet exercised on a real Hola host: see `qualification/nextcloud.json`.
