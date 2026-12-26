---
title: Verify integration checkpoint migration after restart
status: done
area: cli
owner: release-integration-ledger-dec25
updated: 2026-12-25
links: []
---

The upgrade regression expected three integration migrations after the
original control and memory entries. The store also installs migration 8004
for independent stream checkpoints. Both paths now require that entry.
The upgrade still compares the complete ordered ledger and the reopened
database to the earlier records. Both restart cases passed on the Pro.
