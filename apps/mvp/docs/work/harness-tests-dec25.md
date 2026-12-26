---
title: Run benchmark currency assertions in the harness test suite
status: done
area: build
owner: release-harness-dec25
updated: 2026-12-25
links:
  - packages/smithers/agent/harness/benchmarks/swebench/lib/format-money.test.mjs
---

Reproduce the empty suite failure in the package runner and verify that
isolated and ordinary test runs exercise the same currency conversions.

The original file ran under Node while Vitest reported an empty suite.
Select the active test runner and declare the test and formatter as harness
inputs. Both runners passed the two cases in the checkout and in a temporary
directory with just those files and the installed dependencies.

On macOS, Smithers ran the harness in 28.47 seconds. It passed 2,784 tests,
including both currency tests, with eight existing skips. All four configured
coverage measures reached 100%. The host cannot enforce Linux confinement.
Windows and Linux still need hosted confirmation.
