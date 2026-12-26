---
title: Keep the failing storage case when the retry passes
status: done
area: build
owner: release-evidence-dec26
updated: 2026-12-26
links:
  - packages/smithers/build/build-cli/src/internal/FailedTestFiles.ts
  - .smithers/flows/evidence/state/WorkspaceResults.ts
---

Keep the backend and one-based case position alongside the first failing
file fingerprint. Show the longest over-budget target with a verified retry
file even when the discarded attempt itself was brief.

Compatibility review covered the existing optional slowest-file timing
and the optional discarded case. Rebuilding the earlier interfaces
reproduced the recorded declarations across 54 packages. The additions
affect the CLI observer, executor, failure parser, execution schema and
CI run record. Legacy receipts still decode. Reports contain no raw
test title, failure text or source path from the runner.

On Linux, 99 tests passed with real filesystem confinement. All 130
state and CLI tests and 108 consumer contract checks passed. Smithers
verified the regenerated public declarations and the target index.
