---
title: Plan large test batches and check assertion reports
status: done
area: build
owner: release-batch-scheduling-dec25
updated: 2026-12-25
links: []
---

The non-coverage planner keeps non-full batches in a min-heap. Choosing
the lightest batch takes logarithmic time in the number of batches.
Ties still favor the earliest batch. Coverage runs still use singletons.

TestUnits compares every assignment with a linear scan in 288 combinations
of lengths, worker counts, file limits and weights. Malformed assertion
lists now invalidate the whole report. If Vitest gives an empty failure
message, diagnostics identify the failing test when its name is available.

Run the BuildCli benchmark in the build-cli package with
`pnpm exec vitest bench --config vitest.bench.config.ts --run`.
For a paired comparison on Node 26.15.1, alternate the two planners in one
process, using that benchmark's duration sequence, eight workers and a file
limit of 16. Compare the complete plans after every pair. Discard the first
two pairs and take the median of the next 11 per planner.

On macOS ARM64, 10,000 files took 18.16 ms before and 4.58 ms after. At
384 files both took under 0.15 ms. All plans matched. These timings cover
planning alone. Hosted CI also pays for queueing, setup and execution.
