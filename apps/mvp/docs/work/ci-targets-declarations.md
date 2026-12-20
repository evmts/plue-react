---
title: Check the targets API before the next preview
status: done
area: ci
owner: codex-release
updated: 2026-12-19
links:
  - .smithers/flows/release/check-api-baseline.mjs
  - packages/smithers/build/targets/test/FactoryTriggers.test.ts
  - packages/smithers/build/targets/test/Input.test.ts
  - packages/smithers/build/build-cli/test/EnvironmentReads.test.ts
  - packages/ci/test/replay/HomeTools.test.ts
---

The 54 package export maps and declaration file lists are unchanged.
Eight declarations changed in three packages.

- Targets adds an optional hosted CI request to Factory and its projection.
  The input and install comments document local archive overrides.
- The build CLI's internal environment reader reports when it has found
  every candidate name.
- CI accounts for generated directories when splitting work, recognizes
  numeric version pins and checks the command and error before diagnosing
  a missing tool. These helpers are internal.

The fresh declaration build matched all 54 packages. The runtime test
confirmed that an explicit undefined request projects like an omitted one.
The strict consumer accepted existing factories and version 1. It rejected
a boolean request, version 2 and assuming every projection requests CI.
The focused suites passed 180 targets, 73 build CLI, 360 CI and eight
baseline tests. The replay suite passed all 815 executed cases on macOS
with 40 skipped. Its coverage gate remains open.
