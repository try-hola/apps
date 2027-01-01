# 🛩️ Hangar

[Hangar](https://github.com/get2knowio/hangar) — a self-hosted, single-operator
**fleet control plane** for your git repositories. It aggregates the repos across one
or more provider connections (GitHub today, Gitea designed-for) into one dashboard,
scores each repo against a declarative best-practice **policy**, and lets you remediate
hygiene drift in place — every content change delivered as a **pull request, never a
push**. Packaged for Hola.

Reachable at `https://hangar.<HOLA_BASE_DOMAIN>` once installed.

## Stack

- **Single container** (`hangar`, upstream **0.5.5**) — Python 3.14 + FastAPI backend that also serves the
  built React SPA, on port **8000**. State is SQLite in the `data` volume (`/data`).
- **No host ports** — Hola routes ingress through Traefik to container port **8000**.
- A tiny one-shot `hangar-init` chowns the bind-mounted `/data` to Hangar's non-root
  user (uid 10001) before the app starts, so it can create the SQLite database.

## Authentication

Hangar has **no local user system** — it is *fail-closed* and delegates login to your
SSO. This package ships `auth.mode: native-oidc`, so Hola provisions a per-app Authentik
OIDC client and Hangar runs the OIDC Authorization-Code + PKCE flow against it directly
(as a confidential client), serving its own `/auth/*` login endpoints. The authenticated
Authentik username is recorded as the operator in Hangar's audit log.

**Only Hola admins can sign in.** Hangar holds a GitHub App private key and opens pull
requests, so this package admits members of `hola-admins` only, as `code-server` does.
Hangar reads the standard `groups` claim, which Authentik's default *profile* scope mapping
already includes in the ID token, and admits a user only if `hola-admins` is in it,
re-checking on every request (`HANGAR_OIDC_GROUPS_CLAIM=groups`,
`HANGAR_OIDC_ALLOWED_GROUPS=hola-admins`). Other Authentik users are turned away. Hola adds
nothing Hangar-specific to Authentik: the package checks Hola's own admin group rather than
defining a role of its own. A token without the claim, or without `hola-admins` in it, is
refused, so a misconfigured provider admits nobody rather than everybody.

> **Why not forward-auth?** Hangar's dashboard is a React SPA whose data layer is XHR
> (`fetch`). Behind a forward-auth proxy, an unauthenticated XHR is answered with a
> cross-origin `302` to the IdP, which the browser refuses to follow inside a CORS fetch —
> the page renders blank. App-native OIDC avoids this: unauthenticated API calls get a
> clean `401`, and sign-in is a top-level browser redirect the SPA performs itself.
> (Releases ≤ 1.3.0 of this package used `forward-auth` and are affected; upgrade to fix.)

## Configuration

The install wizard collects:

- **`HANGAR_SECRET_KEY`** (required, secret, generated) — a [Fernet](https://cryptography.io/en/latest/fernet/)
  key that encrypts provider credentials (GitHub App private key, webhook secrets, tokens)
  at rest. Keep it: without it Hangar cannot read the credentials it stored. To make one by
  hand:

  ```bash
  python -c 'from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())'
  ```

- **`HANGAR_SESSION_SECRET`** (required, secret, generated) — signs the login session.
  Hangar requires it in SSO mode, separate from the encryption key. Existing installs get one
  generated on upgrade; changing it signs everyone out.

- **Agent access (MCP)** (`HANGAR_AGENT_ACCESS`, off by default) — see
  [Agent access (MCP)](#agent-access-mcp).

Everything else uses safe defaults (SQLite persistence, a 5-minute poll interval). After
install, connect a provider from Hangar's *Providers* screen to start watching real
repositories; until then the dashboard is empty. As of upstream **0.3.0** you can use the
one-click **"Connect with GitHub"** flow (this package sets `HANGAR_BASE_URL` to your
Hola URL so the GitHub App callbacks resolve correctly), pick a per-connection host for
**GitHub Enterprise Server / GHEC**, or paste GitHub App credentials manually. By default
the auto-created GitHub App is **private** (installable on your personal account only); turn
on **Install on Organizations** (`HANGAR_GITHUB_APP_PUBLIC=true`) *before* connecting if you
want to pick repos from your orgs too — one Hangar connection per org. To explore with sample
data instead, you can set `HANGAR_SEED_DEMO_DATA=true`.

### Agent access (MCP)

Hangar 0.5.5 lets coding agents read its findings over [MCP](https://modelcontextprotocol.io)
(upstream [`docs/agent-mcp.md`](https://github.com/get2knowio/hangar/blob/v0.5.5/docs/agent-mcp.md)),
and this package runs it in **platform mode** (`HANGAR_AGENT_AUTH=platform`): agent identity and
access belong to Hola, not Hangar.

- **Through Hola's MCP gateway only.** The manifest declares Hangar's endpoint (`mcp` block, id
  `hangar`, `/mcp` on port 8000), which a host with Hola's MCP provider enabled lists under
  **Settings → MCP**. Who may use it, and which tools, is Hola's to decide.
- **Hangar issues no agent tokens.** It accepts only the gateway's generated service token
  (`HANGAR_AGENT_SERVICE_TOKEN`) on `/mcp` and `/api/v1/agent/`. Rotate it by changing the value
  and redeploying.
- **Only the gateway's network reaches them.** `HANGAR_AGENT_PLATFORM_PEERS=local` admits only
  containers on Hangar's own networks (not the Docker host), and only requests without forwarding
  headers that address Hangar by its container IP. That is how Hola's gateway calls it. A request
  through the public route (Traefik) gets what any unknown page gets, even with the right token, so
  the endpoint does not appear to exist from outside. Providers → Agent access no longer shows
  Hangar's own MCP URL.
- **On, off and scope live inside Hangar**, on **Providers → Agent access**: the agent-access switch
  (the install toggle only sets its starting state), which connections the gateway may read, and
  whether it may request verifications (fresh provider reads). Opening pull requests is never
  possible through the gateway.
- **One caller, one budget.** Every agent behind the gateway reaches Hangar as the service token,
  with its own request budget (600 a minute by default); per-user limits are the gateway's job.

### Postgres (optional)

Hangar defaults to SQLite, which is plenty for a single-operator homelab. To run against
an external Postgres instead, set the discrete `HANGAR_POSTGRES_*` environment variables
(`HANGAR_POSTGRES_HOST` switches Hangar to Postgres and takes precedence over the SQLite
default).

## Upgrading to 2.0.0 (Hangar 0.5.5)

This is a **breaking** bundle major, and Hola asks you to confirm it and takes a backup first
(`preUpgradeBackup: required`):

- **Access narrows to `hola-admins`** (see [Authentication](#authentication)). Other Authentik
  users who could sign in before are turned away.
- **`HANGAR_SESSION_SECRET` is new and required.** Hangar refuses to start in OIDC mode (since
  0.4.0) without an allowlist and a dedicated session secret; this package supplies both. Everyone is
  signed out once, because sessions are no longer signed with the encryption key.
- **One-way database migration.** On first start Hangar 0.5.5 writes its own pre-migration
  backup under `/data` and migrates the SQLite database in one transaction (Alembic). An older
  Hangar refuses to start on the migrated database, so going back means restoring the
  pre-upgrade snapshot, not just the old bundle. Upstream's
  [upgrade notes](https://github.com/get2knowio/hangar/blob/v0.5.5/CHANGELOG.md) (read those of
  0.4.0, 0.5.0, 0.5.1, 0.5.2, 0.5.3, 0.5.4 and 0.5.5: 1.4.x ships Hangar 0.3.11, and upstream rehearses 0.3.11 → 0.5.x directly) and
  [upgrade and rollback guide](https://github.com/get2knowio/hangar/blob/v0.5.5/docs/operations/upgrade-rollback.md)
  have the details.
- **Scores change on upgrade, honestly.** Coming from 1.4.x (Hangar 0.3.11), both of these apply,
  each announced by one entry in the score history:
  - Hangar 0.5.0 leaves checks that do not apply to a repository out of its score (for example
    `pinned_deps` on a repository with no Dockerfile, `two_fa` on a user-owned one) instead of
    counting them as passes or permanent unknowns.
  - Hangar 0.5.1 counts secret scanning and dependency review only on public repositories,
    unless you override that per repository, so the scores of private repositories can rise.

  Repositories read *awaiting evaluation* until their next sync. Checks added since your policy
  (for example `dependency_graph`, `readme_badges`, and 0.5.1's new private vulnerability
  reporting check from catalog v3) appear as *Preview · not scored* and are scored nowhere until
  you accept them.
- **Hangar 0.5.2** adds no migration over 0.5.1. Its connection switcher shows each connection's
  health (a read-only connection is labelled in words, not shown yellow); accepting preview checks
  states why any repository's score did not change, and offers a refresh when repositories are
  awaiting their next sync; and *Add connection* can adopt a GitHub App that already exists on
  GitHub (for example one left behind by an earlier install) instead of creating a second one.
- **Hangar 0.5.3** adds one migration (an `install_settings` table, taken under the same
  pre-migration backup), so upgrading from an earlier 2.0.0 pre-release migrates again. It adds the
  in-Hangar agent-access switch and the gateway's service token described in
  [Agent access (MCP)](#agent-access-mcp), and this bundle needs Hola **0.11.0-rc.20** or later
  (`minHolaVersion`), the first release that accepts an `mcp` declaration.
- **Hangar 0.5.4** adds no migration over 0.5.3. This package switches it to platform mode: agent
  tokens issued earlier inside Hangar stop working (they are listed as suspended and can be
  revoked), and agents reach Hangar only through Hola's MCP gateway.
- **Hangar 0.5.5** adds no migration over 0.5.4. In platform mode it answers the agent paths only
  to the platform's network (`HANGAR_AGENT_PLATFORM_PEERS`, which this package sets to `local`) and
  refuses to start without it. It also brings Hangar's new wordmark, monogram and palette.

### Pre-release

`2.0.0-rc.8` (Hangar 0.5.5) is published on the `rc` channel from
[try-hola/apps#263](https://github.com/try-hola/apps/pull/263) while it is qualified; the stable
channel stays on 1.4.x until it graduates. Install it deliberately on the `rc` channel, as
[release channels](../../docs/release-channels.md) describes.

## Deploy

```bash
hola bundle deploy -p src/hangar/src --app-id hangar --port 8000
```

Or install it from the Hola web catalog once published.
