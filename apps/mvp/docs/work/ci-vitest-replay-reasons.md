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

A complete colored footer also displaced plain assertions with the duration.
Replay now recognizes timing, expected failures and type-check totals. Tests
cover both diagnostic selection and the fallback for totals alone.

Vitest 5.0.0 also printed an error count for an unhandled rejection and a
per-file failure count for a failed assertion. Both displaced the diagnostic.
Replay skips these rows, separator rules and timing breakdowns in any order.
