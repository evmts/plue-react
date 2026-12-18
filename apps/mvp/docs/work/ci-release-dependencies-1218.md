---
title: Restore the workspace dependency checks
status: done
area: ci
owner: codex-release
updated: 2026-12-18
links:
  - packages/repo-targets/contracts/check-lockfile-parity.test.mjs
  - packages/smithers/build/infra/package.json
  - apps/sh/src/ui/CloudPage.ts
---

The infrastructure fuzz test imports the workspace fuzz package. CloudPage
uses the public billing contract and browser helpers through the app's
existing dependency. These imports leave the sales gate unchanged.

Both Wrangler and Miniflare require Workers types 5.20261210.1. Use that
exact version for the five direct declarations and the Alchemy extension.
This keeps a single copy without overriding an upstream requirement.

The workspace boundary check, both lockfile checks and 17 Cloud tests
passed locally. A clean install and full application builds remain CI checks.
