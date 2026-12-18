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

Use VibeLang 0.0.16 with its matching plugin and runtime. Optional integrations
still accept 0.0.13. Refresh the HTTP, archive, file matching and configuration
libraries used by the CLI and CI.
