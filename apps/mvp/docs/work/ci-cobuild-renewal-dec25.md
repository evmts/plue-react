---
title: Check lease expiry when a shared build renewal returns
status: done
area: build
owner: codex-release
updated: 2026-12-25
links:
  - packages/smithers/build/build-cli/src/internal/CobuildLease.ts
  - packages/smithers/build/build-cli/test/CobuildProtocolAndStore.test.ts
---

A remote worker may receive an ownership reply after the renewed lease
has expired. The pre-publication check used to accept that reply while
the upload check considered the same lease expired. Both checks now
require the monotonic and wall clocks to be strictly before the deadline
measured from the send. The retry uses its own send time.

A rejected transport request during background renewal also used to
escape as an unhandled rejection. End renewal and report ownership loss
once in that case. Caller cancellation still stops work quietly. Keep the
single retry for transient responses while the lease remains valid.

Use the Build CLI protocol and execution suites together to verify
expiry, cancellation, failed transports, real cross-process coordination
and publication ordering. The protocol tests drive both clocks directly
so the boundary cases do not depend on scheduling jitter.
