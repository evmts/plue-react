---
title: Declare the build CLI manifest and fetch snapshot for isolated checks
status: done
area: ci
owner: release-evidence-dec26
updated: 2026-12-26
links:
  - packages/smithers/build/build-cli/PACKAGE.ts
  - packages/smithers/build/build-cli/test/FetchRuleEquivalence.test.ts
  - https://github.com/smithersai/smithers/actions/runs/51929264216/job/160558405093
---

Vitest loads its recorded expectations by convention. They are absent from
the TypeScript import graph. Include the recorded file in the test inputs
so a confined run reads it and edits invalidate cached results.

The registry fixtures also import the CLI, which reads its version from
its own package.json. Declare that manifest alongside the snapshot.

In a Linux workspace assembled from planned inputs, the old list reproduced
the snapshot failure at line 96. The corrected list passed all 72 tests
in the eight-file group in 76 seconds with V8 coverage and blob reporting.
The full target still enforces its coverage thresholds at merge. The
hosted run spent 3,604 seconds in the discarded attempt. Recheck that
duration on GitHub before attributing the entire delay to these inputs.
