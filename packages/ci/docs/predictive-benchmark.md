---
title: "Predictive CI benchmark"
description: "Compare schedules on pinned Actions histories and time clean builds of TypeScript projects."
---

**Preview. Keep every required check running.** Optimize elapsed time to the first actionable regression, subject to recall and cost limits. The current suite provides a historical simulation and a cold package build experiment. Neither proves a production speedup, verifies the cause of a failure or authorizes skipping CI.

[Compare worker counts](about/benchmarks.md) or [inspect the measured data](../benchmarks/results/2026-12-15/report.json).

We used this history to tune the order. The [earlier version](../benchmarks/results/2026-12-15/prior-report.json) often ran several variants of the same check before starting an independent one. Smithers now gives other checks an earlier turn and gives more weight to short jobs. The replay includes the changes we used to choose those settings. We need new runs to measure how well they generalize.

With four workers, the 95th percentile fell from 28m 33s with the earlier version to 23m 32s. With one worker, the median got worse, from 7m 59s to 8m 24s. Both beat the usual one-worker median of 13m 41s.

## Early confidence

We replayed every check with four workers. At each checkpoint we counted
only runs still in progress with no failed or flaky jobs so far. A run
finished cleanly if every job passed without a flaky result. This includes
existing failures in the analysis, unlike the time to first **new** failure.

| Predicted risk checked | Finished cleanly | Later failed or flaked | Median time elapsed |
| ---------------------- | ---------------- | ---------------------- | ------------------- |
| Start                  | 429 of 565       | 136                    | 0%                  |
| 25%                    | 395 of 424       | 29                     | 18%                 |
| 50%                    | 379 of 392       | 13                     | 37%                 |
| 75%                    | 339 of 342       | 3                      | 62%                 |
| 90%                    | 304 of 304       | 0                      | 82%                 |

At 75%, **99.1%** of those runs finished cleanly. In the usual order, 331 of
337 did, at a median of 74% of total job execution time. The groups differ.
This comparison describes the replay and cannot predict your own pass rate.

We sum the model scores of completed checks and divide by the total for that
change. Jobs that finish at the same time count together. Elapsed time is the
fraction of simulated execution time through the checkpoint, excluding startup.
The [checkpoint data](../benchmarks/results/2026-12-15/confidence.json) use the
same history we used for tuning. To reproduce them, run this after the full benchmark.

```sh
node packages/ci/benchmarks/results/2026-12-15/confidence.mjs .artifacts/ci-full
```

## Run from a clean Smithers checkout

Use the repository's Node 26 toolchain, pnpm 11.25.0 and a working Smithers native workspace exporter. If the source checkout cannot locate the exporter, set `SMITHERS_WORKSPACE_JJ_EXPORT_BINARY` to the absolute path of the platform's `smithers-jj-export` executable. Run at the repository root.

```sh
pnpm install --frozen-lockfile
pnpm exec smthrs flow start bench/predictive-ci --data '{"scope":"fast","out":".artifacts/ci-fast"}' --wait
pnpm exec smthrs flow start bench/predictive-ci --data '{"scope":"full","out":".artifacts/ci-full"}' --wait
```

The [four-step Smithers flow](../../../.smithers/flows/bench/predictive-ci/flow.ts) rebuilds the smithers-ci package, verifies the CLIs, prepares checked inputs, executes the benchmark and writes reports. Choose a new output directory for each run. Read `summary.md` first. Keep `report.json`, `exclusions.json`, `build-receipt.json`, `prepared-corpus.json` and the per-repository bundles together. To compare a new run, set `"compareWith":".artifacts/ci-fast/report.json"` on another fast run with identical settings. With `"failOnRedGates":true`, both current modes exit unsuccessfully after writing the preview report.

The build receipt records changes in the predictor and flow directories. A missing Git revision leaves `dirty` null. The default replay uses compiled code for historical evaluation and source for preparation, aggregation and reporting. Fresh pairs and `skipBuild` use source for evaluation. The receipt hashes the predictor source, flow files and any compiled historical evaluator separately and records a combined digest. A new predictor configuration changes the report configuration digest and makes a comparison non-equivalent.

