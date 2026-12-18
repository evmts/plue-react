---
title: Check Windows paths in repository contracts
status: done
area: ci
owner: codex-release
updated: 2026-12-18
links:
  - packages/repo-targets/contracts/check-tracked-hygiene.test.mjs
  - packages/repo-targets/contracts/installed-consumer-boundary.test.mjs
  - packages/repo-targets/contracts/check-test-pins.test.mjs
---

Compare repository paths with slashes and keep native paths for file access.
Preserve the Node module URL in the runner fixture. The coverage fixture
starts Node subprocesses for both test tools so a missing shell interpreter
cannot look like a passing test.

A deleted directory can leave missing descendants. If a file takes the
directory's place, report the error even when the OS reports a missing leaf.
The tracked file tests retain newline coverage on systems that support it.

All 109 local contract tests and the dependency check passed. Windows path
cases ran on macOS. Confirm them on a Windows runner.
