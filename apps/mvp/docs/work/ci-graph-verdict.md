---
title: Diagnose missing verdicts in the generated CI graph
status: done
area: sdk
owner: Codex (CI graph review)
updated: 2026-12-17
links: [../../../../packages/ci/test/generate.smthrs.test.ts]
---

The original failure showed no verdict for the final target and lost the
CLI output. The CLI can write an empty results file when execution aborts.
The test now reports the exit code, number of results and CLI output on a
mismatch. It checks the exit code as well as the final verdict on each run.

The failure did not recur in a focused run or four parallel trials. All
four saw a cache hit on unchanged input and a failure after the edit.
The cause of the original missing verdict remains unknown.
