---
title: Reduce the cost of CI dependency tracking
status: done
area: build
owner: ci-speed-dec23
updated: 2026-12-23
links: []
---

Measure changes against unchanged checks and retain every cache correctness guard. Track full workflow results separately from component benchmarks.

The runner still checks stored records first and runs each miss under observation. When all available records depend on different workflow run IDs, it defers building another archive until a retry or the next eighth workflow run. It keeps recording producers of potentially reusable steps. This limits overhead on repeated misses. It does not guarantee a workflow speedup.

The build CLI type check passed. The Linux recorder suite passed 583 tests with two existing conditional skips. The six focused suites passed 180 tests after rebasing. Run the same two builds against the same first-parent history with `smithers-ci replay --commits 10 --json`, compare normal and baseline wall time within each run, and check coverage, verdicts, skips and reuse before comparing ratios.

The three-repository pilot missed both performance goals. Ordinary commands finished first on all 30 measured commits. Both builds reused seven of 170 steps. Across the three repos, median extra wall time was 49% before and 37% with the change. The two builds used separate containers with their own paired controls. These results describe the selected replays only. The build CLI declaration review found two internal changes, the optional digest argument and the run-specific recording helper. The public exports are unchanged.
