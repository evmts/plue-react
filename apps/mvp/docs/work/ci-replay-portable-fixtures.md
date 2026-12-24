---
title: Exercise replay boundaries on macOS and Linux
status: done
area: ci
owner: Codex release coordination
updated: 2026-12-24
links:
  - ../../../../packages/ci/test/cli/Stopped.test.ts
  - ../../../../packages/ci/test/replay/fixture.ts
---

Use the existing platform planner for isolated replays. Verify real Git names, temporary folders, result publication conditions and macOS offline behavior without changing sandbox permissions.

Bash 3.2 reports a missing program and a failed input redirect with the same status. Check the command and error before suggesting a PATH change.

Verified 21 focused replay cases on macOS including workflow generation for both Linux and macOS, package type checks, formatting and focused lint. The full replay suite still needs qualification.

The stopped replay fixture now selects the runner for the host. On macOS it starts Smithers directly in the offline sandbox and leaves the read-only module cache in the replay scope before cleanup. Linux keeps the shell wrapper. The test records the directory the replay actually used and verifies that it disappeared, even when the planner chose a shorter path.

All 14 cases in Stopped.test.ts passed on macOS. The filtered run fell short of whole-package coverage. Hosted CI still needs to verify the combined changes.
