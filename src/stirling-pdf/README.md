# stirling-pdf

[Stirling-PDF](https://github.com/Stirling-Tools/Stirling-PDF) — a web toolkit for
PDFs: merge, split, reorder, convert to and from Office/images/HTML, OCR, compress,
sign, redact, watermark and more — packaged for Hola.

## What you get at install

- **One container**, `stirling-pdf`, running upstream's **standard** image
  (`ghcr.io/stirling-tools/stirling-pdf:3.6.1`, pinned by digest; `linux/amd64` and
  `linux/arm64`). Standard is the variant upstream's README runs by default: it
  includes OCR (Tesseract/OCRmyPDF) and the office conversion tools. The `-fat`
  variant adds extra fonts and tools; `-ultra-lite` drops OCR and most conversions.
- **No host ports**: Hola routes `https://stirling-pdf.<base domain>` to container
  port **8080** through Traefik.
- **Large uploads**: the manifest sets `ingress.largeUploads`, so a slow upload or a
  long OCR job gets Hola's one-hour request window instead of 60 seconds (on Hola
  releases that have the upload lane; older ones apply the normal window).
- **Sign-in is Hola's** (`forward-auth`, below). There is no Stirling-PDF account to
  create and no secret to keep.
- **Resources**: a JVM app plus LibreOffice/Tesseract. Upstream sizes the standard
  variant at about 4 GB of memory; the first start takes a couple of minutes.

## Data

Everything lives under the app's data root (`${HOLA_APP_DATA}`):

| Host path | Container path | What |
| --- | --- | --- |
| `configs/` | `/configs` | `settings.yml` (every server setting), the embedded H2 database and caches. |
| `customFiles/` | `/customFiles` | Optional overrides (static files, templates). |
| `pipeline/` | `/pipeline` | Watched folders for automated pipelines. |
| `tessdata/` | `/usr/share/tessdata` | Optional extra OCR languages (`*.traineddata`), copied in on start. |

Stirling-PDF does not keep the PDFs you process. The app accepts `backup@1` with no
hooks: the H2 database is an embedded file, captured as a crash-consistent copy.

## Authentication

`forward-auth`: Hola puts its login in front of every request, and Stirling-PDF's
own login is switched off (`SECURITY_ENABLELOGIN=false`).

Why not native OIDC: Stirling-PDF's login, user management and OAuth2/OIDC code is
in its `app/proprietary` module, under the Stirling PDF User License rather than
MIT. Without a paid licence an install is capped at five users, and the licence
limits unlicensed use to evaluation or "minimal use". Leaving that login off keeps
the bundle to the free, ungated feature set.

What that means in practice:

- Everyone who can pass Hola's login uses the same instance and can change server
  settings (the settings button stays visible when login is off). There is no
  per-user history.
- Scripts and tools that call the REST API (`/api/v1/...`) directly cannot follow
  the proxy login, so the API is only usable from the browser session.

The standard image itself still contains the proprietary module (upstream builds it
into every variant except ultra-lite). Read upstream's
[LICENSE](https://github.com/Stirling-Tools/Stirling-PDF/blob/main/LICENSE) before
using it for a business.

## Install-time settings

Both are under **Advanced**; the defaults need no input.

| Env | Default | Notes |
| --- | --- | --- |
| `SYSTEM_ENABLEANALYTICS` | `false` | Anonymous usage analytics to the developers. Upstream's default asks on first launch; this bundle answers "no" unless you turn it on. |
| `SYSTEM_DEFAULTLOCALE` | empty | Force a UI language (`en-US`, `de-DE`, …); empty follows the browser. |

Anything else in upstream's `settings.yml` can be changed in the app's settings
screen or by editing `configs/settings.yml` and restarting.

## Upgrading

Upgrade through Hola (`hola app promote`, or the dashboard). The upgrade block
recommends a pre-upgrade snapshot. Stirling-PDF rewrites `settings.yml` from its
template on start (upstream's template warns that a commented-out entry "will be
removed on next startup"), so a downgrade after an upgrade may meet a settings file
and H2 database written by the newer version; restore the snapshot if that happens.
Release notes: <https://github.com/Stirling-Tools/Stirling-PDF/releases>.

## Known limitations

- Shared instance, no per-user accounts (see Authentication).
- REST API clients outside the browser are blocked by the forward-auth gate.
- Not yet run on a Hola host: the qualification record is Community, with every
  host case `not-run`.

## Publish

```bash
./bin/push-oci-package.sh stirling-pdf ghcr.io/try-hola apps
```
