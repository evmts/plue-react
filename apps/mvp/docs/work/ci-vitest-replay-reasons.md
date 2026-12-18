---
title: Keep Vitest failure details in CI replay
status: done
area: sdk
owner: codex-astra-outcomes
updated: 2026-12-18
links:
  - packages/ci/src/replay/Failures.ts
---

Vitest's file and test totals displaced the error that explained the failure.
Replay now skips both summaries when selecting a diagnostic. Both cases failed
before the change and all 81 replay reason tests passed afterward.
