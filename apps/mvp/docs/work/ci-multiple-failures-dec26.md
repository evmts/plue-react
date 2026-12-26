---
title: Report multiple failing steps in the same workflow job
status: done
area: ci
owner: release-evidence-dec26
updated: 2026-12-26
links:
  - .smithers/flows/evidence/state/Sources.ts
  - .smithers/flows/evidence/state/state.test.mjs
  - .smithers/flows/evidence/state/state-bench.mjs
---

Show independent gate failures in one job. Preserve the first-step
breakdown, reviewed labels, one reference per job and the evidence limit.

Two regressions reproduced the lost step and the detail limit on the
previous reader. All 129 state and CLI tests passed after the fix.
The benchmark checks the second failure alongside a running job and
workflow age. All 18 scenarios stayed within budget.
