---
title: Start the real rewind lease wait alongside other tests
status: done
area: build
owner: codex-release
updated: 2026-12-25
links:
  - packages/smithers/flows/time-travel/test/RewindInFlight.e2e.test.ts
  - packages/smithers/flows/time-travel/vitest.config.ts
---

A cold run started the in-flight rewind test late. Each database suite
then finished its other work while this test waited for a real owner
heartbeat to expire. Start that file first inside its existing Vitest
shard. Keep Vitest's order for the remaining files.

After the test observes a live heartbeat, checks the refusal to rewind,
kills the real owner and confirms process death, it can compute the
first stale millisecond from the last persisted heartbeat. It waits on
the live clock until then and opens SQLite again. This avoids rebuilding
the database layers every 50 ms while the owner is dead. The test also
checks that the final heartbeat stayed unchanged. Recovery still runs in
a fresh process.

Run the full check in `packages/smithers/flows/time-travel` with
`node ../database/scripts/test-matrix.mjs --maxWorkers=3 --no-cache`.
Both lanes must pass and the combined coverage gate stays at 100%.

A local comparison took 121.3 seconds before and 99.8 seconds after,
including database setup and teardown. Each run executed the same 67
files and 894 tests on each backend. All four combined coverage measures
were 100%. This measures the matrix on one host. GitHub queue time and
the rest of the workspace are outside this comparison.
