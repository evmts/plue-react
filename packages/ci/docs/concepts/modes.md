---
title: "Choose a replay mode"
description: "Compare cached results with the baseline or measure what skipping checks would miss."
---

Start with `smithers-ci replay` in a trusted checkout. For each measured
commit, Smithers first runs the supported checks as a baseline, then runs
normal mode with caching. Both `--mode fast` and `--mode both` add a third
run to measure the checks a prediction would skip. They still run the
baseline and normal mode to find missed failures. Fast replay contacts
a model. Review [authentication and configuration](../reference/cli.md#environment)
before enabling it.

**Running live checks?** [`check --fast`](../predictive-ci.md)
changes the order of checks. Every required check still needs a result.

## Normal mode

Smithers selects checks for the change and looks for a passing result
with matching inputs. It runs the checks it cannot reuse. A failed
dependency can block later checks. Review the jobs and matrix variants
that [could not run](how-it-works.md#jobs-that-cannot-pass-here) before
comparing times.

### A first run

A replay normally warms the cache with the commit before the first measured
change. Use `--cold` to measure from an empty cache. Jobs can run concurrently
on the same machine. By default Smithers allows one job per four CPU cores,
rounded down with a minimum of one. Use `--jobs` to change the limit.
The generated plan can cap concurrency further.

An empty cache leaves little to reuse. Startup, planning and recording
file reads can cost more than rerunning short checks. Compare
[total times and recording overhead](../about/benchmarks.md) alongside
the hit count.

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
