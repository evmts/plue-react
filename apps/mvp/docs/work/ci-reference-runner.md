---
title: Load the API reference checks in Node and Vitest
status: done
area: ci
owner: codex-release
updated: 2026-12-18
links:
  - packages/smithers/flows/crypto/scripts/reference-docs.test.mjs
  - https://github.com/smithersai/smithers/actions/runs/50366101970/job/155380662207
---

Windows treated the variable Vitest import as a path under the package directory
on both runtimes. Keep both import specifiers literal for Vite and select the
runner outside the import expression. The four reference assertions remain the same.

All four cases passed with Node's test runner and with Vitest on Bun. The
complete package suite under Node 26.15.1 passed 361 cases with 100% V8
coverage on macOS. The Windows workflow must confirm native resolution.
