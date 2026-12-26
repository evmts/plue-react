---
title: Declare the release compiler for Build CLI runtime tests
status: done
area: ci
owner: release-evidence-dec26
updated: 2026-12-26
links:
  - packages/smithers/build/build-cli/PACKAGE.ts
  - packages/smithers/build/build-cli/test/EffectResolutionRuntime.test.ts
  - packages/repo-targets/contracts/ci-inventory.test.mjs
---

The runtime fixture invokes the real CommonJS compiler in a child process.
The compiler and its two local imports must be readable under confinement.
They must also participate in cache invalidation when release tooling changes.

The CI inventory contract caught all three omissions before the change.
The updated contract and 28 runtime and missing-peer tests pass on macOS.
Linux still needs to confirm that the complete group can run in confinement.
