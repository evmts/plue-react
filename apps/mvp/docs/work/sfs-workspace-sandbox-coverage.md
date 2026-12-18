---
title: Exercise the SFS workspace lease and session contract
status: done
area: ci
owner: astra-coverage
updated: 2026-12-18
links:
  - ../../../../packages/smithers/flows/sandbox/test/SfsWorkspaceSandbox.test.ts
---

[Linux CI](https://github.com/smithersai/smithers/actions/runs/50366101970/job/155380662359) found untested SFS configuration, lease error and session lifecycle paths.

The existing local workspace fixture now checks mode aliases, deterministic view
identifiers, file and stdin bytes, process ownership, release behavior and typed
workspace failures. No mount daemon or external service is needed.

From `packages/smithers/flows/sandbox`, run
`vitest run test/SfsWorkspaceSandbox.test.ts --coverage.include='src/SfsWorkspace*/index.ts'`.
All 15 focused tests passed on macOS with Node 26.15.1. V8 covered 82 statements,
42 branches, 25 functions and 78 lines across both modules, all at 100%.
The sandbox test type check passed with unstable API warnings.
