---
title: Test replay access to runner software and package managers
status: done
area: ci
owner: Codex release coordination
updated: 2026-12-19
links:
  - ../../../../packages/ci/test/replay/RunnerSoftware.test.ts
---

Check what runner variables point to and what a step can actually read. Verify package queries before and during replay. Keep the macOS offline profile in place.

The same fixture package query succeeded on the host and failed in the confined copy. The tests now check both results and verify that the install never runs. The macOS timeout and clean-copy fixtures use shell checks under the existing replay profile to avoid nesting two seatbelt sandboxes.

Verified the seven previously failing cases on macOS, including timeout status 124 and both checkout modes. The documentation and inventory suites passed 33 tests. The full replay coverage gate remains separate.
