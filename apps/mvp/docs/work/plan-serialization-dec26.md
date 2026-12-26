---
title: Reduce scheduler key construction time
status: done
area: build
owner: ci-speed-dec26
updated: 2026-12-26
links: []
---

Key construction now identifies its own temporary records through the canonical serializer’s existing proxy helper. The serializer still inspects each caller value. The views stay inside key construction. A worker can clone the compiled plan.

For a comparison, alternate the parent and changed sources on the same host. From the engine-store directory, profile `test/PlanScheduler.test.ts` and `test/SchedulerDifferential.test.ts` together with Vitest and V8 coverage to exercise the same 122 cases. Collect the full package separately for its coverage gate. Compare wall time across repeated runs and confirm the same keys and approval digest for identical drafts. A local timing for these two files cannot establish the hosted CI duration.
