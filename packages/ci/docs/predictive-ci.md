---
title: "Predictive CI"
description: "Run likely failures first. Learn what progress means while the remaining checks run."
---

When you change a file, which check is most likely to fail? Smithers uses your
changes, dependencies and past failures to answer that question on your machine.
It runs likely failures early so you can start fixing them sooner.

**A failure shows up as soon as the check reports it.** A passing result takes
longer. Smithers waits for every required check and verifies that your checkout
didn’t change.

{{classifier}}

## What changes in a live check

In trusted Smithers workspaces, Predictive CI changes the order of ready jobs. Dependencies still run first, and normal cache rules
still apply. The classifier cannot waive a required job, even on local or
agent runs.

In a [simulation with four workers](about/benchmarks.md), the median time to a
new failure fell from 3m 47s to 1m 49s. The smaller difference for slow runs
(24m to 23m 32s at the 95th percentile) was within the margin of uncertainty.
We used the same history to tune the order.

## Run Predictive CI

The benchmark prompt pins a specific CLI version for cache replays.
For the classifier, use a Smithers source checkout or a build with `predict`.
From the [Smithers repository](https://github.com/smithersai/smithers), install
the workspace dependencies and check the command.

```sh
pnpm install --frozen-lockfile
node packages/ci/bin/smithers-ci.mjs predict --help
```

From a trusted Smithers workspace, use that executable in place of
`smithers-ci` below. Start collecting results on real changes.

```sh
smithers-ci check --shadow --json
smithers-ci predict status --json
```

Repeat the shadow check as you work. The JSON report lists actual outcomes in
`results`. When a plan is available, `predictive.shadowWouldSkip` lists what
the policy would have omitted, including heuristic suggestions before training.
Compare those labels with the failed checks.
A missing prediction leaves the regular run in place.

If you trained a model with `predictive-features-v2`, run
`smithers-ci predict train` again before evaluating it. The preview now uses
`predictive-features-v3` and rejects weights trained on the old inputs.
If your code checks `FEATURE_VERSION` or `FEATURE_COUNT`, update those checks
for v3 and 51 features. The previous model used 48. If you map
every `FeatureName`, add `prior_target_failed`, `target_transition_rate`,
and `surface_affinity` at indices 48, 49, and 50 respectively.

After collecting a history of passes and failures, train the local model.
Retrain after collecting more results. Evaluate it before relying on its
recommendations.

```sh
smithers-ci predict train
smithers-ci predict evaluate --holdout 0.30 --json
smithers-ci check --shadow --stage pr --json
```

To see progress in the terminal, run the command without `--json`.

```sh
smithers-ci check --predict --stage pr
```

Look for the line starting with `Predictive`. It tells you whether Smithers
sent priorities to the runner or why it fell back to the usual order. Both
`--shadow` and `--predict` keep all required checks enabled.

## Read the early signal

{{early}}

You can have your agent wait for **at least 75% of predicted risk checked**
with no failures before starting its next task in a separate worktree.
Leave CI running on the original checkout. Editing it invalidates the result.
If no progress message appears, wait for the final result.

Imagine two checks. Smithers estimates that the first is three times as
likely to fail as the second. Give the first check three points and the
second one point. When the first passes, three of four points are covered.
That is 75% of the predicted risk, even though only one of two checks is done.

The terminal reports progress at 25%, 50%, 75% and 90%. Each passing or cached
check counts once. If a check crosses several thresholds, you see the highest
one. After the first failure, progress messages stop and verification continues.

[In the simulation](predictive-benchmark.md#early-confidence), 342 runs reached
the 75% mark with checks still outstanding and no failures. Three failed later.
Only the final result tells you whether your change passed.

## How prioritization works

A local model combines gradient-boosted trees with rules for changes that
have little history. For example, a change to an exported function may
reach a test through a re-export in another package. Smithers checks
declared inputs, dependencies, workspace package exports and static imports
for that connection. The report can suggest individual test files. The live
command sends check labels to the runner and leaves test partitioning to the
build system.

The analyzer uses a lightweight syntax scanner for TypeScript. It estimates whether an edit affects comments, types, exported
signatures or runtime code. It follows imports up to eight edges, with a
default budget of 2,500 files. This is a heuristic. It does not run the
TypeScript type checker or Vite plugins. Aliases, generated modules, runtime
loads and incomplete graphs can hide dependencies. An absent path cannot
prove a test is safe to omit.

Priority also reflects a check’s historical failure rate and up to ten recent
results, with more weight on the last one. When a test directly matches the
change and imports an edited symbol, its model score can outweigh unrelated
past passes. Their influence halves every seven days. The scheduler favors shorter
checks and promotes immediate dependencies that can unblock likely failures. The
`schedulingPriority` is separate from the model probability and the thresholds
used to simulate skipping. Required safety checks come first. The runner
accepts at most 100 priority hints within a 16,000-byte budget. Actual order
also depends on readiness, caching and worker availability.

In live JSON, `snapshotMs` measures source extraction separately from
`predictionLatencyMs`. Changes touching more than 64 paths bypass live
analysis, as do extraction errors. The regular checks still run. After
upgrading, run `smithers-ci predict train` to rebuild an older model for
the new feature schema. Existing observations can still be used. New shadow
runs capture the additional signals.

The default store in a Git checkout is `<git-dir>/smithers-ci/predictive`.
It contains changed paths, labels, outcomes, durations, model data and
verification records. Treat it as repository data. Use `smithers-ci predict disable`
to turn off predictive ranking, or omit the predictive flags for ordinary
verification. Use `smithers-ci predict enable` to undo that setting.

### Keep history on short-lived runners

A fresh CI checkout starts with an empty store. In a [replay of 18 projects](https://github.com/smithersai/smithers/blob/main/packages/ci/benchmarks/results/2026-12-25-history-portability/README.md),
the median simulated time to the first newly failing check on four workers
was 110.5 seconds with restored history, 205 seconds with an empty store and
235 seconds in the usual order. These times exclude startup, scoring, training
and copying.

Save `observations.jsonl` after each run. Run `smithers-ci predict train` to
create `model.json` and save it too. Running `check --predict` alone does
not train a model. Restore both files before the next check. Together they
reproduced the original order on all 565 changes in the replay. Either file
alone helped at the median.

Restore the repository's trusted `config.json` if present. Without it the store
uses default settings. To keep prediction disabled on a fresh runner, restore
the disabled configuration or run `smithers-ci predict disable` before the check.

- **Copy only between runs of one repository that you trust.** Whoever writes
  the store influences the order. It cannot skip a required check.
- **Copy whole files, with no check running.** If a copy ends partway through a line,
  the next recorded check makes the history unreadable. Live checks then rank
  without the observations and give no warning. `smithers-ci predict status` reports the bad line.
- **Parallel runners don't merge.** If two runners save the same store, the
  last one wins and the other's results are lost.

## Evaluate a recorded history

Use one repository per file. Supply one JSON object per observed target per
run. The example below records a check that failed on its only attempt.

```json
{
  "commit": "a12bc34",
  "at": 1796000000000,
  "completedAt": 1796000003200,
  "runId": "build-42",
  "target": "//web:test",
  "project": "web",
  "files": ["web/cart.ts"],
  "attempts": [false],
  "failed": true,
  "flaky": false,
  "durationMs": 3200,
  "graphDistance": 0
}
```

Use Unix milliseconds for the run start (`at`) and completion (`completedAt`).
Without completion times, exclude overlapping runs before importing. The
evaluator otherwise assumes the last timestamp in each run marks completion.
Use the same run ID for all targets in a run and a distinct ID for each rerun.
A passing attempt is `true`. A mix of passes and failures sets `flaky` to `true` and `failed` to
`false`. Omit unexecuted jobs and cache hits. Use `-1` for unknown graph distance.
Carry forward mandatory-check metadata with `mandatory: true` where known.

```sh
smithers-ci predict evaluate --data observations.jsonl --holdout 0.30 --json
```

### Extract historical impact and run paired comparisons

Run these commands from a checkout with the relevant commits and their
parents. `impact` inspects committed files. Use `score` for local edits.
By default, enrichment reads each commit's tracked
`.smithers/target-index.json`. If you supply `--target-index-dir`, use a
separate `<full-commit-id>.json` generated at each revision. A single
`--target-index` is only for inspecting one revision with `impact`. Do not use
today's graph to describe an older run. Review the unresolved count before
interpreting results. For multi-commit changes, record the comparison revision in
`baseCommit`. Without it, enrichment assumes the first parent. A commit
cannot reconstruct uncommitted edits. Existing live impact evidence is
preserved.

```sh
smithers-ci predict impact --commit HEAD --json
smithers-ci predict enrich --data observations.jsonl --out enriched.jsonl --json
smithers-ci predict compare --baseline observations.jsonl --candidate enriched.jsonl --holdout 0.30 --stage pr --json
```

The comparison fits the current algorithm twice, once on each input. It
checks that the runs, split, targets, outcomes and durations match. Both
models use cutoffs fixed before their holdouts. The full ranking metrics
assume all results are observed. They measure the share of task time needed
to reach the first failure and the failures found within fixed work budgets.
A newly failing check previously passed without a flaky retry. These metrics
describe the proposed order before the runner limits hints or schedules work.
The separate selection simulation retains checks with a recorded failure in
the available 56-day window and hides omitted results from future decisions. Its cost estimates exclude source extraction and history loading.
Offline analysis can inspect changes above the live path budget.

Training with `--data` requires a new `--out` file outside the live store.
The CLI labels these exports as imported and refuses to install them for
live ranking. Training without `--data` uses the checkout's own history.

The evaluation fits the model and chooses cutoffs on earlier runs, then
simulates the policy on the newest 30%. Examine the PR stage's missed failing
runs, individual failures caught, share of targets skipped and simulated
compute savings together. A run counts as caught if at least one of its
failures would have been selected. No failures means recall is unknown.

Simulated timings depend on task order, parallelism and historical durations.
They do not reproduce the full dependency graph, cache state, queue delays or
your invoice. A historical replay cannot authorize live skipping. The
[fast replay experiment](fast-mode.md) uses a separate model and may skip
targets in a replay.

## Interpreting the results

No live savings or cross-repository accuracy has been established. A replay
where every run fails may catch a failure on every run simply by selecting
nearly everything. Inspect individual misses and work avoided together.
Weekly and Facebook comparisons use separate cutoffs and describe this
sample only. The stage recall flag requires the stage minimum number of
failing runs and 95% Wilson lower bounds for both recall targets. It cannot
establish that recorded failures were genuine regressions.

`--predict` also keeps every required check. The local store
grows with recorded runs and has no automatic retention limit. A check that
cannot determine the diff may record an empty file list. Only complete
observations for every planned target count toward drift monitoring. Cached
or partial runs can leave drift status at insufficient data. Use
`smithers-ci check --shadow --no-cache` for full observations when practical.

From a source checkout, build this package and run
`node scripts/predictive-benchmark.mjs` in `packages/ci` to exercise it with
generated inputs. The published package omits this script.
Synthetic timing and accuracy results are engineering checks only. For real
multi-repository historical replay and isolated fresh paired execution against
binding release gates, see the [Predictive CI benchmark guide](predictive-benchmark.md).
