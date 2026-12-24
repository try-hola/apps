# code-server

[code-server](https://github.com/coder/code-server) runs VS Code on your server and
serves it to the browser: the editor, an integrated terminal and the extension
marketplace (Open VSX), from any machine with a browser. Packaged for Hola from the
official `codercom/code-server` image.

> **This is a remote shell.** Anyone who can open the editor can run any command as the
> container user, read everything under its home directory, and reach anything the
> container can reach on the network. The package therefore lets in only members of
> Hola's `hola-admins` group, and only through Hola's sign-in.

## What you get at install

| Service | Image | Role |
| --- | --- | --- |
| `gate` | `nginxinc/nginx-unprivileged:1.31-alpine-slim` | The ingress service (port 8080). Checks Hola's per-install identity secret, then proxies to the editor (HTTP and WebSockets). |
| `code-server` | `codercom/code-server:4.150.0` (Debian 13) | The editor, as the `coder` user (uid 1000). Not on Hola's shared network. |
| `code-server-init` | same image | One-shot: makes the home directory writable by `coder` and creates `~/project`. Exits. |

Both images publish `linux/amd64` and `linux/arm64`.

The editor opens `/home/coder/project` on first visit. The image ships git, git-lfs,
curl, wget, an SSH client, zsh, nano and vim; no language toolchains (Node, Python, Go…)
beyond what Debian's base provides. Install those in your home directory (see below).

### Data

Everything that persists is one directory:

| Host (under the app's data root) | In the container | Holds |
| --- | --- | --- |
| `home/` | `/home/coder` | settings and installed extensions (`~/.local/share/code-server`), `~/.config`, shell history, SSH keys you create, your projects (`~/project`) |

Anything outside `/home/coder` belongs to the image and is reset whenever the container
is recreated (an upgrade, a configuration change). Install tools into your home
directory so they survive: a version manager (`nvm`, `pyenv`, `rustup`), `pipx`, or
plain downloads into `~/.local/bin`.

## Sign-in and access control

- **Hola SSO (forward-auth).** code-server has no OIDC/OAuth support of its own, so
  Hola puts its Authentik login in front of the app (`auth.mode: forward-auth`), and
  restricts it to the **`hola-admins`** group (`auth.forwardAuth.allowedGroups`). Other
  Hola users are refused by the login, not by the app. To let someone else in, add
  them to `hola-admins` in Authentik.
- **code-server's own password is off** (`--auth none`), so there is one login, not two.
  That is only safe because nothing but the SSO gate can reach the editor:
  - The `code-server` service is not the ingress service, so Hola does not attach it to
    its shared network; it is reachable only from `gate` on the app's own network.
  - `gate` refuses (HTTP 403) every request that does not carry the per-install secret
    `IDENTITY_SECRET`, which Hola sends in `X-Hola-Identity-Secret` on the SSO-gated
    route only (`auth.forwardAuth.identitySecretEnv`). Another app's container on the
    shared network, which never passed the login, gets a 403 rather than a shell. The
    secret is stripped before the request reaches the editor.
- **Needs Hola 0.11.0-rc.11 or later.** Older Hola releases never send the identity
  secret header, so on those the app installs but every page is a 403. That is the
  safe failure; upgrade Hola.

### Secrets

| Env | Where it comes from | Notes |
| --- | --- | --- |
| `IDENTITY_SECRET` | generated at install (64 hex characters), under **Advanced** | Shared between Hola's gate and the bundle's `gate`. Nothing to configure. |

There is no code-server password to look up: `~/.config/code-server/config.yaml` may
still contain the random password code-server writes on first start, but it is not used
(`--auth none` on the command line takes precedence over the file).

## Privileges

None. The editor runs as an unprivileged user under Hola's default hardening
(`no-new-privileges`). That has two visible consequences:

- **`sudo` does not work** (the image grants `coder` passwordless sudo, but
  `no-new-privileges` blocks the setuid step). `apt install` is therefore unavailable;
  it would not persist anyway, since only the home directory does.
- The container log shows one `fixuid is not running as root` message at every start.
  It is harmless: the image's start script runs `fixuid` to adjust the user's uid, which
  is already correct here, and continues.

The Docker socket is not mounted, and the app cannot start containers.

## Upgrading

Upgrades are a new image pin in a new bundle version. code-server keeps no database:
settings and extensions are files in the home directory and are read by the new
version. An extension that does not support the new VS Code engine is disabled by the
editor until you update it. A pre-upgrade backup is recommended, not required.

Release notes: <https://github.com/coder/code-server/releases>.

## Backup

The manifest accepts `backup@1` with no hooks: everything lives in `home/` as plain
files, so a file-level copy is a complete backup. Large caches (`~/.cache`,
`node_modules` in your projects) are included; clear them if backups grow.

## More than one copy

`multiInstance` is on: each copy (one per person or per project, say) gets its own
subdomain, its own home directory and its own SSO application, and shares nothing with
the others.

## Known limitations

- No `sudo`/`apt` (above). Tools have to be installed in the home directory.
- Access is limited to `hola-admins`; there is no install-time option to widen it.
- On Hola older than 0.11.0-rc.11 every request is refused (above).
- Ports you run inside the editor are reachable through code-server's built-in
  `/proxy/<port>/` path (behind the same sign-in), not on their own subdomain.
- Not yet exercised on a real Hola host: see `qualification/code-server.json`.
