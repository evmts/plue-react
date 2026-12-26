---
title: Schedule the recorder tests in separate workers
status: done
area: build
owner: codex-release
updated: 2026-12-25
links:
  - packages/smithers/build/build-cli/TestPolicy.ts
  - packages/smithers/build/build-cli/test/helpers/ObservedFixture.ts
  - packages/repo-targets/contracts/ci-inventory.test.mjs
---

A single file serialized 89 recorder tests. Keep the six suites intact and
share their setup. Run the read, job and trace cases in separate files so
Vitest and Smithers can schedule them independently. The native recorder
target and its Vitest configuration now use the same list of five files.

On Linux arm64 with six CPUs, a focused strace run with V8 coverage took
96.7 seconds before the split and 51.7 seconds after it. All 89 case names
and results matched. Both commands failed the package-wide coverage gate
because they ran only these cases. Keep the thresholds and check full CI
separately. The local native run passed 207 tests with two existing skips
in MachineExecution.

The Linux plan included all 388 files listed by Vitest exactly once. The
three files landed in distinct batches. The merge expected 64 reports.
Check the hosted timings and cache hits before extrapolating to full CI.
