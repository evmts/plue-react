---
title: Diagnose native cancellation stalls in CI
status: done
area: ci
owner: codex-release
updated: 2026-12-25
links:
  - packages/smithers/test/NativeCancellationCli.test.ts
  - https://github.com/smithersai/smithers/actions/runs/51770094453/job/160048886746
---

The released committed request case reached its two-minute limit twice
on Linux. Record timing at each handoff and detect a host exit during
startup without waiting a minute for a marker that can no longer arrive.

With Node 26.15.1 on Linux ARM64 the four cancellation scenarios and a
real child exit regression passed. Removing the native helper reproduced
a separate startup failure. The test now reports the exit code and stage
timings on that path. Check the next hosted failure for the last stage
before attributing the two-minute timeout. Both original limits remain.
