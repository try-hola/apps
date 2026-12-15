# karakeep

[Karakeep](https://github.com/karakeep-app/karakeep) (formerly Hoarder) — a self-hostable
"bookmark everything" app: save links, notes, images and PDFs, get full-text search
over them, and optionally let AI tag them. Browser extensions and iOS/Android apps
talk to it directly. Packaged for Hola.

## What you get at install

Three containers, mirroring upstream's
[`docker/docker-compose.yml`](https://github.com/karakeep-app/karakeep/blob/v0.36.0/docker/docker-compose.yml)
at v0.36.0, every image pinned by digest (`linux/amd64` and `linux/arm64`):

| Service | Image | Role |
| --- | --- | --- |
| `karakeep` | `ghcr.io/karakeep-app/karakeep:0.36.0` | Web UI, API and background workers (crawling, OCR, indexing). The ingress service, port **3000**. |
| `karakeep-chrome` | `ghcr.io/karakeep-app/karakeep-chrome:158.0.8127.88-r2` | Upstream's headless Chrome, used by the crawler to fetch pages and take screenshots. |
| `karakeep-meilisearch` | `getmeili/meilisearch:v1.55.0` | Full-text search index (the version upstream pins for v0.36.0). |

No host ports: Hola routes `https://karakeep.<base domain>` to port 3000 through
Traefik. Chrome and Meilisearch are reachable only on the app's own network.

## Secrets

Both are generated at install and stored in the deployment's environment; you never
need to type them.

| Env | What |
| --- | --- |
| `NEXTAUTH_SECRET` | Signs sessions and tokens. Changing it signs everyone out. |
| `MEILI_MASTER_KEY` | Shared by Karakeep and Meilisearch. Do not change it after install. |

`OPENAI_API_KEY` is optional: set it to turn on automatic AI tagging (billed by
OpenAI per use). Other AI providers (Ollama, OpenAI-compatible endpoints) are
configured with upstream's
[environment variables](https://docs.karakeep.com/configuration);
this bundle does not surface them in the wizard.

## Signing in (Hola SSO, native OIDC)

The manifest declares `auth.mode: native-oidc`. On a Hola host with SSO, Hola
registers an OIDC client for Karakeep (redirect `/api/auth/callback/custom`) and
injects the issuer, client id and secret; the sign-in page then shows
**Sign in with Authentik**. Because Karakeep does its own OIDC login rather than
sitting behind a proxy gate, the browser extensions, mobile apps and API clients
can still reach its API directly, which a forward-auth gate would block. How each
client authenticates is upstream's; this bundle has not tested them.

- **With SSO, email/password is off.** Hola sets `DISABLE_PASSWORD_AUTH=true`
  whenever it provisions SSO (manifest `auth.oidc.staticEnv`), so the only way to
  get an account is a Hola sign-in. Otherwise Karakeep's public sign-up page would
  let anyone on the internet create an account and point your server's crawler at
  any URL. The browser extensions and mobile apps then cannot log in with a
  password; create an API key under **Settings → API Keys** and paste it into them.
- **The first account created becomes Karakeep's admin.** Sign in first yourself,
  before you share the address.
- **Disable sign-ups** (`DISABLE_SIGNUPS`) also refuses first-time SSO users, so
  leave it off while people still need to join.
- **Without SSO provisioned**, Karakeep runs with its own email/password login and
  its sign-up page is open to anyone who reaches the address, the first of whom
  becomes the admin. Create your account straight after installing, and turn on
  **Disable sign-ups** (`DISABLE_SIGNUPS`) once everyone who needs an account has one.

## Data

| Host path | Container path | What |
| --- | --- | --- |
| `data/` | `/data` | Karakeep's SQLite database (`db.db`) and every crawled asset (screenshots, archives, uploaded images and PDFs). |
| `meilisearch/` | `/meili_data` | The search index. Derived from the database. |

The app accepts `backup@1` with no hooks. SQLite and the Meilisearch index are
captured as file copies of the running app, which are crash-consistent rather than
transaction-consistent. If a restored index is unusable, rebuild it: **Admin
Settings → Background Jobs → Reindex All Bookmarks**.

## Upgrading

Upgrade through Hola. The upgrade block recommends a pre-upgrade snapshot: Karakeep
migrates its SQLite database forward on start and cannot run on a database written
by a newer version.

Meilisearch will not open an index written by an older Meilisearch. This bundle sets
`MEILI_UPGRADE_DB=true`, so when a future bundle bumps the Meilisearch image the
index is migrated in place on start (upstream's
[Meilisearch upgrade guide](https://github.com/karakeep-app/karakeep/blob/v0.36.0/docs/docs/06-administration/10-meilisearch-upgrade.md)).
That migration is one-way; if search breaks after a rollback, reindex as above.

Release notes: <https://github.com/karakeep-app/karakeep/releases>.

## Known limitations

- **The crawler fetches whatever users bookmark, from your server's network.**
  Karakeep blocks private and loopback addresses in its own requests, but upstream
  documents gaps (headless Chrome DNS rebinding, full-page archives, video
  downloads). Give access only to people you trust; see upstream's
  [security considerations](https://github.com/karakeep-app/karakeep/blob/v0.36.0/docs/docs/06-administration/01-security-considerations.md).
- **Chrome runs without its own sandbox**, as upstream ships it: the sandbox needs
  user namespaces (`seccomp=unconfined`), which this bundle does not request. Chrome
  still runs as `nobody` with `no_new_privs`.
- Uploads go through Hola's normal request window (no `largeUploads`); Karakeep's
  own cap is 50 MB per asset (`MAX_ASSET_SIZE_MB`).
- Not yet run on a Hola host: the qualification record is Community, with every
  host case `not-run`.

## Publish

```bash
./bin/push-oci-package.sh karakeep ghcr.io/try-hola apps
```
