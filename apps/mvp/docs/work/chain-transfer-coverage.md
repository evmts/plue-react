---
title: Verify QuickJS value and transfer accounting
status: done
area: ci
owner: codex-release
updated: 2026-12-18
links:
  - packages/smithers/agent/chain/src/QuickJsRunner.ts
  - packages/smithers/agent/chain/src/internal/QuickJsValue.ts
---

Before this change, 620 tests passed but branch coverage was 96.8%. Added 15 cases for budget exhaustion and diagnostic handling without changing the runner or the coverage floor.

The tests use the production runner and a small file-local transfer limit.
Fresh runs accept each sample. The same sample after a prior exchange fails
with a typed memory error before another handler can run. Other cases cover
unavailable heap information, cancellation of queued calls, missing metadata
and primitive diagnostics.

The full package suite passed all 635 tests in 30 files. V8 reported 100% of
1,078 statements, 595 branches, 272 functions and 980 lines on Node 26.15.1.
Formatting and test type checking passed with existing unstable API warnings.
