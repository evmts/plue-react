---
title: Check the emitted module table with compact or spaced output
status: done
area: build
owner: release-evidence-dec26
updated: 2026-12-26
links:
  - packages/smithers/scripts/build-bundle.test.mjs
---

Verify the module entries and their published addresses independently of
esbuild whitespace and wrapping. Preserve the runtime, size, determinism
and module-count checks.

The compact build split JavaScript strings with line continuations.
The test now reads each lazy entry and its own origin together. A
missing origin cannot borrow the next tuple. The original assertion
failed on the compact build. The updated 24 tests passed alone and
inside the 54-target Smithers check. No emitted code changed.
