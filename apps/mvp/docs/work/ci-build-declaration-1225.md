---
title: Verify the build CLI diagnostics declaration
status: done
area: ci
owner: codex-release
updated: 2026-12-25
links:
  - packages/smithers/build/build-cli/src/internal/FailedTestFiles.ts
  - .smithers/flows/release/fixtures/public-api-baseline.json
---

The diagnostics helper now returns the first omitted location for
each failing file through frames(). Only its internal declaration
changed. The package blocks direct imports of this helper.

Rebuilding all 54 packages showed unchanged export maps and file
lists. Before and after the change, 143 public imports compiled and
four private imports stayed blocked, including FailedTestFiles.
All 28 output stream tests and 11 declaration checks passed.
