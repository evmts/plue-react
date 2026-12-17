---
title: Exercise saved benchmark workers on Linux
status: done
area: sdk
owner: Codex (CI saved Node host)
updated: 2026-12-17
links: [../../../../packages/ci/src/cli/Saved.ts, ../../../../packages/ci/src/cli/SavedFlow.vibe]
---

Exercise the real worker lease, private journal, cancellation listener and
replay checkpoint at the Node boundary.

The source and installed workers resolve dependencies through one layout
for launch, imports and revision fingerprinting. SQLite leases use exclusive
creation before checking ownership and permissions. Tests exercise the
in-process entry and a detached worker with redirected output.

The focused Linux CLI run passed all 18 selected cases. Saved.ts and
SavedFlow.vibe reached 100% for statements, branches, functions and lines.
