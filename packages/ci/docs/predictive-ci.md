---
title: "Predictive CI"
description: "Prioritize likely failures in a Smithers workspace. Keep all required checks and compare a local model's recommendations with actual results."
---

## What changes in a live check

Predictive CI is an opt-in preview for trusted Smithers workspaces. It can
change the order of ready jobs. **The model cannot remove a required job or
turn a prediction into a passing result.** Normal cache and dependency rules
still apply. The same restriction holds for every stage, including local and
agent runs.

Use a checkout or build that lists `predict` in its help. From the repository
root, start collecting results on real changes.

```sh
smithers-ci check --shadow --json
smithers-ci predict status --json
```

Repeat the shadow check as you work. The JSON report lists actual outcomes in
`results`. When a plan is available, `predictive.shadowWouldSkip` lists what
the policy would have omitted, including heuristic suggestions before training. Compare those labels with the failed checks.
A missing prediction leaves the regular run in place.

After collecting a history of passes and failures, train the local model.
Retrain after collecting more results. Evaluate it before relying on its
recommendations.

```sh
smithers-ci predict train
smithers-ci predict evaluate --holdout 0.30 --json
smithers-ci check --shadow --stage pr --json
```

The local model combines gradient-boosted trees with rules for cases with
little history. It uses features such as earlier failures, changed paths and
how often a file and a failing check appeared together. The model can rank
checks without an external AI service. Your build commands, remote workers
and CI providers keep their own network behavior.

The default store in a Git checkout is `<git-dir>/smithers-ci/predictive`.
It contains changed paths, labels, outcomes, durations, model data and
verification records. Treat it as repository data. A fresh CI checkout will
not automatically inherit another machine's history. Use `smithers-ci predict disable`
to turn off predictive ranking, or omit the predictive flags for ordinary
verification. Use `smithers-ci predict enable` to undo that setting.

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

## Interpreting the preview

No live savings or cross-repository accuracy has been established. A replay
where every run fails may catch a failure on every run simply by selecting
nearly everything. Inspect individual misses and work avoided together.
Weekly and Facebook comparisons use separate cutoffs and describe this
sample only. The stage recall flag requires the stage minimum number of
failing runs and 95% Wilson lower bounds for both recall targets. It cannot
establish that recorded failures were genuine regressions.

`--predict` also keeps every required check in this preview. The local store
grows with recorded runs and has no automatic retention limit. A check that
cannot determine the diff may record an empty file list. Only complete
observations for every planned target count toward drift monitoring. Cached
or partial runs can leave drift status at insufficient data. Use
`smithers-ci check --shadow --no-cache` for full observations when practical.

To exercise the implementation with generated inputs, run
`node scripts/predictive-benchmark.mjs` after building this package.
Synthetic timing and accuracy results are engineering checks only.
