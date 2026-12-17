---
"@smthrs/targets": minor
"@smthrs/build-cli": patch
"smithers-ci": patch
---

Compose CI checks as target layers with `test.provide(pnpmInstall)`.
Use `S.Target.mergeAll({ test, lint }).provide(pnpmInstall)` to share one
install across named checks. Existing declarations remain readable.
