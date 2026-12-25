---
title: Verify git timeout and cancellation under delayed Linux process reaping
status: done
area: ci
owner: codex-release
updated: 2026-12-25
links:
  - packages/smithers/build/build-cli/test/AffectedContainment.test.ts
  - packages/smithers/build/build-cli/test/WatchContainment.test.ts
---

A four-worker Linux trial caught a git timeout check observing a zombie.
With a 400ms orphan collection interval, both the timeout and cancellation
checks failed before the fix. Both now use the watch checks. Live children
fail immediately. Exited children must disappear within one second.

On Linux ARM64 with Node 26.15.1 all 40 containment tests passed under
delayed cleanup. A control that never collected orphans still failed.
Six runs on four CPUs with 6 GiB compared the same 145 tests in 11 files.
Median runtime was 59.42s with two workers and 52.00s with four.
All assertions passed, including a separate run with the new default.
These filtered runs do not meet package-wide coverage. Verify the full
suite against the unchanged 100% thresholds on hosted CI.

Node reported two and four available CPUs in the Linux quota checks.
The worker counts matched. The macOS check kept two workers.
