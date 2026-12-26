---
title: Read subprocess coverage only after its JSON is complete
status: done
area: ci
owner: codex-release
updated: 2026-12-25
links:
  - patches/@vitest__coverage-v8@5.0.0.patch
  - packages/repo-targets/test/NativeCoverage.test.ts
  - packages/repo-targets/test-utils/subprocess-coverage.mjs
---

A child can still be writing when Vitest collects subprocess coverage.
Reading a prefix and deleting the file lost the remaining counters.
Reproduce this by completing a write just after the first read returns
a prefix. The previous provider failed at JSON.parse in takeCoverage.

Retry syntax errors with bounded backoff. Keep all inputs until the report
is written. Invalid data still fails the run. Test both a completed write
and persistent truncation with a second valid report beside each one.

All seven native coverage cases passed on Linux and macOS. The frozen
lockfile check passed for all 88 workspace projects. No coverage limit
changed. The original hosted run cannot establish whether the file would
eventually have completed.
