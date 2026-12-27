# hindsight

[Hindsight](https://github.com/vectorize-io/hindsight) gives AI agents long-term memory. An agent
**retains** what it learns, **recalls** it later by meaning, and can **reflect** across everything in
a memory bank. Agents use it over a REST API or MCP; a web UI browses and manages the banks.
MIT-licensed, by Vectorize. Hola is not affiliated with them.

## What you need

An LLM for Hindsight's own work: extracting facts from what agents retain, consolidating them, and
reflecting. Pick it at install:

| Provider | What to enter |
| --- | --- |
| **Anthropic** (default) | An Anthropic API key. The default model is `claude-haiku-4-5`; set *LLM Model* to change it. |
| OpenAI, Gemini, Groq | That provider's API key. |
| **xAI Grok, SuperGrok subscription** | Nothing at install. Pick *xAI Grok, SuperGrok subscription*, then sign in once (below). Usage counts against the subscription; the default model is `grok-4.5`. For a metered xAI API key instead, pick *OpenAI*, set *LLM Base URL* to `https://api.x.ai/v1` and enter the key. |
| Ollama, LM Studio | *LLM Base URL* pointing at your server (e.g. `http://ollama.lan:11434/v1`); no key. |
| None | Nothing. Retain stores the raw text and recall searches it; no fact extraction or reflect. |

Embeddings (`BAAI/bge-small-en-v1.5`) and reranking (`cross-encoder/ms-marco-MiniLM-L-6-v2`) run
locally inside the container, so the LLM key is the only external dependency. With a hosted provider,
the text agents retain is sent to that provider for extraction.

Plan on 3–4 GB of RAM. The API image is about 2.8 GB because it carries the local models.

### Signing in to a SuperGrok subscription

The `xai-oauth` provider uses xAI's device-code sign-in, which the running service never starts on
its own. Run it once on the Hola host after install, in the API container:

```sh
# <deployment-id> is the ID `hola deployments` lists, e.g. hindsight-1a2b3c4d
docker exec -it hola-<deployment-id>-hindsight-api-1 \
  python -m hindsight_api.engine.providers.xai_oauth_auth login
```

It prints a verification URL and a code; approve them in a browser signed in to the subscribed xAI
account. The credential is written to `${HOLA_APP_DATA}/llm-auth/xai_oauth.json` (owner-only), and
Hindsight rewrites it on each token refresh, because xAI rotates the refresh token. It is on app
data, so it survives redeploys and upgrades. It is **not** in the backup: after a restore onto a new
host, sign in again. xAI may refuse API access on some SuperGrok tiers (`403`); Hindsight reports
that as an entitlement error, and an API-key provider is the fallback.

## Connecting an agent

**Through Hola's MCP gateway (recommended).** The package declares three `mcp@1` endpoints, `bank1`
to `bank3`, one per memory bank named in the *MCP memory bank 1/2/3* settings (bank 1 defaults to
`default`; an empty slot reads as "Not in use", is not offered for consent and is not routed). Agents reach them through Hola's
single MCP address with Hola's sign-in; the gateway presents the app a separate **MCP Gateway Token**.

- The MCP Gateway Token opens `/mcp` and **not** the REST API; the Agent API Key opens REST and **not**
  `/mcp`. Hindsight has no per-bank key, so the MCP Gateway Token reaches **every** bank over MCP. Hola's
  profiles narrow access by endpoint (which banks a profile may use), not by credential. Treat the
  token as access to all banks.
- A bank named by an endpoint is created on first use.
- Every endpoint exposes the full tool set, including tools that delete a bank or clear its memory.
  Grant them deliberately.
- Upstream labels the MCP-only token as legacy; it is re-checked on every version bump.

**Directly.** The *MCP access* setting decides whether the app's own `/mcp` answers on the
public host:

- `gateway-only` (the default for new installs): `/mcp` answers `404` on the public host; `/v1/` is
  unaffected.
- `direct` (what upgraded installs keep): `/mcp/<bank>/` answers with the **Agent API Key**, as
  before. Hola's gateway does not protect that route; only the key does. In this mode the MCP
  Gateway Token is refused (`401`), so the gateway endpoints do not work. Switch to
  `gateway-only` to use the gateway.

```sh
claude mcp add --transport http hindsight https://<app-host>/mcp/my-project/ \
  --header "Authorization: Bearer <agent-api-key>"   # direct mode only
```

The REST API is under `https://<app-host>/v1/` with the Agent API Key (e.g.
`GET /v1/default/banks`). Upstream's SDKs and integrations take the base URL `https://<app-host>`.

**Rotation.** Change *MCP Gateway Token* in the app's configuration and redeploy; the old token is
refused by the app. Hola rewrites the gateway's copy and the gateway reads it without a restart
(measured on a local Docker stack: about 0.3 s).

**Tested with:** `hindsight-api` 1.2.1 (the pinned digest in `compose.yaml`) with no LLM provider and
the embedding models offline, behind Hola's pinned gateway image. On 2026-12-21 it ran on a
disposable Hola `cli-v0.11.0-rc.19` host, built with Docker inside a CI container (not a VM). The run
covered install, the upgrade from the published 0.2.1, rollback, stop and start, restore-on-install
(banks, directives and memories came back), two instances, the UI behind Authentik single sign-on,
the public route, and the gateway scenarios. That sandbox blocks `huggingface.co`, and the API
crashes at start when it cannot reach it. So the host ran a test-only copy of each bundle with one
added line, `HF_HUB_OFFLINE: "1"` on `hindsight-api`. Memory retention with a real LLM provider was
not exercised. Hola's public MCP route answered 502 on that host under enforced app-network
isolation (try-hola/hola#779, fixed in `cli-v0.11.0-rc.20`), so this version requires Hola
`0.11.0-rc.20` or later. On 2026-12-22 the same cases ran again on a disposable `cli-v0.11.0-rc.20`
host, also not a VM and with the same offline copies, with every gateway scenario through the public
MCP route under enforced isolation. A run on a VM is still owed. See `qualification/hindsight.json`.

## How it is packaged

| Service | Image | Role |
| --- | --- | --- |
| `hindsight` | `nginxinc/nginx-unprivileged` | The ingress. Sends `/v1/` and `/mcp` to the API and everything else to the UI. Upstream serves them on two ports; Hola routes one. |
| `hindsight-api` | `vectorize-io/hindsight-api` (full tag) | Memory server, REST and MCP. |
| `hindsight-ui` | `vectorize-io/hindsight-control-plane` | Web UI. Calls the API server-side with the key, so the browser never holds it. |
| `hindsight-db` | `pgvector/pgvector` (Postgres 18) | All state: `${HOLA_APP_DATA}/postgres`. |
| `hindsight-api-init` | `vectorize-io/hindsight-api` | One-shot, before the API starts: hands `${HOLA_APP_DATA}/llm-auth` (the SuperGrok credential) to the API's unprivileged user. |

## Auth

`forward-auth`, split by path:

- **The UI** is behind Authentik, like any Hola app. Upstream's own UI access key is left unset so
  there is no second login.
- **`/v1/` and `/mcp`** bypass Authentik, because agents can't complete a browser login. They are not
  open: Hindsight's `ApiKeyTenantExtension` rejects any REST call without the Agent API Key, and any
  MCP call without the MCP Gateway Token (`401`); in `direct` mode `/mcp` takes the Agent API Key instead. The one unauthenticated answer is MCP's session-less `GET` probe, which returns `{}`.

Anyone holding the key can read and write every bank. Treat it like a password; to rotate it, change
*Agent API Key* in the app's configuration and redeploy.

## Backup and restore

`backup@1`: the pre-hook writes a `pg_dump` to `${HOLA_APP_DATA}/backups/hindsight.sql` under
`umask 077`, so the dump is readable only by its owner (mode `0600`) while it exists, and the
post-hook removes it. `restore@1`: the live database directory is discarded and the dump is replayed
into a fresh one.

## Upgrades

Hindsight migrates its schema on start, so take a snapshot before upgrading
(`preUpgradeBackup: recommended`).
