---
title: Refuse an executable start that precedes its installation
status: done
area: build
owner: codex-release
updated: 2026-12-25
links:
  - packages/smithers/build/build-cli/src/internal/ObservedReads.ts
  - packages/smithers/build/build-cli/test/ObservedReads.test.ts
---

One of 400 concurrent Linux arm64 runs recorded a program starting before
another process reported the rename that supplied it. The original checkout
had no program at that path. The resulting record immediately reported the
program missing on both a fresh checkout and the tree the run left.

Reject this ordering when the previous state proves absence. A program
already present or installed before the start remains eligible for reuse.
The regression reproduces the recorded order without depending on timing.

On replay the captured trace now refuses reuse. Another 400 runs at the
same load produced 396 valid records and four refusals. The three focused
suites passed 299 cases with three skips. The coverage command still needs
the rest of the package to satisfy the full coverage gate.
