---
title: Load Factory from a Smithers source checkout
status: done
area: factory
owner: codex-release
updated: 2026-12-25
links:
  - apps/mvp/scripts/factory/build.mjs
  - apps/mvp/scripts/factory/factory.test.mjs
---

The source checkout resolves Smithers flows to TypeScript that imports
VibeLang files. A fresh CLI or stdio MCP process failed before it could
open the local store. Preloading the test process alone left the child
process broken.

Load the source runtime before importing the flow implementation when
the dependency resolves to TypeScript. The standalone installation
continues to use the compiled release packages.

Run `node --test apps/mvp/scripts/factory/factory.test.mjs` from the
checkout. Repeat with the installed host's copy of the test file. Both
runs exercise fresh CLI and MCP processes against the same local store.
