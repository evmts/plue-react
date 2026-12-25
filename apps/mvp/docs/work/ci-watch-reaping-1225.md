---
title: Verify watch cleanup under delayed Linux process reaping
status: done
area: ci
owner: codex-release
updated: 2026-12-25
links:
  - packages/smithers/build/build-cli/test/WatchContainment.test.ts
  - https://github.com/smithersai/smithers/actions/runs/51770094453/job/160048886720
---

Investigate the Linux watcher error assertion under delayed reaping.
Keep the checks for live descendants and process disappearance.

On Linux ARM64 with Node 26.15.1, a PID 1 collecting orphans every
400ms reproduced the failure at line 356. The child was a zombie. Six
of 20 cases failed with delayed reaping. Verify exit immediately, then
require the process ID to disappear within one second. A live process
still fails at the handoff. A permanently unreaped process still fails.

All 21 cases passed under both normal and delayed reaping. All 19
related checks in AffectedContainment passed. The hosted failure did
not include the process state. Recheck the hosted suite and coverage.
