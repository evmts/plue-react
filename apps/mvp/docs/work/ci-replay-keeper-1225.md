---
title: Require a keeper when replay needs a shared job namespace
status: done
area: ci
owner: codex-release
updated: 2026-12-25
links:
  - packages/ci/src/replay/Job.vibe
  - packages/ci/src/replay/Replay.vibe
  - packages/ci/test/replay/Job.test.ts
---

Exercise the missing jail error directly at job startup. Keep the optional
path for hosts without a jail and the complete replay coverage gate.

The Linux replay suite passed its tests on the earlier revision but missed
one branch. A normal replay sets up the same jail policy for every job, so
the missing jail after keeper selection needs a direct test. Check the
failure before a step starts, a keeper that exits early, and removal of a
ready keeper's directory on scope exit.

All 14 job tests passed on Linux. V8 recorded both outcomes of the
required keeper check. The library and test type checks and test formatting
passed. The full suite remains responsible for 100% coverage across replay.

The full replay suite then exposed a second missing branch when registering
cleanup. Start the keeper and register its process count together under the
same decision. On Linux arm64 all 74 replay files passed with 869 tests,
one macOS-only case skipped and 100% statements, branches, functions and
lines. The existing coverage thresholds are unchanged.
