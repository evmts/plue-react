---
title: Verify remote transport cleanup and shared restore cancellation
status: done
area: build
owner: release-cache-transport-dec25
updated: 2026-12-25
links:
  - packages/smithers/build/build-cli/src/internal/RemoteCacheTransport.ts
---

Exercise the cache transport with a local HTTP server, real streams and
competing subscribers. Check coverage against the package thresholds.

The join callback could cancel before registration or throw and leave the
subscriber count elevated. Both cases failed before the change. The listener
now precedes the callback and a callback failure detaches that waiter.

Eight cache test files passed 374 tests twice. Statements, branches, functions
and lines reached 100% for RemoteCacheTransport.ts. The full Build CLI package
has a separate coverage gate. The 153 selected Smithers targets passed on
macOS, including the infrastructure suite. Lean was unavailable for this run.
The differential tests verified fixtures without rerunning the proofs.
