# Manifest reference

`src/<app>/src/manifest.json` tells Hola how to run and show an app. This page has one
section per top-level property of [`schemas/manifest.schema.json`](../../schemas/manifest.schema.json),
which is the authority: where this page and the schema disagree, the schema wins.
`bin/check-docs.mjs` fails CI when a property is added to the schema without a section here
(or a section outlives its property). The README's [`manifest.json`](../../README.md#manifestjson)
section has the longer explanations and worked examples for contracts, backup hooks and push.

Required: `name`, `version`, `title`, `description`, `ingress`.

Check a manifest with `node bin/validate-manifest.mjs src/<app>/src/manifest.json`.

### `name`

The app id. Lowercase letters, digits and dashes; matches the package directory and
`package.json` `name`.

### `version`

The Hola bundle version, semver. It describes the impact on the Hola user, not upstream's
number: a one-way data migration is a bundle **major** even when upstream calls it a patch
(see the [release policy](release-policy.md)). Must equal `package.json` `version`. A
pre-release (`1.2.0-rc.1`) publishes on its own channel.

### `title`

The display name shown in the catalog and the README table.

### `description`

One or two sentences on what the app does, shown under the title.

### `icon`

An emoji or an icon URL (the catalog uses `https://raw.githubusercontent.com/try-hola/apps/main/icons/<app>.svg`).

### `category`

A short grouping for the catalog (`apps`, `tools`, `developer-tools`).

### `tags`

Free-form search keywords.

### `ingress`

Where Hola's front door routes: `service` (a real service in `compose.yaml`; it also
receives injected SSO environment) and `port` (the container port it listens on).
`largeUploads: true` asks for the one-hour request window for slow uploads; hosts without
it install the app with the normal window.

### `defaultEnv`

Typed environment variables the install wizard shows: each with a key, a type, a default or
a generator (for secrets), and whether it is required. Defaults may use platform tokens such
as `${HOLA_APP_HOST}` only once the Hola release you target resolves them.

`upgradeValue` (optional string) is the value an **upgrade** gives a key the running release
did not declare; a fresh install gets `value`. Use it when a setting you add would otherwise
change what an existing install does (for example a new access setting that closes a route a
fresh install should not have, while existing installs keep it). It must be a valid value of
its own key (an enum option, matching `pattern` and length, valid for its `type` and range,
non-empty when `required`), is
never allowed on a secret, and needs a `minHolaVersion` at or above the Hola release that
honours it (the same release as `mcp@1`). A key the running release declared keeps its value.

