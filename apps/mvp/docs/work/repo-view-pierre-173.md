---
title: Keep repository views compatible with Pierre 1.7.3
status: done
area: ui
owner: astra-coverage
updated: 2026-12-18
links:
  - ../../../../packages/smithers/ui/repo-view/src/PierreDiffView.tsx
  - ../../../../packages/smithers/ui/repo-view/test/code-view-pool-fallback.test.ts
---

Pierre now takes patch options and supplies its TextMate grammar type through
the registration callback. Keep strict parsing, skip position-based worker
cache keys, and version the displayed items when the patch changes so a
second revision of the same path replaces the first. Clear
removed annotations explicitly, and share the 15-second startup budget
between the first worker and Pierre's retry.

Resolve transitive CodeMirror state and view dependencies to the UI's existing
pins so the editor, commands, and extensions share one set of classes.
Verify with the repo-view typecheck and isolated Bun suite.
