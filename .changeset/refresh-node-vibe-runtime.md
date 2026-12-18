---
"smithers-ci": patch
"@smthrs/build-cli": patch
"@smthrs/targets": patch
"@smthrs/platform-node": patch
"@smthrs/cli": patch
---

Use Node 26.15.1 for workspace builds, CI and release checks. Consumers on
the Node 26 line should also upgrade to 26.15.1. The supported Node 22 and
24 lines keep their existing compatibility.

Keep the VibeLang compiler and plugins at 0.0.13 for CI declaration builds
with the 0.0.16 runtime. Refresh the HTTP, archive, file matching and
configuration libraries used by the CLI and CI.
