---
title: Exercise replay boundaries on macOS and Linux
status: done
area: ci
owner: Codex release coordination
updated: 2026-12-19
links:
  - ../../../../packages/ci/test/replay/fixture.ts
---

Use the existing platform planner for isolated replays. Verify real Git names, temporary folders, result publication conditions and macOS offline behavior without changing sandbox permissions.

Bash 3.2 reports a missing program and a failed input redirect with the same status. Check the command and error before suggesting a PATH change.

Verified 21 focused replay cases on macOS including workflow generation for both Linux and macOS, package type checks, formatting and focused lint. The full replay suite still needs qualification.
