# Contributing to the Hola catalog

Thanks for helping. This repository holds the official app catalog for
[Hola](https://github.com/try-hola/hola). The contributor guide lives in `docs/contributing/`:

1. [Quickstart](docs/contributing/quickstart.md): your first bundle, from scaffold to pull
   request.
2. [Manifest reference](docs/contributing/manifest-reference.md): every `manifest.json`
   property.
3. [Review checklist](docs/contributing/review-checklist.md): what a pull request must
   satisfy.
4. [Release and upstream-update policy](docs/contributing/release-policy.md): bundle
   versions, Renovate, and qualification.
5. [Qualification](docs/qualification.md): the qualification levels and how to record a run.

## Formatting catalog tooling

Use `npm ci` to install the pinned formatter. Run `npm run format` to format JavaScript
and shell scripts in `bin/`, and `npm run format:check` to run the same check as CI.
Changes to published bundle files under `src/` follow the bundle versioning policy,
including whitespace changes to OCI layers.

By taking part, you agree to the [code of conduct](CODE_OF_CONDUCT.md). Report security
problems as [SECURITY.md](SECURITY.md) describes, never in a public issue.
