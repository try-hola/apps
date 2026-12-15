# jellyfin

[Jellyfin](https://jellyfin.org) — the free software media system: stream your movies,
shows, music and photos to a browser, phone, TV or set-top box. Packaged for Hola from the
official [`jellyfin/jellyfin`](https://hub.docker.com/r/jellyfin/jellyfin) image
(`linux/amd64` and `linux/arm64`).

Reachable at `https://jellyfin.<HOLA_BASE_DOMAIN>` once installed.

## What you get

- **The server** (`jellyfin`) on port **8096**, running as `PUID:PGID` (default `1000:1000`),
  never as root. No host ports: Hola routes ingress through Traefik.
- **Two one-shot helpers** that run at deploy and exit:
  - `jellyfin-init` (root) hands the data folders to `PUID:PGID`.
  - `jellyfin-setup` completes Jellyfin's first-run wizard for you (see [First run](#first-run)).
- **Three folders** under the app's data root:

  | Folder | In the container | Holds |
  | --- | --- | --- |
  | `config` | `/config` | Database, users, settings, metadata, plugins, logs |
  | `cache` | `/cache` | Image cache and transcoding scratch space (rebuildable) |
  | `media` | `/media` | Your media. Starts empty |

## First run

Jellyfin's first-run wizard is open to anyone until it is finished: whoever reaches the
URL first names the administrator and sets its password. So the package finishes it for
you. `jellyfin-setup` waits for the server, then calls the same API the wizard's own page
uses to create the administrator and mark the wizard complete.

- **Username:** `JELLYFIN_ADMIN_USERNAME` (default `admin`).
- **Password:** `JELLYFIN_ADMIN_PASSWORD`, generated at install. Reveal it in the app's
  **Configuration** tab in the Hola web UI (masked; click the eye icon), or with
  `hola config <deploymentId> --json`.

Sign in, then change the password in Jellyfin (**Dashboard → Users**) if you like. Both
settings are used **once**. Changing them in Hola later does not rename the account or
change its password.

There is a window of a few seconds between the server starting and the helper claiming
the account. If someone completes the wizard in that window, `jellyfin-setup` notices
(the generated administrator cannot sign in, and the helper's completion marker,
`config/.hola-setup-complete`, is missing), exits non-zero and logs why — on that start
and on every later one. Check its log if the generated password does not work.
Uninstall, delete the data and install again.

The wizard's other questions (display language, metadata language and country, remote
access) keep Jellyfin's defaults. Change them under **Dashboard**.

## Adding media

Jellyfin does not create libraries for you, because it cannot know what is in your
folders. After signing in: **Dashboard → Libraries → Add Media Library**, pick a content
type (Movies, Shows, Music, …) and add a folder under `/media` (for example
`/media/movies`). Jellyfin's [naming guide](https://jellyfin.org/docs/general/server/media/movies)
says how to lay files out so it matches them.

### Pushing your media

> **Needs Hola 0.10.0 or newer** on the host. Against an older host `hola app data push`
> fails because the endpoints do not exist. Nothing else in this package depends on it.

The `media` folder is a push target, so you can copy a library from your own machine:

```bash
hola app data push jellyfin-<id> --list
hola app data push jellyfin-<id> media ~/Videos --host me@server
```

It is rsync, so re-running it only transfers what changed. The target is **additive**:
files you delete on your machine are **not** deleted on the server. Delete them in
Jellyfin (with the item's delete permission) or on the host. Pushed files arrive owned by
`PUID:PGID`.

The app keeps running during a push. New files show up after a library scan: Jellyfin's
real-time monitoring (a per-library option) picks them up, the scheduled **Scan Media
Library** task does, or run **Dashboard → Libraries → Scan All Libraries**.

Large media is better pushed than uploaded: Jellyfin has no general web upload, and this
package does not ask for Hola's large-upload lane.

## Sign-in and SSO

**No Hola SSO.** Jellyfin keeps its own accounts, and this package declares no `auth`
block. Jellyfin has no OpenID Connect support of its own (third-party plugins only, set up
in the UI), and putting Hola's forward-auth gate in front of it would break every app that
talks to Jellyfin directly: the Android, iOS, TV, Roku and desktop clients, and Kodi or
Infuse. They authenticate against Jellyfin's API with their own credentials and cannot
follow an SSO redirect. The web UI uses that same API, so there is no small set of paths
that could be left open while the rest is gated.

Add accounts for other people under **Dashboard → Users**, or use **Quick Connect** to sign
a TV in from your phone.

## Clients

In any Jellyfin app, enter `https://jellyfin.<HOLA_BASE_DOMAIN>` as the server address.
Automatic server discovery on the local network (UDP 7359) and DLNA do not work, because
Hola publishes only the HTTPS route.

## Transcoding

**CPU only.** Hardware acceleration (VA-API, QSV, NVENC) needs a GPU device in the
container, and Hola's compose policy does not allow `devices:`. Jellyfin falls back to
software ffmpeg. Expect:

- Direct play and direct stream cost almost nothing.
- Transcoding video, which happens when a client cannot play the file's codec or the
  bitrate is capped, uses a lot of CPU, and 4K or HEVC transcodes may not keep up in real
  time on a small host. Prefer clients that can direct-play your files.
- Leave **Dashboard → Playback → Transcoding → Hardware acceleration** at **None**.

## Reverse proxy notes

Jellyfin sees every request coming from Traefik's address on the Docker network, which is
a private (LAN) address. Two consequences:

- Jellyfin treats all clients as being on the local network, so the remote-client bitrate
  limit does not apply and the dashboard shows Traefik's address instead of the client's.
- Jellyfin ignores `X-Forwarded-For` until the proxy is listed under **Dashboard →
  Networking → Known proxies**. Traefik's address is not fixed, so the package does not
  set it.

`JELLYFIN_PublishedServerUrl` is set to `https://jellyfin.<HOLA_BASE_DOMAIN>`, the address
Jellyfin advertises to clients.

## Install-time settings

| Setting | Default | Notes |
| --- | --- | --- |
| Administrator username | `admin` | Used once, at first install. |
| Administrator password | generated | Used once. Reveal it in the Configuration tab. |
| Timezone | `UTC` | Logs and scheduled tasks. |
| User ID / Group ID | `1000` / `1000` | Advanced. Owner of `config`, `cache` and the top of `media`. |

## Backups

The app accepts Hola backups (`backup@1`) with no hooks. Jellyfin's databases are SQLite
files under `config`, captured as a file-level copy, which is crash-consistent rather
than transaction-consistent.

**The backup copies the whole data root, `media` included.** Hola's backup has no way to
leave a folder out, so a large library makes every backup and every pre-upgrade snapshot
just as large. If your media also lives elsewhere, weigh that before turning backups on
for this app.

## Upgrading

The image is pinned by digest and watched by Renovate. Jellyfin migrates its database
forward on start and does not support downgrades, so rolling back to an older bundle after
an upgrade needs the pre-upgrade backup. The upgrade block recommends one. Read the
[release notes](https://github.com/jellyfin/jellyfin/releases) before a major version.

## Known limitations

- No Hola SSO; Jellyfin's own accounts (see [Sign-in and SSO](#sign-in-and-sso)).
- CPU transcoding only.
- No LAN auto-discovery or DLNA.
- Backups include the media folder.
- A few-second window at first start in which the wizard could be completed by someone
  else (see [First run](#first-run)).
- Not yet run on a Hola host: the qualification record is Community. Nothing in this
  package has been exercised on a running Hola server.
