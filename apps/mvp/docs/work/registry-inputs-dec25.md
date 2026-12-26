---
title: Declare registry and kernel CI inputs
status: done
area: ci
owner: release-registry-inputs-dec25
updated: 2026-12-25
links:
  - packages/smithers/agent/registry/PACKAGE.ts
  - packages/smithers/flows/kernel/package.json
  - packages/repo-targets/contracts/ci-inventory.test.mjs
---

The registry lint tests need both shared ESLint rule modules. The kernel
test imports Fault from @smthrs/flow, previously available only through a
root link. The package now declares that test dependency directly.

Both omissions reproduced in a reduced checkout. The CI inventory regression
failed for each missing input before the fix. Smithers passed both suites
(2,590 tests), typechecks, formatting, lint and the target index on macOS.
Check Linux confinement before attributing any time savings to reuse.
