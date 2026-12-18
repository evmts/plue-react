---
title: Run the CI script and benchmark checks in both test runners
status: done
area: ci
owner: codex-release
updated: 2026-12-18
links:
  - https://github.com/smithersai/smithers/actions/runs/50366101970/job/155380661985
  - packages/ci/vitest.part-rest.config.ts
---

The remaining CI shard collected three files but found no registered Vitest cases.
Keep the Node entry points and run the same assertions under Vitest, including
temporary directory cleanup in both runners.

Reproduced the three empty suites in vitest.part-rest.config.ts. All 24
launch, offer and replay tests now pass with Node and with Vitest. The same
focused Vitest run also passed the three coverage partition checks. The full
shard and its thresholds remain in CI.
