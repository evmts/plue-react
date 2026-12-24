---
title: Verify CLI host startup through the readiness banner
status: done
area: cli
owner: Codex release coordination
updated: 2026-12-24
links:
  - ../../../../packages/smithers/test/CliWave9O.fuzz.test.ts
  - ../../../../packages/smithers/src/cli/ControlBridge.ts
---

The real local host could be interrupted before it finished starting.
A two-second timer stopped it and a catch discarded every error. The general
banner also contains the words “approval token required”, so the old match
could pass without seeing the separate notice.

Use invocation-scoped stderr and the scripted judge used by the bridge tests.
Wait for the listening banner and a separate, populated notice without
retaining the credential. Stop the host on that notice or when Vitest cancels
the test. Check for the expected interruption and keep the 60-second deadline.

With 2.2 seconds added before acquisition in a temporary copy, the original
test failed with empty output and the revised case passed. This reproduces
one way to get the reported failure. The original runner did not preserve
a startup error. The focused CLI and control bridge suites passed on macOS.
