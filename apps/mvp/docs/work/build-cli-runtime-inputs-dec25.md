---
title: Declare Build CLI runtime inputs and isolate the coverage fixture
status: done
area: build
owner: codex-release
updated: 2026-12-25
links:
  - packages/smithers/build/build-cli/PACKAGE.ts
  - packages/repo-targets/contracts/ci-inventory.test.mjs
  - packages/smithers/build/build-cli/test/CoveragePolicy.test.ts
---

The test glob stops at the sweep fixture's package boundaries. Declare the
frozen workspace explicitly along with the process helper, recorder scripts
and remote-cache reference files. The inventory contract compares the
declared files with the whole sweep fixture.

On Linux the three selected batches covered 24 files. Their repeat reused
StagedWorkspace and ScheduleOrder. RebaseKeyStability still ran again after
a RecordedCalls assertion in confinement. No result from a failed attempt
was reused. This check does not establish full-suite coverage.

Keep the coverage probe in its temporary project, resolving inherited setup
paths against the CLI package. The probe still requires 100% on all four
metrics and rejects a single missing branch. Compare the exact names in a
temporary mount, resolve runtime-provided pnpm on the host and exercise both
settled and freshly written executable identities on coarse clocks.
