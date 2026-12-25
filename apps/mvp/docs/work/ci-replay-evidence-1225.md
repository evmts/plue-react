---
title: Separate replay agreement from passing checks
status: done
area: ci
owner: codex-release
updated: 2026-12-25
links:
  - .smithers/flows/evidence/state/WorkspaceResults.ts
  - packages/ci/src/contract/ReplayReport.vibe
---

Validate measured commit pairs against an independently supplied
first-parent history. Keep failed checks, partial results and reuse
separate in the evidence a host can show an operator.

The selected-job reader rejected inconsistent histories and counted
paired failures separately on an interrupted Linux replay. All 119
state and CLI tests passed. The 17 local benchmark scenarios passed
both latency budgets across 40 samples per mode. These measurements
cover the reader with simulated sources.
