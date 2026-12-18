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
passed locally. GitHub passed the frozen install with scripts disabled.
Full application builds remain CI checks.

The infrastructure target `//packages/smithers/build/infra:bench` now depends
on a generated source group for the fuzz package. Regenerating the target
index added that group and its single dependent edge. The eight target index tests and the drift check
passed against all 2,851 entries.
