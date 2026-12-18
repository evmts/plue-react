---
title: Run property and distribution tests with their declared runtimes
status: done
area: ci
owner: codex-release
updated: 2026-12-18
links:
  - packages/smithers/flows/canonical/test/Package.test.ts
  - packages/smithers/flows/sync/test/SyncProtocol.property.test.ts
  - packages/smithers/flows/plan/test/FastCheckParams.ts
  - packages/smithers/migrate/src/Detect.ts
---

Bun can run the test suite, but the distribution check imports a Node loader.
Remove Bun's temporary node shim from the child search path for that check.
The same graph assertion passed under both runners.

The fast-check 5 interruption plugin retains each time budget and fails the
test on interruption. Await assertions so the runner sees rejections. A
forced timeout and the affected property suites exercised both outcomes.

The migration detector now reads the TypeScript path map directly. Its
three configuration tests passed.
