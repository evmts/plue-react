---
title: "How we measured Predictive CI"
description: "See how soon failures surfaced and what happened to runs that passed their early checks."
---

We replayed recorded check times from 18 repositories. For each change we
compared the usual order with the order Smithers predicted. Both schedules
ran the same checks with four workers. We also tested one and 16 workers.

- **How soon did a failure appear?** Among 90 changes with a newly failing
  check, the median wait fell from 3m 47s to 1m 49s.
- **Did the remaining checks pass?** Of 342 runs that passed the early checks
  described below and still had work left, 339 passed the rest. Three failed later.

[Compare worker counts](about/benchmarks.md) or [inspect the data](https://github.com/smithersai/smithers/blob/main/packages/ci/benchmarks/results/2026-12-15/report.json).
We tuned the scheduler on this history. We need fresh runs to find out how
well the results carry over to other projects.

## Early confidence

**What counted as an early check?** We gave each check a weight based on
how likely the model thought it was to fail. A check three times as likely
to fail carried three times the weight. We looked at each run when completed
checks first accounted for at least 75% of its total weight. That point can
come well before 75% of the checks finish.

**Where did the 342 runs come from?** We started with 565 changes. By that
point, 133 runs had already seen a failed or flaky check and 90 had finished
successfully. That left **342 runs still in progress with no failures**.

Of those 342, **339 passed every remaining check**. Dividing 339 by 342 gives
the 99.1% on the homepage. The other three runs show why Smithers keeps
checking. This rate describes a group of past runs. It cannot tell you the
odds that your own change will pass.

We repeated the count at several points. Each group includes only runs that
were still going and had no failures at that point. A flaky result counts as
a failure here, as does a check that failed on an earlier change and fails
again. The time-to-first-new-failure comparison uses a narrower definition.

| Predicted risk checked | Finished cleanly | Later failed or flaked | Median time elapsed |
| ---------------------- | ---------------- | ---------------------- | ------------------- |
| Start                  | 429 of 565       | 136                    | 0%                  |
| 25%                    | 395 of 424       | 29                     | 18%                 |
| 50%                    | 379 of 392       | 13                     | 37%                 |
| 75%                    | 339 of 342       | 3                      | 62%                 |
| 90%                    | 304 of 304       | 0                      | 82%                 |

With Smithers, the typical run reached the 75% mark after 62% of its execution
time. In the usual order it took 74%. The usual order left 337 runs in
progress with no failures at that point. Of those, 331 passed the rest.
The two groups contain different changes.

We sum the model scores of completed checks and divide by the total for that
change. Jobs that finish at the same time count together. Elapsed time is the
fraction of simulated execution time through the checkpoint, excluding startup.
The [checkpoint data](https://github.com/smithersai/smithers/blob/main/packages/ci/benchmarks/results/2026-12-15/confidence.json) use the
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

The [Smithers flow](https://github.com/smithersai/smithers/blob/main/.smithers/flows/bench/predictive-ci/flow.ts)
builds the package, checks the CLIs, prepares the inputs and runs the benchmark.
Give each run a new output directory.

1. **Read `summary.md` first.** Look for missing projects and slowdowns.
2. **Keep the evidence together.** Save `report.json`, `exclusions.json`,
   `build-receipt.json`, `prepared-corpus.json` and the per-repository files.
3. **Compare like with like.** Set `"compareWith":".artifacts/ci-fast/report.json"`
   on a second fast run with the same settings. A predictor configuration
   change alters the configuration digest and invalidates a direct comparison.

The build receipt identifies the source and compiled code used. It records
changes to the predictor and flow directories. If Git can't identify the
revision, `dirty` is null. By default, historical evaluation uses compiled
code. Preparation, aggregation, reporting, fresh pairs and `skipBuild` runs
use source. The receipt records separate hashes and a combined digest.

## Optimize a schedule on recorded jobs

The [frozen corpus](https://github.com/smithersai/smithers/blob/main/packages/ci/benchmarks/README.md) contains 2,100 revisions from 18 repositories. No GitHub access or external project checkout is needed for replay.

Each job in a workflow attempt needs a distinct target label. If two usable
jobs map to the same label, the benchmark excludes the whole run and records
`pairing_mismatch`. Give matrix legs distinct names or supply explicit
target labels. A later attempt of the same job still counts as a retry.

### Choose how much history to use

- **Fast** starts with the earliest 48 runs in each of six projects. Use
  `"repos":["wevm/viem"]` or `"maxFastRuns":24` to narrow the sample.
  The flow removes incomplete schedules and protects the final 30% of usable
  runs even with a custom limit. Use `"skipBuild":true` after building once.
- **Full** trains on the first 70% of usable runs per project. It excludes
  runs still in progress at the split. It then scores the final 30% in order.
  Each result enters the history only after its run finishes. Once you tune
  against these results, use a new time window for independent confirmation.

### What counts as a new failure?

The same job passed last time and failed this time. The two runs may come
from different branches. A flaky test or an outage can also cause a failure.
The report separates jobs with no history and jobs that already failed.

The report counts both failing changes detected and individual failing checks
detected. It uses the lower confidence bound for the recall requirement.
Missing evidence stays unmeasured.

### How we compare the schedules

The usual order follows recorded start times. We use submission time for
missing starts and job names to break ties. The predictor cannot see dispatch
times. Both schedules use the same recorded durations and, by default, four
workers. We exclude runs with cancelled jobs. For Smithers itself we use the
eight non-matrix jobs listed in the manifest because its matrices often cancel.

The simulation treats jobs as independent and assumes no extra startup time.
It includes scoring and a share of training time for each predicted schedule.
A live run also has dependencies, queues, cache effects, graph extraction and
submission costs. These can change the result.

- **Speedup.** Divide the usual wait by the predicted order's wait. Compare
  medians with medians and 95th percentiles with 95th percentiles. Below 1×
  means a longer wait. Larger samples have more influence on the combined
  result. Check each repository for slowdowns. Machine timing can change
  report hashes even with identical inputs.
- **Best possible ordering.** How much could ordering alone save? Imagine
  knowing which job will fail first. Run the shortest newly failing job
  immediately with zero overhead. Divide the usual wait by the matching
  `aggregate.bestPossibleFeedback` percentile to find the upper limit.
  We calculate it after scoring and keep it out of training. For actual
  GitHub times we exclude ambiguous retries and jobs with missing starts.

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

Each run starts with an empty Docker volume, the same pinned Node image
and a frozen pnpm install with lifecycle scripts disabled. The build and
checks run as an unprivileged user with networking off. The local checkout
stays outside the container.

1. Run the scripts in the package's declared order.
2. Repeat with the order Smithers predicts without local history.

Both runs execute every script serially and build first, except on Incur,
where packaging replaces the source manifest and must run last. The commit
determines which order goes first. Timing starts after pulling the image and
includes installation, training and scoring. Network and machine load can
affect the comparison. If both orders match, the difference helps estimate
that noise.

The [recipe list](https://github.com/smithersai/smithers/blob/main/.smithers/flows/bench/predictive-ci/recipes.json)
covers 14 projects. Set `"scope":"full"` for all projects. This experiment
uses one pinned revision per project regardless of the historical window.
Inspect `repos/*.pair.json` for the image, commit, scripts, order and timings.

Only pairs where both runs passed count. Missing recipes, failed commands
and incomplete pairs appear in the report. These package scripts differ from
Actions jobs. We leave out imported job labels and graph latency and give
these timings no credit toward speed or compute targets.

To add a project, review the source, lockfile, package manager and scripts.
Pin the commit and its changes from the first parent, then run both orders.

## What would qualify for production?

**These are targets for a future study.** Both experiments report
`preview-only`. Neither can enable skipping in live CI. With
`"failOnRedGates":true`, the command writes the report and exits unsuccessfully.

Each `predictive-ci-benchmark/v1` report includes sample sizes. We use 95%
Wilson intervals for recall and a seeded paired bootstrap for speedups and
compute reduction. We use nearest-rank percentiles and require at least 20
samples for p95 and 100 for p99.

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
