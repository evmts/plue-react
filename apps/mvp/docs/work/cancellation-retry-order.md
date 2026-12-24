---
title: Verify each pending cancellation after a read failure
status: done
area: ci
owner: Codex release coordination
updated: 2026-12-24
links:
  - ../../../../packages/smithers/flows/engine-store/test/PendingCancellationSweepEdges.test.ts
  - ../../../../packages/smithers/flows/engine-store/src/internal/RunDriver.ts
---

The sweep retries the failed read at the saved cursor, then schedules
independent cancellation drives. The later row can finish while the retried
row still has an owner. Wait for the retried row with the existing bounded
database helper before asserting terminal state and released ownership.
Keep checking the initial outage, prior progress and retry cursor.

To reproduce, delay the retried row by 400 ms at entry to cancelOwned in a
disposable test checkout. The original assertion saw a running row on both
SQLite and PostgreSQL. With the same delay both stores passed. With the
delay removed, the three pending cancellation suites passed on both stores.
