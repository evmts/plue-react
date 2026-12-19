---
title: Avoid replaying a clock already consumed by recovery
status: done
area: ci
owner: codex-release
updated: 2026-12-18
links:
  - packages/smithers/agent/test/DurableWait.test.ts
  - packages/smithers/flows/engine-store/test/RunCoordinator.test.ts
---

A recovery sweep can consume a completed timer before its original wake
arrives. When that happens the late wake used to run the body a fourth time
during two consecutive waits. The earlier model call was still replayed from
its recorded result.

For a local clock completion, the coordinator now checks for unconsumed work
after the active run settles. An independent wake still runs unconditionally,
as does recovery after a failed or interrupted run. Hosted admission, journal
receipts and wake signals are unchanged.

A test holds the first notification until recovery has scheduled the second
clock. Both the ordinary and delayed cases require three rounds, two distinct
clocks, two wake receipts and one model call. Coordinator tests also cover idle,
queued and stopping owners and both orders of independent wakes.

The release baseline changed for three private declarations only. The other
93 declarations, including EngineStore, and the package exports are unchanged.
