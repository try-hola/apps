# App icons

App logos referenced by each package's `manifest.json` `icon` field (and therefore
by the generated [`catalog.json`](../catalog.json)). The Hola dashboard renders an
`icon` that is an image URL as a logo, falling back to an emoji/monogram.

These are served from this repo over the same origin as `catalog.json`:

```
https://raw.githubusercontent.com/try-hola/apps/main/icons/<name>.svg
```

Keeping our own copies (rather than hot-linking a third-party CDN) means icons
share the catalog's availability and don't add an external request to a service
we don't control.

## Sources

Logos are the trademarks of their respective projects, included here to identify
the apps they represent. SVGs were sourced from community icon sets:

- Most icons: [homarr-labs/dashboard-icons](https://github.com/homarr-labs/dashboard-icons)
- `homepage.svg`: [selfhst/icons](https://github.com/selfhst/icons)
- `webtop.svg`: dashboard-icons' `ubuntu-linux.svg`. The webtop package is a
  distro desktop rather than a branded product, so it carries the Ubuntu
  Circle of Friends (a Canonical trademark) to identify the distro it ships.
- `remo.svg`: upstream's own logo from
  [get2knowio/remo](https://github.com/get2knowio/remo/blob/main/remo.svg).
  Unlike the rest of these it is not a vector — upstream ships a 1024² JPEG in
  an SVG wrapper (~146KB). Downscaled here to a 256² WebP in the same wrapper
  (~14KB): the dashboard draws icons at 34–60px, so 256² still covers 2× DPR
  with room to spare and the two are indistinguishable at every render size.
  Re-do that step if you refresh this file from upstream.
- `hangar.svg`: upstream's own monogram from
  [get2knowio/hangar](https://github.com/get2knowio/hangar/blob/main/docs/brand/hangar-mark.svg)
  (`docs/brand/hangar-mark.svg`), used as-is.
- `running-man.svg`: upstream's own favicon from
  [get2knowio/running-man](https://github.com/get2knowio/running-man/blob/main/frontend/public/favicon.svg)
  (`frontend/public/favicon.svg`), used as-is.
- `audiobookshelf.svg`, `bookstack.svg`, `freshrss.svg`, `jellyfin.svg`,
  `karakeep.svg`, `nextcloud.svg`, `open-webui.svg`, `stirling-pdf.svg`:
  dashboard-icons, unmodified.
- `navidrome.svg`: dashboard-icons' `navidrome.svg` with its animation removed
  (the logo spins in the original), so it renders as a still image.
- `code-server.svg`: upstream's own favicon from
  [coder/code-server](https://github.com/coder/code-server/blob/main/src/browser/media/favicon.svg)
  (`src/browser/media/favicon.svg`), used as-is; dashboard-icons has no
  code-server icon.

- `tuxee.svg`: drawn for this repo (a folder with a shell prompt), not
  upstream's logo. Tuxee's code is MIT, but its logo artwork is a brand mark
  of Agent Zero, s.r.o. and the licence says nothing about it, so the package
  carries its own.
- `omnigraph.svg`: drawn for this repo (three linked nodes with a branch),
  not upstream's wordmark. Omnigraph's code is MIT, but the licence says
  nothing about its logo artwork, so the package carries its own.

## Adding / updating an icon

1. Drop `icons/<name>.svg` here (prefer SVG; match the package's `id`).
2. Set `"icon": "https://raw.githubusercontent.com/try-hola/apps/main/icons/<name>.svg"`
   in `src/<name>/src/manifest.json`.
3. Regenerate the index: `./bin/build-catalog.sh`.
