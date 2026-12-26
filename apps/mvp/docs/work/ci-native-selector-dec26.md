---
title: Plan repeated native selectors once per checkout
status: done
area: ci
owner: release-evidence-dec26
updated: 2026-12-26
links:
  - packages/ci/src/native/Replay.vibe
  - packages/ci/test/native/Replay.test.ts
---

Measure repeated planner launches from jobs with identical target selectors.
Retain separate verbs, argument boundaries and exclusive flags. Verify the
combined CI plan independently and resolve each historical checkout afresh.

The two-commit regression counted 28 planner calls before the change and 12
after it. Per checkout the three matrix rows now need four distinct selections,
one independent verification and one install discovery. Every target still runs
under the same replay rules. The mismatched-action cases still reject the plan.

In a separate small workspace, three selectors repeated three times plus a
combined check took 10.93 and 10.89 seconds. Selecting once and checking the
combined plan took 5.28 and 4.82 seconds. Both sequences used the real planner
and returned the same roots and action keys. These times cover planner launches
only. Workflows without repeated selectors save no calls.
