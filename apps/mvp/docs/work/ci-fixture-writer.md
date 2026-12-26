---
title: Keep the fixture recovery writer focused on its own imports
status: done
area: ci
owner: release-evidence-dec26
updated: 2026-12-26
links:
  - https://github.com/smithersai/smithers/actions/runs/51945608019/job/160609924006
  - https://github.com/smithersai/smithers/actions/runs/50366101970/job/155380662175
  - packages/testing/test/FixtureStore.test.ts
---

The writer timed out before signalling the staged write on Linux. Its cold
startup compiled 25 unrelated projects in addition to the two required by
the imports. The initial fix named the testing project for the child so the loader
compiles only the projects it reads. Retain the real SIGKILL, recovery checks
and 20-second deadline.

Two separate cold-cache import checks on macOS with Node 26.15.1 showed 25
extra compilations with automatic project discovery and zero with an explicit
project. Both loaded the same two projects. All 41 fixture store tests passed.
The crash case passed again with a fresh cache when invoked from the workspace
root. Type checking, formatting and lint passed. The original Linux timeout
did not reproduce locally. Confirmation under Linux CI load remains open.

On December 26 the Windows child reached the parent timeout before staging
the partial write. The platform entry point still loaded the flow engine.
Import the NodeHost subpath in both processes. Node 26 can load these
modules directly without starting the VibeLang compiler.

On macOS all 41 fixture cases passed before and in three cold runs after.
The recovery case took 909 ms before and 314, 333 and 360 ms after. The
full testing package passed all 74 files with 100% coverage. This retains
the 20-second deadline, real staged write, SIGKILL and recovery assertions.
Windows confirmation is pending.
