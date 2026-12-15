# open-webui

[Open WebUI](https://openwebui.com) ([source](https://github.com/open-webui/open-webui)) —
a self-hosted chat interface for large language models — packaged for Hola to talk
to any OpenAI-compatible API you bring, with an **optional**, **CPU-only**
[Ollama](https://ollama.com) you can enable at install to run models on the host
itself.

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
| `ENABLE_OLLAMA_API` | `true` | Turn off when you leave **Bundled Ollama** off, so Open WebUI stops trying to reach it. |
| `OPENAI_API_BASE_URL` | `https://api.openai.com/v1` | Any OpenAI-compatible endpoint. |
| `OPENAI_API_KEY` | blank (optional) | Leave blank to use only Ollama. |
| `OLLAMA_KEEP_ALIVE` | `5m` | Advanced. |

The connection settings (`ENABLE_OLLAMA_API`, `OPENAI_API_*`) are Open WebUI
"persistent config": the environment value applies until an admin saves the
Connections page in the Admin Panel, after which the saved value wins and editing
the env var does nothing. Manage connections in the UI after the first start.

### "Open WebUI only" vs "with bundled Ollama"

You choose at install. The manifest declares one optional Compose profile, `ollama`
(try-hola/hola#162): the install wizard shows it as a **Bundled Ollama (local
models)** checkbox, off by default, and the CLI takes
`hola install open-webui --profile ollama`. Left off, only the `open-webui`
container runs and Ollama's ~3.5 GB image is never pulled; set
`ENABLE_OLLAMA_API=false` too, so Open WebUI does not keep trying to reach it.

The choice is fixed for the life of the deployment: Hola has no way to enable a
profile on an existing install, so adding Ollama later means installing again (back
up and restore your data). On a Hola older than the profile support the checkbox
does not appear and Ollama never starts.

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

Open WebUI reads its OAuth settings from the environment on every start (they are
not persistent config), so re-provisioning SSO takes effect on the next restart.

**Without Hola SSO** the app keeps its own login: the **first account created on the
sign-up page becomes the admin**, so create it straight after install, before
anyone else can reach the URL. Later sign-ups are `pending` until an admin approves
them.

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

- Bundled Ollama is an install-time choice and cannot be switched on or off later
  without reinstalling.
- Models (with Ollama enabled) are included in every backup.
- First start needs outbound access to Hugging Face for the embedding/speech models.
- CPU-only inference is slow for anything above a few billion parameters.
- Open WebUI's licence forbids removing its branding for deployments above 50 users
  without permission; this bundle changes no branding.

## Publish

```bash
./bin/push-oci-package.sh open-webui ghcr.io/try-hola apps
```
