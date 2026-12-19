---
title: Run replay fixtures on the host platform
status: done
area: ci
owner: codex-release
updated: 2026-12-18
links:
  - packages/ci/test/tools/CleanTree.test.ts
  - packages/ci/test/tools/TypeCheckedRoot.test.ts
  - packages/ci/test/tools/project.ts
---

On macOS, CleanTree and TypeCheckedRoot both exited with status 3 before
replay because their example workflows asked for Linux. Use the existing
host runner label for these fixtures. The separate refusal tests still
require an unsupported runner to stop before setup.

The ESLint fixture also needs to resolve plugins from the physical path of
their owning package. Starting at the symlink can hide transitive dependencies
in an isolated pnpm install.

Fifteen focused tests passed on macOS. The CLI accepted all 19 jobs across
three fixture projects. Applying twice left each working tree clean. The
typed root passed its own checks before and after applying. Full replay
still needs a runner with enough space to leave 20 GB free.
