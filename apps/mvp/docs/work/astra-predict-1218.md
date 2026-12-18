---
title: Measure predictive scheduling cost on wide changes
status: done
area: ci
owner: Astra
updated: 2026-12-18
links: []
---

The Node CPU profile attributed 2,355 of 5,908 samples to repeated family rank
lookups on synthetic plans. After 64 global picks only siblings influence each
other. The planner now finishes each family independently. A single huge
family and the parallel worker simulation can still require quadratic work.

Run `vitest run --config vitest.benchmark.config.ts test/predictive/Scheduling.benchmark.test.ts`
in packages/ci with the same fixture on both revisions. Compare the emitted
plan digests, excluding latency. All seven matched against 99b80a2c on Apple
silicon, Node 24.22.3. Median milliseconds across three processes per version,
each with two warm-ups and five measured plans, were as follows.

| Synthetic checks | Workers | Before | After |
| --- | ---: | ---: | ---: |
| 32 mixed | 4 | 0.385 | 0.380 |
| 2048 mixed | 1 | 81.29 | 13.54 |
| 2048 mixed | 8 | 88.66 | 22.88 |
| 2048 tied durations | 8 | 99.33 | 21.31 |
| 2048 mandatory | 8 | 9.74 | 9.08 |
| 2048 siblings | 1 | 66.19 | 22.37 |
| 1024 with co-failures | 8 | 26.32 | 16.48 |

Median process peak RSS across the entire suite rose from 286 to 295 MiB.
This includes Vitest and plan serialization. These timings cover local
planning only. They do not measure execution savings or production latency.

The benchmark now pins reference plan digests from the original scheduler
with floating-point signals rounded to ten significant digits for portability.
A separate seeded differential test checks exact scores against global greedy
selection at 0, 1, 63, 64, 65, 66 and 500 optional targets.
