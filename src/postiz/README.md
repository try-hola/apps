# 📅 Postiz

[Postiz](https://github.com/gitroomhq/postiz-app) — an open-source social media
scheduling tool with a set of AI features. Schedule posts across many social
networks from one place.

Reachable at `https://postiz.<HOLA_BASE_DOMAIN>` once installed.

## Stack

Postiz's scheduling engine runs on **Temporal**, so this package deploys five
long-running containers plus two one-shots that set Temporal up and exit:

| Service | Image | Role |
| --- | --- | --- |
| `postiz` | `ghcr.io/gitroomhq/postiz-app:v2.26.0` | The app (frontend + API, port 5000) |
| `postiz-postgres` | `pgautoupgrade/pgautoupgrade:18-alpine` | Postiz's database |
| `postiz-redis` | `redis:8.10-alpine` | Cache / queues |
| `temporal` | `temporalio/server:1.30.10` | Scheduling workflows |
| `temporal-postgres` | `pgautoupgrade/pgautoupgrade:18-alpine` | Temporal persistence + visibility |
| `temporal-schema` | `temporalio/admin-tools:1.30.10` | One-shot: creates and migrates Temporal's schema |
| `temporal-namespace-init` | `temporalio/admin-tools:1.30.10` | One-shot: registers the `default` namespace |

Temporal no longer publishes `temporalio/auto-setup` (its last tag is 1.29.7), the
image that used to create the schema and the namespace inside the server container.
The two one-shots do the same work with the same tools, on every start; both are
idempotent. `temporalio/server` and `temporalio/admin-tools` always move together,
and one minor at a time, which is the only upgrade path Temporal supports.

### Why no Elasticsearch?

Upstream's compose runs Temporal with Elasticsearch for workflow *visibility*
(search/listing). Temporal also supports Postgres-backed visibility, so we point
Temporal at its own Postgres and **omit Elasticsearch entirely** (`ENABLE_ES`
unset) — dropping a ~512MB–1GB container with no loss of scheduling functionality.
Advanced ES visibility could become an opt-in once Hola supports per-app compose
profiles ([try-hola/hola#162](https://github.com/try-hola/hola/issues/162)).

One catch comes with that trade: Temporal's Postgres visibility schema allows only
**3 custom search attributes of type Text**, and Temporal's old auto-setup image
pre-registered a set of unused demo ones (two of them — `CustomTextField`,
`CustomStringField` — are Text). Postiz's backend registers two of its own on boot
(`organizationId`, `postId`), which on top of the demo Text attrs makes 4 — Temporal
rejects the extra ones, the backend throws during startup and never binds its port,
and the whole `/api` surface 502s. The `temporal-namespace-init` one-shot registers
only the `default` namespace and **no demo attributes** (what
`SKIP_ADD_CUSTOM_SEARCH_ATTRIBUTES=true` did on auto-setup), so Postiz's two Text
attributes fit within the limit. (Elasticsearch visibility, which upstream uses, has no such limit — this is
the one behavioural difference of running Temporal on Postgres for Postiz.)

### Resource requirements

Postiz is one of the **heavier** catalog apps: five containers, and the `postiz`
container itself runs the Next.js frontend, the NestJS backend and a worker/cron
process together. The backend is memory- and CPU-hungry on boot (it runs a Prisma
schema push and connects to Temporal before it starts serving), and Temporal adds
its own footprint on top.

Budget **at least ~3–4 GB of free RAM and 2+ vCPUs for Postiz alone**, on top of
whatever the rest of your Hola host is running (Traefik, the server, and Authentik
if SSO is enabled). The backend is slow to boot even on a healthy host — it runs a
Prisma schema push and connects to Temporal before it serves — and on a memory- or
CPU-starved host it can take several minutes, or fail to converge at all.

While the backend is down, the app's API (port 3000, proxied at `/api`) returns
**502** even though the frontend renders, and the most visible symptom is the
**"Sign in with Authentik" button doing nothing** (its login-link request to
`/api/auth/oauth/GENERIC` 502s). The container healthcheck now gates on the backend
actually answering through `/api`, so Hola keeps the deploy in a non-ready state
rather than reporting a healthy app whose auth is broken — give it more memory/CPU
if it won't converge. (A *deterministic* version of this 502, independent of
resources, was the Temporal search-attribute limit described above; that's avoided
by registering no demo search attributes.)

### Recovering after a host reboot

`depends_on` is read only by `docker compose up`. When the Docker daemon starts (a host
boot, a daemon restart) it starts every container at once, in any order, from its
restart policy alone, so Postiz can start before its database, Redis or Temporal. Its
backend then dies during start-up, and before 3.0.1 the container stayed "running" with
every `/api` call answering 502 until it was restarted by hand
([#134](https://github.com/try-hola/apps/issues/134)).

The `postiz` service therefore starts through a small wrapper (in `compose.yaml`):

- it waits until `postiz-postgres`, `postiz-redis` and `temporal` accept connections
  before it starts the image's own command;
- it then probes the backend through `/api` every 30 seconds, as the healthcheck does,
  and stops the container when the backend has been answering and then fails for three
  minutes, or has not answered 20 minutes after the start. The restart policy (Hola's
  default `unless-stopped`) starts it again, and it waits for its dependencies first.

If you set Hola's default restart policy to none, a container the wrapper stops stays
stopped; restart it by hand.

## Configuration

The install wizard collects:

- **`JWT_SECRET`** (required, secret) — a unique random string used to sign
  sessions. Generate one with `openssl rand -hex 32`.
- **`DISABLE_REGISTRATION`** (default `false`) — set to `true` after you've
  created your account to stop further sign-ups.
- **`POSTGRES_PASSWORD`** and **`POSTGRES_PWD`** (advanced, secret) — the
  passwords of the bundled Postiz and Temporal databases. Hola generates both at
  install, so no two installs share them. Postgres keeps the value it was first
  started with, so leave them alone: changing one here breaks the app's connection
  to its data.

The public URLs (`MAIN_URL`, `FRONTEND_URL`, `NEXT_PUBLIC_BACKEND_URL`) are
derived automatically from the app's Traefik host. Connecting social accounts
(X, LinkedIn, Mastodon, …) is done from Postiz's own settings; add the relevant
provider API keys there or via additional environment variables (see the
[Postiz configuration reference](https://docs.postiz.com)).

## Authentication

This package ships with `auth.mode: native-oidc`: Hola registers Postiz as an
OIDC client of its identity provider and fills Postiz's generic OAuth settings
(`POSTIZ_GENERIC_OAUTH=true`, `POSTIZ_OAUTH_URL`, client id and secret, and the
authorize, token and userinfo URLs), so the login page offers sign-in with
Authentik. Postiz still keeps its own account system alongside it; after the
first account exists, set `DISABLE_REGISTRATION=true` if you want sign-up closed.

## Backup and restore

The bundle accepts `backup@1` and `restore@1`. Before each backup it writes one
dump per database, owner-only (mode `0600`), into `${HOLA_APP_DATA}/backups`, and
removes them once the backup has been captured:

- `postiz.sql` — Postiz's own database (`pg_dump`).
- `temporal-databases.sql` — every Temporal database (`temporal` and
  `temporal_visibility`), each dumped with `pg_dump --create --clean --if-exists`.
  The container's own `temporal` role is not in the dump, so a restore onto a fresh
  `temporal-postgres` loads every database with `ON_ERROR_STOP` on, instead of
  stopping at `CREATE ROLE temporal` (try-hola/apps#274).

Backups taken with bundle 2.2.4 or earlier hold a `pg_dumpall` dump named
`temporal.sql` instead. The restore hook still loads it: it drops the empty
`temporal` database the fresh container created, skips the dump's
`CREATE ROLE temporal` line, and loads the rest with `ON_ERROR_STOP` on. When both
files are present, `temporal-databases.sql` wins.

## First run

`temporal-schema` creates Temporal's databases on first boot, `temporal-namespace-init`
registers the `default` namespace, and Postiz waits for both, so the **initial start
can take a couple of minutes**. Once up, open the app and create your account.

## Upgrading to 3.1

Bundle 3.1 generates the database passwords per install. Earlier bundles set both
database passwords to fixed values in `compose.yaml`, the same on every install;
a new install now gets two generated ones (`POSTGRES_PASSWORD` for the Postiz
database, `POSTGRES_PWD` for Temporal's).

Nothing needs doing by hand. Postgres reads its password only when it first
creates its data directory, so an existing install's databases still expect the
values they were created with. The new settings keep the names of the variables
the old `compose.yaml` fixed, and on an upgrade Hola keeps the value an install is
already running with for a setting the new release declares
([try-hola/hola#781](https://github.com/try-hola/hola/issues/781)) instead of
generating one. An upgraded install therefore keeps the passwords its databases
were created with, and Postiz and Temporal reconnect as before. The databases are
reachable only on the app's own network, not from the host or through Traefik.

If Postiz or Temporal cannot log in to its database after the upgrade (the stored
value differs from the one the database was created with), set the database
password to the stored one from inside the database container, where the local
socket needs no password. For the Postiz database:

```sh
docker exec -it <postiz-postgres container> psql -U postiz-user -d postiz-db-local -c '\password postiz-user'
```

and enter the `POSTGRES_PASSWORD` value from the app's configuration in Hola when
prompted. For Temporal's database, do the same in the `temporal-postgres`
container with `-U temporal -d temporal -c '\password temporal'` and the
`POSTGRES_PWD` value, then restart the app.

## Upgrading to 3.0

Bundle 3.0 replaces `temporalio/auto-setup:1.29.7` with `temporalio/server:1.30.10`
and two `temporalio/admin-tools:1.30.10` one-shots. auto-setup is no longer
published, and its last image carries a known-exploited Brotli flaw
(CVE-2026-111497) and three other critical findings, none of which are in the 1.30
images.

Nothing needs doing by hand. On the first start, `temporal-schema` migrates
Temporal's visibility database from schema 1.9 to 1.13 (the main database stays at
1.18), then the server starts on the same data: namespaces, search attributes,
schedules and running workflows carry over, and Postiz reconnects at the same
address (`temporal:7233`) and namespace (`default`).

The migration only goes forward. Temporal does not support running an older server
on a newer schema, so the bundle requires a backup before the upgrade
(`preUpgradeBackup: "required"`), and rolling back to 2.x means restoring that
pre-upgrade snapshot rather than starting the old image on the migrated data.
(A 1.29.7 server did start on the migrated databases in testing, but that is not
something Temporal promises.)