A generator (`generate`, only with `isSecret: true`) is a `kind` and an optional `length` in
bytes (default 32): `hex` (lowercase hex), `base64` (urlsafe base64 without padding),
`base64-standard` (standard base64 with `=` padding, the part after `base64:` in a
Laravel-style `APP_KEY`) or `fernet` (a Fernet key, always 32 bytes). `base64-standard` needs
a `minHolaVersion` at or above the first Hola release that mints it (try-hola/hola#707); no
release does yet, so CI refuses a bundle that uses it until the validator records that
release.

### `defaults`

Install-time defaults: `ports` (container ports, never host-published by Hola) and
`volumes` (container paths to persist).

### `auth`

SSO integration. `mode`: `forward-auth` (Hola's login in front of the app), `native-oidc`
(the app speaks OIDC; Hola registers a client and injects the issuer, client id and secret
through `oidc.env`), `native-ldap`, or `none` (the app keeps its own login). `fallback:
"forward-auth"` puts Hola's login in front of a `native-oidc` or `none` app as well.
A `native-oidc` app can add `oidc.roleClaim` (`claim`, and optional `adminGroup`,
`adminValue`, `memberValue`, `scope`, `shape`) for an admin/member role claim; `shape` is
`"string"` (the default) or `"array"` (a one-element list, for an app that reads roles from
a groups-style claim; it needs a `minHolaVersion` floor at the first Hola release that
honours it, and CI refuses it until one does). Declare `auth@1` in `accepts` when using
SSO. For an app with its own login and no fallback, omit the `auth` block and `auth@1`.

### `consumes`

A cross-app capability this app reads, such as `app-registry` (Homepage). `apps-data` is
deprecated: a backup engine declares `provides: ["backup@1"]` instead.

### `minHolaVersion`

The oldest Hola release this bundle version runs on: a floor, not a range. Declare it only
when the bundle needs a required-class feature (auth, consumes, provides, accepts, security,
backup, restore) introduced at or after the enforcement release. A floored version is
published under `gatedVersions[]`, which only enforcing hosts read.

### `multiInstance`

`true` lets an operator install a second copy without an override. Only when two copies
share nothing host-wide (Calibre-Web, one per library). Leave it off for apps that act on
the whole host.

### `provides`

Contracts this app performs for other apps (`backup@1`, `restore@1`, `container-logs@1`).
Each carries a provider grant — elevated access disclosed to the operator for consent at
install — so a provider is checked by the `privileges` qualification case.

### `accepts`

Contracts this app opts in to being a subject of. `backup@1` means "back me up". Declare it
for every app with data worth keeping, even one that needs no hooks (SQLite, flat files):
without it Hola cannot tell a stateless app from one that was never wired.

### `upgrade`

Upgrade-safety metadata Hola shows before a promote: `breaking` (forces an acknowledgement),
`minFromVersion` and `waypoints` (versions an upgrade must not skip), `upgradeNotesUrl`, and
`preUpgradeBackup` (`required`, `recommended`, `none`). The record's `upgradeAudit` says
which hazards (H1–H8, try-hola/hola#284) these cover and which have no field yet.

### `backup`

How the app takes part in `backup@1`: one participation (object form) or a list, each with
optional `preHook`/`postHook` commands run in a named service — a database dump before the
files are copied, for example. Requires `backup@1` in `accepts`. A database service with no
pre-hook is a gap the qualification record must name.

### `backupExclude`

Re-creatable paths (a cache, downloaded models) the `backup@1` provider leaves out of new
captures: at most 32 literal paths relative to the data root, never a pattern, never
`.hola`. Requires `backup@1` in `accepts`. Never list the directory a pre-hook dumps into
or anything a restore hook reads, and remember that a restore restores whatever the capture
holds, so older captures still bring the paths back. See
[Backup exclusions](../../README.md#backup-exclusions-backupexclude).

### `restore`

The acceptor side of `restore@1`, per backup participation: how a restored copy is put back
(a hook that loads the dump, for example).

### `push`

Directories the app accepts bulk data into with `hola app data push` (an ebook library, a
media tree). Requires `push@1` in `accepts`.

### `mcp`

> **Not shipped yet.** No Hola release reads this block today. Only the two pilot bundles,
> Omnigraph and Hindsight, declare it; they are floored at the Hola release that honours
> `mcp@1` and stay unmerged until it ships (see [MCP pilot rollout](../mcp-pilot-rollout.md)).
> CI fails any other bundle or example that declares it (try-hola/hola spec 002).

Internal MCP endpoints the app offers to the platform's aggregate endpoint. An array of
1 to 8 entries (a single object is not accepted); each names a compose `service`, a `port`, a
canonical `path` and an `auth` mode (`none`, or `bearer` with `secretEnv` naming an
`isSecret` `defaultEnv` entry). A `{name}` segment of `path` is filled from a non-secret
`defaultEnv` entry named in `params` (at most two). `transport` is `streamable-http`. There is
no URL, host, network, alias, header or policy key. Requires `mcp@1` in `accepts` (and
`provides` may not name it) and a `minHolaVersion` floor at or above the first release that
honours it.

Declaring exposes nothing: the operator enables MCP per deployment and consents to each
endpoint, and Hola reaches the service over the app's own network. The service must be a
single container (no `deploy.replicas` or `scale` above 1), have no `network_mode`, and be on
the default network.

### `profiles`

Optional Compose profiles the operator can enable at install, each gating a heavy,
opt-in service (`profiles: [<key>]` in `compose.yaml`) — a local model server next to a
chat UI, for example. `key` is the profile name; `label`/`description` drive the wizard
checkbox; `default: true` pre-selects it. On Hola versions with post-install profile changes,
operators can update the selection on an existing deployment. Every key must gate a service,
every profiled service must be declared, and the ingress service must run without a profile.
See [Compose profiles](../../README.md#compose-profiles-profiles).

### `security`

Elevated container permissions, each with a `reason` shown to the operator for consent:
`allow-privilege-escalation` (sudo inside a desktop) or `privileged` (a Docker-in-Docker
sidecar, on the services named). Omit for the fully hardened default.
