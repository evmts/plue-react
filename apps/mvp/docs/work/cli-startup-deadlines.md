---
title: Keep CLI startup deadlines independent of worker contention
status: done
area: cli
owner: Codex release coordination
updated: 2026-12-24
links:
  - ../../../../packages/smithers/test/BinFlowStart.test.ts
  - ../../../../packages/smithers/vitest.config.ts
---

On Linux the empty directory refusal took 9.767 seconds, then the retired
flows directory case timed out after 10.081 seconds. Five other workers
could be starting real CLIs at the same time. Run the two ten-second checks
together before the parallel files, with the same command, assertions,
compile cache, coverage report and worker limit.

Both checks passed in three focused macOS runs. Vitest listed the same
468 files plus the new file in both default and parallel modes. The two
test bodies moved unchanged. This scheduling change does not shorten
CLI startup itself. Linux passed both startup checks in 6.285 and 2.003 seconds.

The first Linux run also exposed two inventory failures. Restore the shared
fault exclusion and assign the startup file to just one project. Vitest 5
does not forward the CLI exclusion override into inline projects, so the
inventory test now compares both tiers with the files on disk and checks
the execution group for every ordinary file. All 469 ordinary files and
30 fault files were accounted for on macOS. Both failing contracts passed
after reproducing the failures locally.
