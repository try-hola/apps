# hello-hola

The sample bundle from the [contributor quickstart](../../docs/contributing/quickstart.md).
It lives outside `src/`, so it is validated in CI but never published to the catalog.

It runs [traefik/whoami](https://github.com/traefik/whoami), a tiny web service that echoes
the request back — enough to see Hola's front door and SSO in front of an app.

## What you get at install

One container, `whoami`, behind Hola's login (`auth.mode: forward-auth`). Open
`https://hello-hola.<your base domain>`: after signing in you see the request as the app
received it, including the identity headers Hola adds.

## Secrets

None. Nothing is generated at install.

## Data

None. The app is stateless, so it does not accept `backup@1` and there is nothing to back
up, restore or migrate.

## Upgrading

Bump the image tag and digest in `src/compose.yaml` and the version in `package.json` and
`src/manifest.json` (a patch: nothing changes for the user). Append a new run to
`qualification.json`.

## Known limitations

None recorded. Its qualification level is Community: nothing has run on a Hola host.
