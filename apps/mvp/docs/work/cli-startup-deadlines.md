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
CLI startup itself. Linux still needs to verify the full package run.
