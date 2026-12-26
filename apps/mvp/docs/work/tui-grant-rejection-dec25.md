---
title: Check a late workspace grant rejection
status: done
area: tui
owner: release-tui-grant-dec25
updated: 2026-12-25
links: []
---

The first request remains pending until a newer grant has replaced it.
Reject the original request and check that the second grant stays cached.

The original fixture declared a read-only array result for a request that
only rejects. A deferred promise of never models that request and removes
the placeholder callback. Both grant tests passed, including the stale
rejection. The TUI type check, lint, formatting and target index passed.
