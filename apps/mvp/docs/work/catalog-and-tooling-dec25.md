---
title: Align the local catalog and tooling tests with their shared definitions
status: done
area: build
owner: codex-release
updated: 2026-12-25
links:
  - packages/smithers/agent/model-host/src/LocalModel.ts
  - packages/smithers/agent/model-host/test/LocalModel.test.ts
  - packages/smithers/flows/test/index.test.ts
---

The shared RPC seat table offers recommendations on cloud and no seats on
local hosts. Copy its local list directly into the catalog. A second filter
for chat could never execute. Assert the complete local list as well as
the existing exclusion of chat. Keep the tooling inventory exact by listing
the private SWE-bench package with the other evaluation tools.

Before the change the tooling inventory failed and the local seat filter
was uncovered. On Linux arm64 the complete model-host and flows suites
passed 588 and 253 tests respectively with all four coverage metrics at
100%. The flows run used the Linux arm64 helper from the integrity-checked
platform-node rc.29 package. Both test projects typechecked and both lint
targets passed. Smithers reused all 86 targets on a repeat invocation.
