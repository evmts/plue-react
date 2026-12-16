---
title: "Choose a replay mode"
description: "Compare cached results with the baseline or measure what skipping checks would miss."
---

Start with `smithers-ci replay`. It defaults to normal mode. To see which
failures a prediction could miss, run `smithers-ci replay --mode both`.
Use `--mode fast` to measure fast replay on its own.

**Running live checks?** The source preview's [`check --fast`](../predictive-ci.md)
changes the order of checks. Every required check still needs a result.

|                  | Normal mode                              | Fast mode                                                |
| ---------------- | ---------------------------------------- | -------------------------------------------------------- |
| Runs             | Every target the change affects          | The targets normal mode runs, minus those predicted safe |
| Reuses a result  | Only when its key matches                | The same                                                 |
| A skipped target | Skipped only because a dependency failed | Also skipped by prediction                               |

## Normal mode

If you edit a shared library, Smithers selects the checks that depend on
it. For each check it looks for a passing result with the same inputs.
If the cache key differs, Smithers runs the check. If a dependency failed,
the report explains why Smithers skipped the check.

### A first run

With nothing to reuse, normal mode runs every command your CI runs. Four
things differ from your CI:

- Each job gets a checkout, a home and a temporary directory of its own on
  this one machine, where your CI gives it a machine.
- Jobs run one after another, where your CI runs them on separate machines at
  once.
- Starting Smithers build takes a few seconds, once per run.
- A step whose result can be reused runs under a recording of the files it
  reads. A step that has to run and reads tens of thousands of files costs
  about a sixth more than in your CI; a step that is reused costs none of it.
  A step that reaches the network is never reused, and after its first run it
  is not recorded.

So the first run of a short CI can take longer than the baseline. The runs
after it reuse every result whose inputs did not change. When a replay comes
out slower than your CI and the start is more than a twentieth of your CI's
time for a commit,
[the report says so](../getting-started/quickstart.md#what-it-prints).

## Fast mode

Fast replay starts with the same targets as normal mode. It skips targets
the model considers unlikely to fail. The replay compares those predictions
with actual results and counts missed failures.

A target fast mode skips is reported as skipped, with the reason
`predicted-safe`. It is never reported as passed and never written to the
cache, so a later run cannot mistake it for a result.

### How a target gets its score

The method follows Machalica, Samylkin, Porth and Chandra, "Predictive Test
Selection" ([arXiv:1810.05286](https://arxiv.org/abs/1810.05286)), sections III
and IV.

One **entry** is one change and one target the dependency graph selects for it.
The model reads these features of each entry:

- the extensions of the changed files;
- how many times those files changed in the last 3, 14 and 56 days;
- the target's failure rate over the last 7, 14, 28 and 56 days;
- the project the target belongs to;
- the number of tests in the target;
- the shortest dependency-graph distance from a changed file to the target.

For each entry the model returns a score from 0 to 1: the chance the target
fails on that change.

Two settings turn scores into a selection. A target runs when its score is at
least the **score cutoff**, or when it is among the **count cutoff**
highest-scoring targets of its change. Every other target is skipped.

### How fast mode is measured

The replay runs normal mode on the same commits, so every entry has a known
outcome. An entry counts as failed only when every attempt failed. An entry whose
attempts disagreed is flaky, and a flaky entry is never counted as a failure.

The report gives the paper's three metrics:

| Metric         | Meaning                                                                        |
| -------------- | ------------------------------------------------------------------------------ |
| Test recall    | Of all failures, the share whose target fast mode ran.                         |
| Change recall  | Of all changes with a failure, the share where fast mode ran a failing target. |
| Selection rate | Targets fast mode ran, divided by the targets the dependency graph selected.   |

It also gives the counts behind them: entries, targets selected, failures, and
changes with a failure. When no entry failed, the report gives no recall, since
recall is defined only over a set with at least one failure. Read a recall with
its count: a recall measured over a few failures says little.

Under the three metrics the report says how many questions the model answered
and how long that took. A fast-mode run waits for the model before it starts,
so that time is in fast mode's times. Then it lists every target fast mode
skipped, with its commit and the reason its score carries. See
[What the model costs](../fast-mode.md#what-the-model-costs).

Every failure fast mode missed is also a mismatch in the report, and a mismatch
makes the command exit with code 1.

## See also

- [How it works](how-it-works.md)
- [Command reference](../reference/cli.md)
