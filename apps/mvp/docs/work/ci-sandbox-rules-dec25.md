---
title: Reduce sandbox lint and CLI replay test latency
status: done
area: ci
owner: release-sandbox-rules-dec25
updated: 2026-12-26
links:
  - packages/smithers/flows/sandbox/vitest.config.ts
  - packages/smithers/test/CliWave9I.fuzz.test.ts
  - packages/smithers/flows/sandbox/test/CoverageConfig.test.ts
---

Run the lint assertions in the test worker and retain separate processes
for the scratch directory check. Match the engine store's four-worker cap
on larger hosts. Both sandbox targets passed together in 234.5 seconds on
a 16-core Mac with the existing timeouts and Node coverage thresholds.
The uncapped attempt took 203.8 seconds and failed three cases across
the two runtimes. Host load varied between runs.

Join independent CLI replays before changing the fixture. The two paired
runs averaged 6.62 seconds versus 8.24 seconds sequentially. All four CLI
cases and 56 build and validation targets passed. Hosted timing is pending.
