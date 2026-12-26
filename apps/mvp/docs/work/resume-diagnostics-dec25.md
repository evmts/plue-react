---
title: Retain the exit record when a snapshot resume returns no JSON
status: done
area: cli
owner: codex-release
updated: 2026-12-25
links:
  - packages/smithers/test/ModuleSourceSnapshotCli.test.ts
---

A hosted restart after SIGKILL exited with code 1. The direct JSON parse
failed before the test could show the child exit record. Use the existing
diagnostic parser on each resume path. Missing JSON still fails immediately.
Only an explicit ClaimLost reply allows a bounded retry.

The same-entry restart passed in isolation on Linux arm64. All 14 tests
in the file passed together, including the empty response regression.
The focused invocation failed the package-wide coverage thresholds. The
original child exit remains unexplained until a hosted run reproduces it.
