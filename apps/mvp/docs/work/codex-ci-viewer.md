---
title: Verify CI run viewing and progress replay
status: done
area: sh
owner: Codex
updated: 2026-12-18
links: [../../../sh/test/CiJourneys.test.ts, ../../../sh/test/CiProjection.test.ts, ../../../sh/test/CiProjection.fuzz.test.ts, ../../../sh/spec/ci-viewer.mjs, ../../../sh/test/CiViewer.bench.ts]
---

The viewer had one browser journey at `55e1a0d0f1`. It combined a live
projection with the example page. Neither it nor the scaling tests exercised
an omitted dependency list after a full plan. A repeated declaration preserved
its edges but subtracted their cost. The new regression admitted 8,193 edges
before the fix. Explicit empty lists still release capacity.

## Reproduce from apps/sh

- `pnpm exec vitest run test/CiJourneys.test.ts test/CiProjection*.test.ts test/CiLayout.test.ts test/CiViewerBrowser.test.ts test/AgentCi.test.ts`
  runs 20 Chromium journeys, 20 units, 20 properties and 19 existing tests.
  Vite serves the actual CI page and connects its read endpoint to the SQLite
  projection. Tests supply runs, journal updates and receipts locally. They
  exclude login, remote execution and Cloudflare deployment.
- The property suite uses 100 cases per property with seed 20261218. Set
  `EFFECT_FUZZ_SEED` to the reported seed and `EFFECT_FUZZ_EXECUTIONS=1`
  to replay. Another 500 per property passed with seed 260102.
- `pnpm run verify:ci` requires Z3 on PATH. It checks 20 TypeScript-derived
  arithmetic obligations with satisfiable premises and unsatisfiable negations.
  The model covers ranked card coordinates, arrow direction, updates to a
  previously valid edge count and incremental POST header decisions. It assumes
  valid integer headers for the numeric model and excludes SQL races, decoding
  and pixel rounding.
- `pnpm run benchmark` measures 20 deterministic local CPU workloads in Vitest.
  Setup and output validation run outside the measured loop. Each workload
  warms up for 75 ms and samples for 250 ms with a minimum of ten iterations.
  These timings are observations on one machine, with no CI time threshold.

In isolated copies, restoring the edge bug failed both the unit and property
suites. Requiring a strict end offset broke the replay proof. Removing pinning
lost the selected file in Chromium. Ignoring dependency traversal failed the
benchmark's ownership assertion.

## Local sample

At base `14ca41b9e2` with the change applied, macOS arm64, Node 24.22.3,
Vitest 5.0.0, Z3 5.5.0 and Playwright 1.66.0 with cached Chromium build 1255.
The 79 tests passed in 17.39 s, the proofs in 0.23 s and benchmarks in 6.98 s.
Targeted VibeLang 0.0.13 and TypeScript 5.9.3 checks passed. With a partial
dependency install, the package typecheck produced identical diagnostics on
the base and changed trees.

| Workload | Samples | Median ms | p99 ms |
| --- | ---: | ---: | ---: |
| journal / initial 2000-check plan | 494 | 0.4990 | 0.6968 |
| journal / coalesce 4000 timing updates | 224 | 1.0889 | 1.9725 |
| journal / replace half of a loaded plan | 862 | 0.2864 | 0.4054 |
| journal / append final delta to a full view | 7004 | 0.0352 | 0.0529 |
| journal / discard a corrupt last record | 486 | 0.5037 | 0.7017 |
| graph / rank a reversed chain | 167 | 1.2935 | 3.1989 |
| graph / parallel fan-out on a narrow screen | 306 | 0.7531 | 1.8104 |
| graph / shared result barrier | 232 | 0.9760 | 2.2014 |
| graph / detour edges around intermediate cards | 483 | 0.4724 | 1.5374 |
| graph / normalize duplicate prerequisites | 457 | 0.5194 | 1.3485 |
| keyboard / find the nearest of 1499 peers | 155185 | 0.0016 | 0.0018 |
| inspector / follow after the pinned row disappears | 20371 | 0.0052 | 0.0263 |
| summary / aggregate measured hits among reruns | 120421 | 0.0021 | 0.0023 |
| files / decode mixed file and glob declarations | 135 | 1.8225 | 2.3185 |
| files / resolve a sharded check without transitive inputs | 5682 | 0.0442 | 0.0602 |
| files / aggregate shared owners through a deep closure | 570 | 0.3636 | 2.7009 |
| files / traverse cyclic workspace declarations once | 550 | 0.3735 | 2.5982 |
| tree / compress package source directories | 652 | 0.3714 | 0.6341 |
| tree / expand deep search results | 20 | 12.8964 | 13.2624 |
| tree / hide a wide generated folder | 2611 | 0.0937 | 0.1181 |