## Optimize a schedule on recorded jobs

The [frozen corpus](../benchmarks/README.md) contains 2,100 revisions from 18 repositories. No GitHub access or external project checkout is needed for replay.

- **Fast** uses the earliest 48 runs in each of six designated projects. Use it for iteration. The frozen development limits are computed after incomplete schedules are excluded. The normal 30% final split is protected even with a custom fast run limit. Narrow it with `"repos":["wevm/viem"]` or `"maxFastRuns":24`. Set `"skipBuild":true` once the predictor is built.
- **Full** evaluates the entire snapshot. Keep later outcomes out of development. Fit on the first 70% of usable runs per project, withholding any unfinished at the split. Score the final 30% in order. A job only enters rolling history after its run completes. Use a new time window for independent confirmation once results have informed tuning.
- **Control** follows recorded job start order. Ties use job names. Missing start times fall back to submission time. Simulate both schedules with the same four workers and observed durations. The dispatch timestamp is withheld from the predictor. Cancellations invalidate the entire measured roster. Smithers uses eight non-matrix jobs fixed in the manifest because its shard matrices usually cancel partway through. Historical jobs are independent in this simulation. Real workflow dependencies, queues, cache interactions and extraction costs can change the result. Both candidate schedules pay scoring and amortized training. Simulation assumes zero additional startup. Missing graph extraction and actual submission costs prevent production claims.
- **Best possible ordering** puts the shortest newly failing job first on each affected change. It assumes perfect knowledge, no overhead and unchanged job durations. Divide the control median or p95 by the matching `aggregate.bestPossibleFeedback` percentile for the maximum speedup from scheduling alone. This diagnostic uses outcomes only after scoring and never enters training. Actual GitHub times exclude ambiguous retries and missing start times.
- **Failure signal** means the last completed observation for the same job passed and this one failed. Jobs may come from different branches. Flakes, outages and preexisting failures complicate attribution. The report separates previously failing and first-seen failures. It tracks changes with any failure caught and individual failing targets caught. The more conservative lower confidence bound governs the recall gate. Missing evidence stays unmeasured.
- **Comparison** uses the ratio of the two medians and the ratio of the two p95s, each control divided by candidate. Values below one indicate slower feedback. The pooled ratios weight projects by sample count. Inspect per-repository results for regressions. Timings vary by machine, so report hashes can change even with the same corpus digest.

### Read the two schedule comparisons separately

1. Start with **Reordering only**. It runs every job, incorporates completed full runs into subsequent decisions, and represents the scheduling feature available with required checks enabled. Compare the same control and candidate at one, four (or `workers`) and sixteen parallel workers. The observed GitHub median is a separate measurement from workflow creation to the first newly failing job finishing. Actual queue time and dependencies affect that measurement.
2. **Hypothetical skipping and reordering** uses only selected outcomes for subsequent predictions and charges a full fallback on an entirely missed newly failing change. Its green-time and worker-time estimates describe potential savings if skipping were enabled. They do not measure savings from the shipped reorder-only policy.

The pooled bootstrap resamples changes, without stratifying by repository. Shared infrastructure and recurring failures can correlate observations. Treat the intervals as descriptive. The benchmark enforces a chronological fit, but cannot verify operator tuning history. Critical checks are mandatory by policy, so retaining them in replay cannot establish critical regression recall.

For a short iteration without the workflow launcher, the CLI reads the same inputs. Keep the default predictor configuration for comparable runs.

```sh
node packages/ci/bin/smithers-ci.mjs predict benchmark --corpus packages/ci/benchmarks/predictive-repos.json --scope fast --out /tmp/fast-report.json --json
node packages/ci/bin/smithers-ci.mjs predict compare-reports --baseline .artifacts/ci-fast/report.json --candidate /tmp/fast-report.json --json
```

