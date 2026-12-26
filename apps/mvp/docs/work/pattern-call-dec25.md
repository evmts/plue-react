---
title: Exercise pattern declarations with the payloads their members receive
status: done
area: build
owner: codex-release
updated: 2026-12-25
links:
  - packages/smithers/flows/flow/src/Graph.ts
  - packages/smithers/flows/patterns/test/DeclarationRuntime.test.ts
  - packages/smithers/flows/patterns/test/DelegationChain.test.ts
  - packages/smithers/flows/patterns/test/Sidecar.test.ts
---

Inline flow calls validate their constructor input during graph construction.
Keep stage schemas aligned with the pattern. For example, a Kanban card
can have a predecessor while completion receives the items and board. A
Sidecar forwards the inner input to each flow and sends the pair to its
scorer. The tests also cover scalar input to a custom panel member and
rejection of invalid flow input.

The patterns package reproduced 37 failures in ten files. The corrected
fixtures passed all 955 tests in 47 files with full statement, branch,
function and line coverage on macOS arm64. Type checking and formatting
passed for the changed tests. A hosted run is still needed.
