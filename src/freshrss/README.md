# freshrss

[FreshRSS](https://freshrss.org) ([source](https://github.com/FreshRSS/FreshRSS)) — a
self-hosted RSS and Atom feed aggregator with multi-user support, WebSub, and Google
Reader / Fever APIs for mobile and desktop reader apps — packaged for Hola.

## What you get

| | |
|---|---|
| Image | `freshrss/freshrss:1.31.0` (upstream's default Debian image), digest-pinned (`linux/amd64`, `linux/arm64`, `linux/arm/v7`) |
| Web port | 80 inside the container; Hola routes `https://freshrss.<base domain>` to it (no host ports) |
| Database | SQLite, one database per user under `data/users/<user>/`; no database service |
| Sign-in | Hola SSO (native OpenID Connect via upstream's `mod_auth_openidc` support) |
| Feed refresh | the image's built-in cron, at minutes `13,43` of every hour by default (`CRON_MIN`) |

Data, all under the app's data root (`${HOLA_APP_DATA}`):

| Host path | Container path | Holds |
|---|---|---|
| `data/` | `/var/www/FreshRSS/data` | `config.php`, the per-user SQLite databases, favicons, caches |
| `extensions/` | `/var/www/FreshRSS/extensions` | Third-party extensions you install |

Install-wizard parameters:

| Key | Default | Meaning |
|---|---|---|
| `CRON_MIN` | `13,43` | Minutes past each hour at which feeds refresh. Empty turns the built-in cron off. |
| `ADMIN_PASSWORD` | generated | Web password of the admin account; used only without SSO. |
| `API_PASSWORD` | generated | API password of the admin account, for reader apps. |
| `OIDC_CLIENT_CRYPTO_KEY` | generated | `mod_auth_openidc` session encryption passphrase. Nothing to configure. |

The secrets are in the deployment's app settings in Hola.

## First run

On its first start the image's entrypoint installs FreshRSS non-interactively
(`cli/do-install.php`, from `FRESHRSS_INSTALL`) and creates the admin account
(`cli/create-user.php`, from `FRESHRSS_USER`), so there is no setup wizard:

- SQLite database, API enabled, base URL `https://<app host>`;
- the admin (FreshRSS's *default user*) is **named after you**: your Hola username, or
  `admin` if Hola cannot tell who installed it;
- the authentication method is **HTTP** (`http_auth`) when Hola SSO is provisioned, and
  the normal **web form** otherwise.

Both commands only act once: on later starts they report "already installed" / "user
already exists" and change nothing. Changing these settings afterwards is done in
FreshRSS itself (**Administration → Authentication**, or `cli/reconfigure.php`), not in
Hola.

## Authentication (native OIDC)

FreshRSS's OIDC support is Apache's `mod_auth_openidc`, configured by environment
variables in the official Debian image
([upstream docs](https://freshrss.github.io/FreshRSS/en/admins/16_OpenID-Connect.html)).
When Hola provisions SSO it injects the issuer, client id and secret, and turns on
`OIDC_ENABLED=1` and auth type `http_auth` (`auth.oidc.staticEnv`). Then:

- The web UI (`/i/`) is behind your identity provider. FreshRSS signs you in as the
  `preferred_username` claim (`OIDC_REMOTE_USER_CLAIM`) — the same name the admin account
  was created under, so the installer lands as admin.
- Other Hola users allowed into the app get a normal FreshRSS account on their first
  sign-in (FreshRSS's `http_auth_auto_register`, on by default).
- `/api/` is **not** behind SSO, as upstream intends: reader apps use the Google Reader
  API (`https://<app host>/api/greader.php`) or Fever API with an API password. The
  admin's is `API_PASSWORD`; other users set theirs under **Profile → API management**.
- Redirect URIs registered with Hola's identity provider: `https://<app host>/i/oidc/` and
  `https://<app host>:443/i/oidc/` (upstream's Authentik guide says the explicit `:443`
  form is what `mod_auth_openidc` sends behind a proxy; both are registered so either
  matches).

`mod_auth_openidc`'s own session times out after 300 s of inactivity (upstream's
default); you are then sent back through the identity provider, which signs you straight
in while its own session lasts.

## Feed refresh

The image runs `cron` next to Apache when `CRON_MIN` is set (upstream's recommended
"Option 1"); it runs `app/actualize_script.php` as `www-data`, which refreshes every
user's feeds that are due. Set `CRON_MIN` to any cron minute field (`*/20`, `5,35`), or
empty to turn it off.

## Backups and upgrades

The manifest accepts `backup@1` with hooks in the FreshRSS container:

- **pre-backup**: `cli/db-backup.php` (as `www-data`) writes a consistent copy of every
  user's database to `data/users/<user>/backup.sqlite`, which the snapshot captures;
- **post-backup**: those copies are deleted.

To restore from such a copy, run upstream's `cli/db-restore.php --delete-backup
--force-overwrite` in the container. A plain file restore of the snapshot also brings
back the live `db.sqlite` files, which are crash-consistent.

FreshRSS applies its own migrations and database schema updates when a newer version
first runs, with no down-migration path (the Docker image disables the in-app updater,
so upgrades happen by image bump). The manifest recommends a pre-upgrade
backup. Release notes: <https://github.com/FreshRSS/FreshRSS/releases>.

## Known limitations

- **Turning SSO on after the first install does not switch the auth type.** If FreshRSS
  was first installed without Hola SSO, it stays on the web form; with SSO added later
  you would sign in twice. Set **Administration → Authentication → HTTP** yourself.
- **Usernames must fit FreshRSS's rules** (letters, digits, `_ . @ -`, at most 39
  characters). If your Hola username does not, the first-start user creation fails and
  the container does not start; an SSO user whose name does not fit cannot sign in.
- Upstream's OIDC docs say OIDC is available "for x86_64"; the Debian image installs
  `mod_auth_openidc` on every architecture, but SSO has not been tried on arm64.
- Not yet run on a Hola host: the qualification record
  ([`qualification/freshrss.json`](../../qualification/freshrss.json)) is Community, from
  a desk review only.
