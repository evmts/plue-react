---
title: Explain why passing CI targets over budget did not enter the cache
status: done
area: build
owner: release-slow-passes-dec25
updated: 2026-12-25
links:
  - .smithers/flows/evidence/state/WorkspaceResults.ts
---

Count only slow passing rows with their own isolation evidence. Distinguish
a timed discarded run from an earlier failure or a reason without a timer.

The reader counts reported isolation refusals among successful executions
at or above the configured limit. Unattributed totals cannot identify a
specific target. The CLI and reader passed 126 tests, all 18 timed cases
met both budgets, and Smithers passed 279 selected targets.
