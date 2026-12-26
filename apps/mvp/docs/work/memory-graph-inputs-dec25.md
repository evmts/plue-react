---
title: Check memory and edit plans with valid graph inputs
status: done
area: agent
owner: release-memory-graphs-dec25
updated: 2026-12-25
links: []
---

Sealed recall now passes a bank and query. The Trellis author receives a
prompt, the leaf receives its goal and path, and the continuation receives
the result of the round. The edit example plans a file replacement in both
approval modes. No production validators or coverage thresholds changed.

The memory matrix passed 497 tests each on SQLite and PostgreSQL. The edit
example passed five tests. Both packages passed their test type checks.

The model export guide corrected the root import for ModelProxy. Replacing
only the opening comment in the built declaration reproduced the previous
digest. Checked all 54 public package surfaces and compiled strict ESM and
CommonJS consumers against the distribution files before recording the new
digest. The release gate still checks documentation changes.
