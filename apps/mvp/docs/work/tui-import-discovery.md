---
title: Reduce repeated loader work during terminal startup
status: in-progress
area: tui
owner: Codex release coordination
updated: 2026-12-24
links:
  - ../../../../apps/tui/test/app-shutdown.test.tsx
  - ../../../../apps/tui/test/cli.test.ts
  - ../../../../patches/vibelang@0.0.13.patch
---

Under Bun 1.4.1 with three test workers, shutdown and print took 10.03
and 13.04 seconds in a failing run. The VibeLang plugin walked the agent
graph even for help. A CPU profile spent 3.75 seconds of 10.11 in
realpathSync. In the same help probe, VIBELANG_BUN_DEBUG counted 7,190
resolutions before the patch and 20 afterward. Help output was identical.

The compiler patch defers explicit dynamic TypeScript paths until Bun
resolves the import. Keep static edges in discovery so that the loader
can register their rewrites first. An earlier experiment that also
deferred static imports stalled twice at the first composer render in
the parallel suite. The 24 selection tests passed in isolation, so use
the whole suite to verify changes here.

Check the patch on compiler upgrades with `bun test --parallel=3 ./test`
in apps/tui. The three early exits now detect scanning as well as loading
the agent runtime. Check native file precedence and fallback from missing
TypeScript to migrated VibeLang with symlinks and dynamic imports too.
The three CLI cases caught the original scan. The narrower patch passed
all 29 focused cases with the original deadlines.

Review only. A fresh parallel run finished in 200 seconds with one
scroll restoration failure. That case passed ten times in isolation.
Under contention the budget CLI check also missed its deadline.
Reproduce the scheduling sensitivity and require a clean full run before
landing. Keep the existing assertions and time limits.
