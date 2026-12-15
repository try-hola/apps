# audiobookshelf

[Audiobookshelf](https://www.audiobookshelf.org)
([source](https://github.com/advplyr/audiobookshelf)) — a self-hosted audiobook and
podcast server with a web player, progress sync and iOS/Android apps — packaged for Hola.

## What you get

| | |
|---|---|
| Image | `ghcr.io/advplyr/audiobookshelf:2.39.0`, digest-pinned (`linux/amd64`, `linux/arm64`) |
| Web port | 80 inside the container; Hola routes `https://audiobookshelf.<base domain>` to it (no host ports) |
| Database | Audiobookshelf's embedded SQLite (`config/absdatabase.sqlite`); no database service |
| Sign-in | Hola SSO (native OpenID Connect) plus Audiobookshelf's local login |
| Push target | `audiobooks` — `hola app data push <deployment> audiobooks <folder>` |
| Large uploads | yes (`ingress.largeUploads`): uploading books through the web UI gets Hola's one-hour upload window |

Data, all under the app's data root (`${HOLA_APP_DATA}`):

| Host path | Container path | Holds |
|---|---|---|
| `config/` | `/config` | The SQLite database and the migration scripts Audiobookshelf keeps beside it |
| `metadata/` | `/metadata` | Covers, author images, cache, logs, and Audiobookshelf's own backups (off by default) |
| `audiobooks/` | `/audiobooks` | Audiobook media (the push target) |
| `podcasts/` | `/podcasts` | Podcast episodes Audiobookshelf downloads |

## First run

Audiobookshelf has one **root** (owner) account; every other account is created by root or
by SSO.

- **With Hola SSO** (the normal case): right after the first deploy, Hola runs a setup
  command inside the container that creates the root user **named after you** (your Hola
  username; `root` if Hola cannot tell who installed it) with the generated
  `ROOT_PASSWORD`, then turns on OpenID Connect. Open the app, click **Login with Hola**,
  and you land as root. Keep `ROOT_PASSWORD` (Hola's app secrets) as the local emergency
  login.
- **Without Hola SSO**: the setup command does not run, and Audiobookshelf shows its own
  "create root user" page to the first visitor, as upstream does. Do that straight away.

Then create a library in **Settings → Libraries**: type *Books* with folder `/audiobooks`,
and/or type *Podcasts* with folder `/podcasts`.

## Authentication (native OIDC)

Audiobookshelf has **no OIDC environment variables**; upstream configures OpenID Connect
only from its admin UI (**Settings → Authentication**), which saves through
`PATCH /api/auth-settings`. This package therefore uses `auth.oidc.setup`, a post-deploy
command Hola runs with the provisioned issuer, client id and secret. It is a short Node
script (the image is `node:alpine`) that, against Audiobookshelf's own API on
`127.0.0.1`:

1. creates the root user with `POST /init` if the server has none;
2. logs in as root, reads the issuer's `.well-known/openid-configuration`, and sends the
   issuer, authorization, token, userinfo, JWKS and logout URLs, the client id/secret and
   the signing algorithm the issuer advertises;
3. enables `openid` next to `local`, with **auto-register** on (every Hola user allowed
   into the app gets an account on first SSO login) and **match existing users by
   username** (so the installer's SSO login is the root account created in step 1).

Hola skips the command once `GET /status` lists `openid` among the active auth methods, so
upgrades and restarts do not repeat it. If you have since changed the root password in the
app, the command logs that it is leaving the settings alone and does not fail the deploy.

Redirect URIs registered with Hola's identity provider:

- `https://<app host>/auth/openid/callback` — web sign-in
- `https://<app host>/auth/openid/mobile-redirect` — the iOS/Android apps' SSO button,
  which then hands back to `audiobookshelf://oauth` (upstream's default mobile redirect)

The mobile apps and API clients talk to Audiobookshelf directly (no proxy gate), so they
keep working: sign in with SSO from the app, or with a local username and password.

New SSO users are ordinary **users**. Audiobookshelf maps roles only from a groups claim
holding the literal values `admin`/`user`/`guest`, which Hola's identity provider does not
send, so no group claim is configured; promote someone to admin from **Settings → Users**
as root.

## Pushing your audiobook library

```bash
hola app data push <deployment> --list
hola app data push <deployment> audiobooks ~/Audiobooks --host you@server
```

`audiobooks` is **additive**: files are copied in and never deleted on the server, so
removing a book locally does not remove it from Audiobookshelf. The app stays up during a
push; Audiobookshelf's folder watcher (on by default) picks new books up. Lay books out
the way upstream documents (one folder per book, optionally under `Author/Series/`). Push
targets need Hola 0.10.0 or newer; an older Hola ignores the block.

## Backups and upgrades

The manifest accepts `backup@1` with no hooks: Hola's snapshot copies the data root as it
sits, so the SQLite database is captured crash-consistent, not transaction-consistent.
**The snapshot includes `audiobooks/` and `podcasts/`**, which can be large.

Audiobookshelf migrates its database forward on start. Before migrating it copies the
database aside, and it keeps its migration scripts in `config/migrations` so an older
server can run the matching down-migrations, so a rollback is supported upstream. The
manifest recommends (does not require) a pre-upgrade backup. Upstream release notes:
<https://github.com/advplyr/audiobookshelf/releases>.

## Known limitations

- SSO roles: everyone who signs in with SSO is a plain user until root promotes them
  (see above).
- Without Hola SSO, the root account goes to whoever opens the app first.
- `ROOT_PASSWORD` is used once, to create the root user. Changing it in Hola afterwards
  does not change the app's password.
- The SSO setup needs the container to reach Hola's identity provider at its public URL
  (it reads the discovery document), as Audiobookshelf itself must to sign anyone in.
- Not yet run on a Hola host: the qualification record
  ([`qualification/audiobookshelf.json`](../../qualification/audiobookshelf.json)) is
  Community, from a desk review only.
