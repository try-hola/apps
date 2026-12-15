# open-webui

[Open WebUI](https://openwebui.com) ([source](https://github.com/open-webui/open-webui)) —
a self-hosted chat interface for large language models — packaged for Hola to talk
to any OpenAI-compatible API you bring, with an **optional**, **CPU-only**
[Ollama](https://ollama.com) you can enable to run models on the host itself.

> **Untested on a host.** This bundle was written and checked against upstream's
> source and the registries; it has not yet been installed on a real Hola host.
> Its qualification level is **Community** — see
> [`qualification/open-webui.json`](../../qualification/open-webui.json).

## What you get

| Service | Image | Role |
| --- | --- | --- |
| `open-webui` | `ghcr.io/open-webui/open-webui:v0.14.0` (digest-pinned) | Web UI + API, the ingress service (port **8080**) |
| `ollama` | `ollama/ollama:0.40.22` (digest-pinned) | **Optional** (Compose profile `ollama`, off by default). Local model server, CPU only, private to the app (`http://ollama:11434`) |

Both images publish `linux/amd64` and `linux/arm64`. No host ports: Hola routes
`https://open-webui.<base domain>` through Traefik to port 8080. Ollama is never
exposed outside the app's own network.

### Persistence (all under `${HOLA_APP_DATA}`)

| Host path | Container path | Holds |
| --- | --- | --- |
| `data/` | `/app/backend/data` | Open WebUI's SQLite database (`webui.db`: users, chats, settings), uploaded files, the vector index, and model caches (`cache/`) |
| `ollama/` | `/root/.ollama` | Downloaded Ollama models (only with the Ollama option) |

## Storage and memory: plan for the models

This section applies when you enable the bundled Ollama. **Models are big, and they all land in `${HOLA_APP_DATA}/ollama`.** Approximate
sizes for the default (4-bit quantized) downloads from the Ollama library:

| Model | Download / disk | RAM while loaded |
| --- | --- | --- |
| `llama3.2:1b` | ~1.3 GB | ~2–3 GB |
| `llama3.2` (3B) | ~2 GB | ~3–4 GB |
| `llama3.1:8b` | ~4.9 GB | ~6–8 GB |

Budget at least **10 GB free disk** for a couple of small models, plus the images
themselves: Ollama's image is ~3.5 GB compressed (it ships GPU libraries even though
this bundle never uses a GPU) and Open WebUI's ~1.5 GB. On first start Open WebUI
also downloads its embedding and speech-to-text models (a few hundred MB) from
Hugging Face into `data/cache`, because the copies baked into the image sit under the
bind-mounted data directory and are hidden by it.

**CPU only.** There is no GPU passthrough on Hola (the Ollama container has
`NVIDIA_VISIBLE_DEVICES=void` so a host with the nvidia runtime does not hand it one
anyway). Generation speed depends entirely on the host CPU and RAM bandwidth; small
(1–3B) models are the practical choice on a typical home server, and 7–8B models are
markedly slower. Models stay loaded in RAM for `OLLAMA_KEEP_ALIVE`
(default `5m`) after the last request.

**Backups include the models.** Hola's snapshot copies the whole data root, and the
manifest has no way to exclude a directory, so every model you pull is in every
backup. Delete models you no longer use (Admin Panel → Settings → Models).

## Install-time settings

| Variable | Default | Notes |
| --- | --- | --- |
| `WEBUI_SECRET_KEY` | generated | Signs sessions. Set by the wizard; changing it signs everyone out. |
| `OPENAI_API_BASE_URL` | `https://api.openai.com/v1` | Any OpenAI-compatible endpoint. |
| `OPENAI_API_KEY` | blank (optional) | Leave blank to use only Ollama. |
| `OLLAMA_KEEP_ALIVE` | `5m` | Advanced. |

The connection settings (`OPENAI_API_*`, and the Ollama switch below) are Open
WebUI persistent config. Open WebUI v0.14 copies the environment values into its
database on the **first start** (keys it does not have yet) and reads the database
from then on, so editing these variables later does nothing. Manage connections in
Admin Panel → Settings → Connections after the first start.

### "Open WebUI only" vs "with bundled Ollama"

The manifest declares one optional Compose profile, `ollama` (try-hola/hola#162):
the install wizard shows it as a **Bundled Ollama (local models)** checkbox, off by
default, and the CLI takes `hola install open-webui --profile ollama`. Left off,
only the `open-webui` container runs and Ollama's ~3.5 GB image is never pulled.

Open WebUI's Ollama connection follows the checkbox on the first start: the
compose file sets `ENABLE_OLLAMA_API` from `HOLA_PROFILE_OLLAMA`, which Hola
(try-hola/hola#702) sets to `true` or `false` for every profile the manifest
declares. The URL (`http://ollama:11434`) is configured either way. A Hola without
#702 does not set the variable, so the connection starts **off** even with the
checkbox ticked; switch it on as below.

**Changing it after install.** A Hola server with try-hola/hola#702 lets you turn
the profile on or off on an existing install; it re-runs Compose with the new
profile set. Open WebUI does **not** pick the
change up by itself, because it only reads `ENABLE_OLLAMA_API` on its first start.
Afterwards, as an admin, open **Admin Panel → Settings → Connections** and set the
**Ollama** switch to match:

- profile turned **on**: switch Ollama on, then pull a model;
- profile turned **off**: switch Ollama off, otherwise Open WebUI keeps trying to
  reach `http://ollama:11434`. Models already pulled live in
  `${HOLA_APP_DATA}/ollama` and stay in every backup; delete them (Admin Panel →
  Settings → Models) before turning the profile off if you want the space back.

On an older Hola the choice is fixed for the life of the deployment: adding Ollama
later means installing again (back up and restore your data; the restored
database keeps its old Ollama switch, so set it as above). On a Hola older than
the profile support (#162) the checkbox does not appear and Ollama never starts.

## Sign-in (native OIDC, Hola SSO)

When Hola SSO is configured, Hola registers an OIDC client in Authentik and injects
its credentials; the compose maps them onto Open WebUI's variables:

- `OPENID_PROVIDER_URL` — built as `${OIDC_ISSUER_URL}.well-known/openid-configuration`
  (Open WebUI wants the discovery URL).
- `OAUTH_CLIENT_ID` / `OAUTH_CLIENT_SECRET` — from Hola.
- Redirect URI `https://open-webui.<base domain>/oauth/oidc/login/callback` (plus the
  legacy `/oauth/oidc/callback`), registered by Hola.
- `ENABLE_OAUTH_SIGNUP=true` — the first SSO login creates the account.
- `ENABLE_SIGNUP=false` — no local sign-ups once SSO is on.
- **Admins come from Hola's `hola-admins` group.** Hola emits an `openwebui_role`
  claim (`admin` for `hola-admins` members, `user` for everyone else) and
  `ENABLE_OAUTH_ROLE_MANAGEMENT=true` applies it on every login. Everyone else who
  can sign in to Hola gets a normal user account.

Open WebUI reads its OAuth settings (`OAUTH_*`, `OPENID_PROVIDER_URL`,
`ENABLE_OAUTH_SIGNUP`, `ENABLE_OAUTH_ROLE_MANAGEMENT`) from the environment on every
start (they are not persistent config), so re-provisioning SSO takes effect on the
next restart.

`ENABLE_SIGNUP` and `WEBUI_URL` are different: Open WebUI v0.14 copies them into its
database on the **first start** only (`ui.enable_signup`, `webui.url`) and reads the
database from then on. An install that first started without SSO would therefore
keep local sign-up open after SSO is switched on. To close that gap the manifest
has an SSO setup step (`auth.oidc.setup`) that Hola runs inside the `open-webui`
container after every deploy and restart while SSO is configured. It uses Open
WebUI's own config layer (`open_webui.models.config.Config`, the code the Admin
Panel saves through) to:

- turn **local sign-up off** (`ui.enable_signup = false`), and
- set the **WebUI URL** (`webui.url`) to `https://open-webui.<base domain>`, which
  Open WebUI uses to build the OAuth redirect URI.

The step only writes a key whose value differs, and the change takes effect at
once without a restart (Open WebUI reads these keys from the database on each
request). While SSO is on, turning sign-up back on in Admin Panel → Settings →
General lasts only until the next deploy or restart. The local login form stays
on, so an existing local admin can still sign in.

**Without Hola SSO** the app keeps its own login: the **first account created on the
sign-up page becomes the admin**, so create it straight after install, before
anyone else can reach the URL. Open WebUI then turns sign-up off by itself; to let
others register, an admin switches it back on in Admin Panel → Settings → General
(new accounts wait as `pending` until approved). If you later switch Hola SSO
**off**, sign-up stays off (the database value wins); turn it on there if you want
local sign-ups again.

## Backup and restore

`accepts: ["backup@1", "restore@1"]` with no hooks: Open WebUI's default database is
SQLite inside `data/`, which a file-level snapshot captures (crash-consistent, not
transaction-consistent — the same as every SQLite app in this catalog). Restore is a
plain copy back of the data root.

## Upgrading

Open WebUI migrates its database forward on start and does not support going back,
so the manifest requires a pre-upgrade backup (`preUpgradeBackup: "required"`).
Read the [release notes](https://github.com/open-webui/open-webui/releases) before
bumping either image; Ollama keeps its models across versions.

## Known limitations

- With Hola SSO on, local sign-up and the WebUI URL are enforced by a setup step on
  every deploy and restart; changing either in the Admin Panel lasts only until
  then. If SSO is switched off again, sign-up stays as it was last set.
- Switching Bundled Ollama on or off after install needs a Hola server with
  try-hola/hola#702 (older ones need a reinstall), and Open WebUI's Ollama switch
  in Admin Panel → Settings → Connections must then be flipped by hand to match.
- Models (with Ollama enabled) are included in every backup.
- First start needs outbound access to Hugging Face for the embedding/speech models.
- CPU-only inference is slow for anything above a few billion parameters.
- Open WebUI's licence forbids removing its branding for deployments above 50 users
  without permission; this bundle changes no branding.

## Publish

```bash
./bin/push-oci-package.sh open-webui ghcr.io/try-hola apps
```
