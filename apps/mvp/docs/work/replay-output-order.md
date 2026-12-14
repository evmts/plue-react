---
title: Preserve the last settled file state on replay
status: done
area: flows
owner: Codex
updated: 2026-12-14
links:
  - ../../../../packages/smithers/flows/engine-store/docs/api.md
---

Use the existing `@smthrs/engine-store` and `@smthrs/journal` catalog entries to
restore missing files in completion order without overwriting independent edits.

The engine resolves overlapping manifests once per round from the journal.
Later removals and omitted tree members suppress stale restorations. The
original evidence is retained for the shared cache.

Verification covered 212 tests in 15 engine-store suites, including a real
SQLite restart, tied completion times, explicit removal, manual edits, cache
hits and copied retry attempts. The new ReplayOutputs module reached 100%
of measured lines, statements, functions and branches. The package test
typecheck, changed-source lint and formatting checks passed.
