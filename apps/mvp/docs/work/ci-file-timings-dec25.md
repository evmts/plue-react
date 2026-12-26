---
title: Identify the slowest file in a Vitest batch
status: done
area: ci
owner: release-ci-file-timings-dec25
updated: 2026-12-25
links:
  - packages/smithers/build/build-cli/src/OutputStream.ts
  - packages/smithers/build/targets/src/Execution.ts
  - .smithers/flows/evidence/state/WorkspaceResults.ts
---

The runner emits one final-attempt timing and a path fingerprint per
Vitest target with a recognized file row of at least a second. The reader
matches fingerprints to files in the tested revision and ranks up to four
distinct files, separate from total target and discarded attempt times.

On macOS, the registry and kernel receipts resolved to the exact timings
printed by Vitest, including a file from the omitted section of the log.
The public state tests and latency benchmark passed. Linux confinement
and hosted timings still require evidence from a run on this revision.
