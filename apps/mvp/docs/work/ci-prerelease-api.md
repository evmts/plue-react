---
title: Verify the Node prerelease probe in the release declarations
status: done
area: ci
owner: codex-release
updated: 2026-12-19
links:
  - packages/ci/src/inventory/Tools.ts
  - packages/ci/test/inventory/Tools.test.ts
  - packages/ci/test/inventory/Machine.test.vibe
  - .smithers/flows/release/check-api-baseline.mjs
---

The only declaration change adds nodeVersionIn to the internal Tools module.
The existing versionIn signature and all 54 package export maps are unchanged.
A strict consumer checked both functions and rejected invalid uses.

The release compiler reproduced the previous Tools hash from the parent
revision and matched the revised baseline across all 54 packages. The 31
machine and tool tests, eight baseline tests, 23 changelog tests and the
changelog workflow passed locally.
