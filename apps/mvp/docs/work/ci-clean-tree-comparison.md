---
title: Compare replay checkout contents inside the CI sandbox
status: done
area: ci
owner: Codex release coordination
updated: 2026-12-19
links:
  - ../../../../packages/ci/test/tools/CleanTree.test.ts
---

The macOS replay sandbox denied diff access to the descriptor for Bash process substitution. Compare the two sorted listings directly inside the shell. Keep the sandbox, failure checks and clean-checkout assertions intact.

Reproduced the descriptor failure in the full test partition and in isolation. Both replay and generated CI tests then passed in isolation. Checked extra files, extra symlinks, removed files and failed listing commands. Each check runs in its own job.
