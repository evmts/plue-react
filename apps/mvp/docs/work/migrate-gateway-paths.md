---
title: Keep migration checkpoint paths consistent on Windows
status: done
area: sdk
owner: Codex release coordination
updated: 2026-12-24
links:
  - ../../../../packages/smithers/migrate/src/Checks.ts
  - ../../../../packages/smithers/migrate/src/flow/Checkpoint.ts
---

Use the existing Effect Path service for absolute gateway files. Keep project-relative paths portable and check older checkpoint keys against the same files.

The regression reproduced a duplicate separator with a trailing gateway root. Tests cover drive and network paths using Node’s Windows path library. A real nested directory test verifies that old keys still detect changed files and that a new file is reported exactly once.

On macOS, 109 tests passed across the filesystem, checkpoint and verification suites with one conditional skip. The filtered run fell short of the package coverage thresholds. Type checking, lint and formatting passed. Native Windows verification is pending.

The only emitted change was the private helper in `internal/Fs.d.ts`.
The package blocks internal imports. The same consumer typechecked against
the previous and current declarations. The release check matched all 54
packages after recording the reviewed digest.
