<!--
Thanks for contributing to the Hola catalog. The full checklist is
docs/contributing/review-checklist.md.
-->

## Summary

<!-- Which app(s) does this add or change, and why? -->

## Related issues

<!-- e.g. Closes #123 -->

## Checklist

- [ ] I followed `docs/contributing/review-checklist.md`
- [ ] `node bin/validate-manifest.mjs` passes for every changed bundle
- [ ] The qualification record (`qualification/<app>.json`) is updated if behaviour changed
- [ ] `node bin/check-docs.mjs` passes (the README app table matches `src/`)
- [ ] No credentials, private hostnames or internal addresses are in the diff
