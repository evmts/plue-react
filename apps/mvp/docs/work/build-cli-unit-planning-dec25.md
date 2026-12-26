---
title: Check how Smithers schedules its own Build CLI tests
status: done
area: build
owner: codex-release
updated: 2026-12-25
links:
  - packages/smithers/build/build-cli/PACKAGE.ts
  - packages/smithers/build/build-cli/src/internal/VitestUnits.ts
---

The Build CLI suite requested file units but the Linux job ran a single target.
Trace the planning decision and check the real test inventory. Preserve every
test, the coverage merge, all thresholds and conservative dependency tracking.

The planner kept the suite together because it could not resolve the shared
setup files. After declaring them explicitly, the command limit still applied
to all 24,501 bytes of test names together. Each batch runs separately. Check
its list and the merge's list independently. Include the test and source in
the nested fixture package that Vitest discovers beyond the glob boundary.

In the December 25 local plan, every one of the 384 paths from Vitest's
file listing appeared exactly once. The 46 groups with runtime reads kept
all declared inputs. Another 17 files had individual units. The merge took
all 63 reports. These counts describe a plan. Check hosted timings and reuse
with the same runner settings before claiming a speedup.
