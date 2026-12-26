---
title: Honor a stop while a saved benchmark loads its replay engine
status: done
area: ci
owner: release-evidence-dec26
updated: 2026-12-26
links:
  - packages/ci/src/cli/SavedProgram.vibe
  - packages/ci/test/cli/SavedProgramCoverage.test.ts
  - packages/ci/test/cli/Saved.test.ts
---

The saved worker now watches for a stop during the replay engine import.
Only the import races the stop check. After execution starts the replay
continues to own its own cancellation and cleanup.

The regression holds the module promise open, stops through the controller,
checks the worker receipt and resumes with a new attempt. A separate case
covers an execution failure before a report is written. All 83 cases in
the nine focused CLI files passed with the controller's coverage thresholds.

A separate intermittent VibeLang ESTree read stall during a Vite transform
was recorded in the migration pain points on December 26. Direct parsing
passed 20 times. No compiler settings or timeouts changed.
