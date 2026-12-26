---
title: Verify gateway peer ranges and synchronize signal tests
status: done
area: ci
owner: release-ci-runtime-dec25
updated: 2026-12-25
links:
  - packages/smithers/gateway/test/DocsAccuracy.test.ts
  - packages/smithers/flows/platform-node/test/fixtures/signal-host.ts
  - packages/smithers/flows/platform-node/test/NodeRuntimeSignals.integration.test.ts
---

The gateway documentation check compares the entire peer specifier with
the manifest. The signal host waits for dispatch before announcing readiness.
The two deadline cases have independent databases.

Seven of eight immediate signals used to exit cleanly. All eight now exit
with the required status 143. Smithers passed the gateway and Node platform
suites on macOS with APFS scratch space, including both coverage gates.
Linux still needs a hosted result on this revision.
