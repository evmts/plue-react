---
title: Local Smithers CI worktrees and sandboxes
status: in-progress
area: ci
owner: codex-worktrees
updated: 2026-12-13
links: [../features/ci-local-views.md]
---

Run concurrent local checks from independent views of one pinned revision.
Exercise copy-on-write isolation, edit recovery, and sandbox boundaries in a disposable Git repository.

The CI executable also exposes bounded stdio code mode through the Smithers harness. Tests run actual QuickJS cells against the CLI and exercise the command grammar, disabled mutations, resource limits and RPC recovery.
