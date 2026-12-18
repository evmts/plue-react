---
title: Keep the fixture recovery writer focused on its own imports
status: in-progress
area: ci
owner: codex-release
updated: 2026-12-18
links:
  - https://github.com/smithersai/smithers/actions/runs/50366101970/job/155380662175
  - packages/testing/test/FixtureStore.test.ts
---

The writer timed out before signalling the staged write on Linux. Its cold
startup compiled 25 unrelated projects in addition to the two required by
the imports. Name the testing project explicitly for the child so the loader
compiles only the projects it reads. Retain the real SIGKILL, recovery checks
and 20-second deadline.

Two separate cold-cache import checks on macOS with Node 26.15.1 showed 25
extra compilations with automatic project discovery and zero with an explicit
project. Both loaded the same two projects. All 41 fixture store tests passed.
The crash case passed again with a fresh cache when invoked from the workspace
root. Type checking, formatting and lint passed. The original Linux timeout
did not reproduce locally. Confirmation under Linux CI load remains open.