## Time clean builds of real projects

Start Docker locally and allow downloads from GitHub and npm. This example builds ABIType twice from the pinned source and runs its package and type checks.

```sh
pnpm exec smthrs flow start bench/predictive-ci --data '{"mode":"fresh-paired","repos":["wevm/abitype"],"out":".artifacts/ci-abi"}' --wait
```

Each arm gets an empty Docker volume, the same digest-pinned Node image and a frozen pnpm install with lifecycle scripts disabled. Build and check commands run as an unprivileged user with networking off. Nothing mounts the operator's checkout. One arm runs the declared package order. The second uses Smithers cold-start priority for checks. Both build first except on Incur, where packaging replaces the source manifest and must come last. Both run every script serially. Commit parity determines which arm runs first. Installation, training and scoring are timed. Network variability and machine load affect wall time.

The image is acquired before timing. Each receipt identifies whether the order changed. Identical orders provide a noise comparison. Neither package wall times nor their differences receive speedup or compute credit.

The [recipe list](../../../.smithers/flows/bench/predictive-ci/recipes.json) covers 14 pinned project revisions. Use `"scope":"full"` to request all projects. This mode measures one pinned revision per project, regardless of the historical window. Missing recipes, failed commands and incomplete pairs appear as constraints and earn no savings. Inspect `repos/*.pair.json` for the exact image, revision, scripts and timings. Only complete green pairs count. Package scripts differ from Actions jobs, so this diagnostic uses no imported job labels or graph latency and cannot certify a release. To add a recipe, review the exact source, lockfile, package manager and scripts, pin the matching commit and first-parent change data, and run both arms.

## Binding hard product gates

These are acceptance criteria for a future verified production study. Both included modes always yield `preview-only`. No score can change live policy. The submission, extraction and verification requirements in this table apply to future production evidence.

Every report (`schemaVersion: "predictive-ci-benchmark/v1"`) evaluates these
eight gates with sample sizes and, where applicable, 95% uncertainty intervals
(Wilson 95% CI for recall, deterministic seeded paired percentile bootstrap 95%
CI for speedups and compute reduction, empirical nearest-rank percentiles with
`p95` requiring at least 20 samples and `p99` at least 100 samples):

| Gate                                         | Requirement  | Notes                                                                                                                                                       |
| -------------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `first_actionable_regression_median_speedup` | `>= 10.0x`   | Elapsed time from submission (including startup, extraction and scoring) to first attributed regression feedback.                                           |
| `first_actionable_regression_p95_speedup`    | `>= 5.0x`    | P95 elapsed time from submission to first attributed regression feedback.                                                                                   |
| `actual_regression_recall`                   | `>= 99.9%`   | Point estimate and 95% Wilson lower bound on verified attributed regressions.                                                                               |
| `critical_regression_recall`                 | `100%`       | Zero missed critical regressions and zero critical skips (`n >= 1`).                                                                                        |
| `net_compute_reduction`                      | `>= 70%`     | Includes extraction, scoring, startup, amortized training and missed-regression fallback cost.                                                              |
| `scoring_latency_p95_ms`                     | `< 100 ms`   | Empirical nearest-rank p95 (`n >= 20`).                                                                                                                     |
| `graph_extraction_latency_p95_ms`            | `< 1000 ms`  | Empirical nearest-rank p95 (`n >= 20`).                                                                                                                     |
| `multi_repo_independent_evidence`            | `>= 3 repos` | Independent verified full CI, `>= 2` repos with attributed regressions, max single-repo share `<= 60%`, valid chronology, pairing and exclusion accounting. |

The stretch goal is 5× faster median verification of green changes. Release evidence still requires conventional full CI and the candidate on identical revisions and resources, independent verification of skipped work, verified regression labels and full submission-to-feedback timing. With zero misses, a two-sided 95% Wilson lower bound of 99.9% requires at least 3,838 independent regression examples. Collecting more unverified job transitions alone cannot satisfy this requirement.
