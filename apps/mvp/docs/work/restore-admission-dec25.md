---
title: Keep early restores off speculative transfer slots
status: done
area: build
owner: release-restore-admission-dec25
updated: 2026-12-25
links:
  - packages/smithers/build/infra/worker/test/cli-output-faults-contract.test.ts
  - packages/smithers/build/build-cli/test/RemoteCacheFastPath.test.ts
---

Reproduce an early restore losing two seconds to busy responses while
the queue grows. Keep the two-transfer service, the 200-file tree, the
retry delays and the requirement to finish in under half the tree time.

When the limiter grows, an older ticket now waits for a slot within the
last confirmed capacity. A new ticket can still probe a larger window.
Cancelling the front waiter lets the next eligible transfer start.

Both scheduling regressions failed before the fix. All 56 fast path tests
passed afterwards. In six local timings the binary finished in 107–125 ms
against roughly 2.2 seconds for the tree. All 153 selected Smithers targets
passed, including the infrastructure suite. Seven cache test files passed
352 tests and exercised the new branches. That subset covered 89.13% of
the transport file's lines. The full Build CLI coverage gate remains open.
