---
title: Join the original durable drive in crash recovery tests
status: done
area: build
owner: codex-release
updated: 2026-12-25
links:
  - packages/smithers/flows/engine-store/test/Once.test.ts
  - packages/smithers/flows/engine/src/FlowEngine/Trampoline.ts
---

The SQLite run timed out once for each of the three simulated crashes.
The test now starts one host drive and joins it. The recording case waits
for the injected failure to unwind before opening the second host and
checks the defect. Both write cases still release the original host after
the new owner settles. The test verifies the original drive sees the same
settlement, the provider wrote exactly once, and replay handles a discarded
request. No production code or deadlines changed.

On macOS arm64, the four cases took 184 seconds on SQLite before the change.
The final focused runs took 5.1 seconds on SQLite and 2.6 seconds on PostgreSQL,
including test startup. The combined Once and HostedEngine suites passed twice
on each backend. The full hosted matrix still needs verification.
