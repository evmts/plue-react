---
title: Keep CI planning evidence small between processes
status: done
area: ci
owner: codex-release
updated: 2026-12-25
links:
  - packages/repo-targets/contracts/ci-inventory.mjs
  - packages/repo-targets/contracts/ci-inventory.test.mjs
---

Preserve the public CLI plan and each inventory row. Measure how much
data crosses the worker boundary for the Linux workspace command.

The aggregate CI plan repeats expanded inputs inside its cache keys. The
inventory worker now sends each computed key and its input declarations.
The public CLI still reports the full plan.

To compare the representations, capture the Linux workspace command from
`ci.yml` through `plannedInProcess` with the Linux host selection. Pass
the same plan to `inventorySelection`. For each representation, stringify
and parse it three times, alternating order. Compare root order and every
target's label, root membership, key, kinds, rule, attributes, runner, cache
policy and input declarations after each round trip.

On Node 26.15.1 on macOS, the plan for 89 patterns had 604 roots and
2,242 targets. All compared fields matched. JSON size fell from 73,332,034
to 3,409,879 bytes. Median time for one JSON round trip fell from 399 ms
to 25 ms. These timings exclude planning, IPC transport and test execution.

The 31 inventory contract tests passed on macOS. All 81 command
selections resolved with no errors, and all 9,618 rows had action keys.
This measures the inventory only. The workflow still runs the selected tests.
