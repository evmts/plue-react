---
title: Make the simulated Docker client start within the service readiness budget
status: done
area: ci
owner: release-evidence-dec26
updated: 2026-12-26
links:
  - packages/smithers/build/build-cli/test/BuildCliWave6E.fuzz.test.ts
  - https://github.com/smithersai/smithers/actions/runs/51938403825/job/160588104148
---

The failing seed 20261703 sometimes recorded only removal by name. The
supervisor applies the readiness timeout to creation and activation too.
Under load the fake Docker client could miss its 250 ms budget before
logging create. In that case any failure used to satisfy the negative
readiness assertion.

Use a shell fixture to avoid loading Node for every command. Allow one
second for the negative Docker case and require a readiness timeout,
a real exec attempt, attached start and removal by the returned ID. The
separate secret service keeps its 250 ms case. No production timeout,
test deadline, seed, execution count or coverage gate changed.

The entire file passed three consecutive runs on macOS. All 44 tests
in its eight-file Smithers group passed on isolated Linux with and
without coverage. The unit key changed and coverage stayed enabled.
