# navidrome

[Navidrome](https://www.navidrome.org) — a music server and streamer. Browse and play
your collection in the browser, or from any [Subsonic/OpenSubsonic
client](https://www.navidrome.org/apps/) on your phone or desktop. Packaged for Hola from
the official [`navidrome/navidrome`](https://hub.docker.com/r/navidrome/navidrome) image
(`linux/amd64`, `linux/arm64`, `linux/arm/v7`, `linux/arm/v6`, `linux/386`,
`linux/riscv64`).

Reachable at `https://navidrome.<HOLA_BASE_DOMAIN>` once installed.

## What you get

- **The server** (`navidrome`) on port **4533**, running as `PUID:PGID` (default
  `1000:1000`), never as root. No host ports: Hola routes ingress through Traefik.
- **A one-shot helper** (`navidrome-init`, root) that hands the data folders to
  `PUID:PGID` at deploy and exits.
- **Two folders** under the app's data root:

  | Folder | In the container | Holds |
  | --- | --- | --- |
  | `data` | `/data` | Database (`navidrome.db`), cache, plugins |
  | `music` | `/music` (read-only) | Your music. Starts empty |

## Sign-in

Two layers:

1. **Hola's SSO gate** (`forward-auth`) in front of the web UI. Only people who can sign
   in to your Hola host reach Navidrome at all.
2. **Navidrome's own login** behind it. The **administrator** account is created at
   install, before Navidrome accepts any connection:
   - **Username:** `admin` (fixed by Navidrome).
   - **Password:** `NAVIDROME_ADMIN_PASSWORD`, generated at install. Reveal it in the
     app's **Configuration** tab.

   Navidrome's "create the first administrator" page is therefore never offered, so
   nobody who reaches the app (or, on a host in the legacy network mode, its published
   port) can claim the administrator account. Change the password after your first
   sign-in (**Settings → Users → admin**); the setting is read only on first start, so
   changing it in Hola later does nothing.

   Navidrome files this option under its development flags
   (`ND_DEVAUTOCREATEADMINPASSWORD`), and the step that uses it writes the generated
   password once, at warning level, to the container log. Anyone who can read the
   app's logs on the host can read it there until you change it.

   **Installed before 0.1.1?** The setting does nothing on an existing database: your
   administrator is still the account created on first visit, and the generated
   password belongs to no account.

Two paths are exempt from the gate (`auth.forwardAuth.bypassPaths`), and Navidrome
enforces its own credentials on both:

| Path | Why it is exempt | What protects it |
| --- | --- | --- |
| `/rest/` | The Subsonic API. Phone and desktop players authenticate with a Navidrome username and password and cannot follow an SSO redirect. | Navidrome's Subsonic authentication (password or token). |
| `/share/` | Public share links you create in Navidrome (sharing is on by default upstream). | The unguessable share ID, and each share's expiry. Only what you shared is reachable. |

Upstream recommends exactly these two exemptions
([Externalized authentication](https://www.navidrome.org/docs/usage/integration/authentication/)).

### Why not single sign-on into Navidrome itself

Navidrome can log users in from a header the proxy sets (`ExtAuth.UserHeader`), but it
decides whether to trust that header **only by the source IP address**
(`ExtAuth.TrustedSources`). On Hola, Navidrome shares the ingress network with Traefik
**and with every other app's container**, and Traefik's address on it is not fixed. The
only workable setting would trust the whole network, and then any other container on the
host could send `X-authentik-username: <you>` straight to Navidrome and be signed in as
any user, administrator included. Upstream's own documentation says as much for this
setup.

Hola's answer to that problem is `auth.forwardAuth.identitySecretEnv`: a per-install secret
that only the gated route carries. Navidrome has no option to check one, so this package
leaves header login **off**. The cost is a second sign-in (Hola, then Navidrome).

To add other people, create accounts for them in Navidrome (**Settings → Users**).

## Clients

In a Subsonic/OpenSubsonic app (Symfonium, Substreamer, play:Sub, Feishin, …), set the
server to `https://navidrome.<HOLA_BASE_DOMAIN>` and sign in with your **Navidrome**
username and password (not your Hola one).

Navidrome's experimental Jellyfin-client API (`/jellyfin`, off by default) is not enabled
or exempted from the gate.

## Adding music

> **Needs Hola 0.10.0 or newer** on the host. Against an older host `hola app data push`
> fails because the endpoints do not exist. Nothing else in this package depends on it.

The `music` folder is a push target:

```bash
hola app data push navidrome-<id> --list
hola app data push navidrome-<id> music ~/Music --host me@server
```

It is rsync, so re-running it only transfers what changed. The target is **additive**:
files you delete on your machine are **not** deleted on the server. Remove them on the
host. Pushed files arrive owned by `PUID:PGID`.

Navidrome keeps running during the push. Its file watcher notices changes (by default 5
seconds after the last one) and scans them in. You can also start a scan from the web UI.
Navidrome reads the tags, so any folder layout works; it never writes to your music (the
folder is mounted read-only).

Navidrome has no web upload for music; push is the way in.

## Install-time settings

| Setting | Default | Notes |
| --- | --- | --- |
| Administrator password | generated | Password of `admin`. Used once, at first start. Reveal it in the Configuration tab. |
| Send anonymous usage statistics | on | Advanced. Navidrome's Anonymous Data Collection (`ND_ENABLEINSIGHTSCOLLECTOR`); upstream's default. Turn off to send nothing. |
| User ID / Group ID | `1000` / `1000` | Advanced. Owner of `data` and the top of `music`. |

Every other Navidrome option keeps upstream's default. Navidrome also reads
`data/navidrome.toml` if you create one on the host
([options](https://www.navidrome.org/docs/usage/configuration/options/)).

## Backups

The app accepts Hola backups (`backup@1`) with a pre-hook. Before the snapshot, Hola runs
`navidrome backup create` inside the container, which writes a consistent copy of the
SQLite database (users, playlists, play counts, ratings) to `data/hola-backup/`. The
post-hook deletes it again.

To restore by hand from such a copy, stop the app and run Navidrome's
[`backup restore`](https://www.navidrome.org/docs/usage/admin/backup/) against the
`navidrome_backup_*.db` file.

**The backup copies the whole data root, `music` included.** Hola's backup has no way to
leave a folder out, so a large collection makes every backup and every pre-upgrade
snapshot just as large.

## Upgrading

The image is pinned by digest and watched by Renovate. Navidrome migrates its database
forward on start, so rolling back to an older bundle after an upgrade needs the
pre-upgrade backup; the upgrade block recommends one. Read the
[release notes](https://github.com/navidrome/navidrome/releases) before upgrading: some
releases trigger a full rescan.

## Known limitations

- Two sign-ins (Hola, then Navidrome); no SSO into Navidrome accounts (see [Sign-in](#sign-in)).
- The generated administrator password appears once in the container log (Navidrome
  logs it when it creates the account); change it after your first sign-in.
- Backups include the music folder.
- Not yet run on a Hola host: the qualification record is Community. Nothing in this
  package has been exercised on a running Hola server.
