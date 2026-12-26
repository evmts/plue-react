---
title: Declare the workspace reader for the flows export test
status: done
area: ci
owner: release-flows-inventory-dec26
updated: 2026-12-26
links:
  - packages/smithers/flows/PACKAGE.ts
  - packages/smithers/flows/test/index.test.ts
  - packages/repo-targets/conformance/readWorkspaceInventory.ts
  - packages/repo-targets/scripts/workspace-packages.mjs
---

Include the inventory reader's helper in the test inputs so the export
test can load workspace membership in a confined checkout.

The manifest-only reproduction failed to import the helper with the old
inputs. The generated inputs now return the same 74 library manifests
as a full checkout. All 53 export tests and 97 Smithers targets passed
locally. Confirm cache storage on the next confined Linux run.
