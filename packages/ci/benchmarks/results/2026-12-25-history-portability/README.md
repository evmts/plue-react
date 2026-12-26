# Does predictive history survive a move between machines?

A short-lived CI runner starts with an empty predictive store. This replay
measures what that costs, and whether a copy of the store restores the order.
Measured December 25, 2026 on the [frozen corpus](../../README.md).

**Copying the observations and model reproduced every check order in this simulation.**
There were 565 held-out changes in 18 repositories. 90 changes, in 17 of those
repositories, had a newly failing check.

| Machine has                                  | Median to first new failure |   Mean | Same order as the original machine |
| -------------------------------------------- | --------------------------: | -----: | ---------------------------------: |
| Everything (one long-lived machine)          |                      110.5s | 351.5s |                         565 of 565 |
| Copied observations and model                |                      110.5s | 351.5s |                         565 of 565 |
| Copied model only                            |                      132.0s | 394.7s |                         141 of 565 |
| Copied observations only                     |                      150.5s | 348.8s |                         116 of 565 |
| Observations from the last 20 runs only      |                      154.5s | 377.3s |                          80 of 565 |
| Observations that stop 10 runs ago, no model |                      169.0s | 424.7s |                          93 of 565 |
| Nothing (a fresh machine)                    |                      205.0s | 614.4s |                          69 of 565 |
| No prediction (the usual order)              |                      235.0s | 481.2s |                          47 of 565 |

- Against the original machine, the fresh one found the failure later on 38
  changes, sooner on 11 and at the same time on 41.
- Its mean wait was 263s longer (95% interval 31s to 748s, resampling whole
  repositories). Five TypeScript changes account for much of the mean. Without
  that repository the fresh machine still takes 198.0s against 133.0s at the median, and
  458.7s against 371.9s on average.
- History does not help everywhere. In Vite and Wagmi the fresh machine had the
  shorter median. Several repositories showed no difference, including Tevm,
  whose workflow has one job.
- Retraining from observations alone matched the original model digest
  in all 18 repositories within the same run on one host.
- At the end of the replay, observations took 0.1 to 3.0 MB per repository
  and the model 0.1 to 1.0 MB, uncompressed.

## Method

[run.mjs](run.mjs) trains on the first 70% of each repository's runs and plans
the rest in order. Each machine is a separate store directory. The original
machine appends a run's results only after that run completed. Before every
change, the other stores are rewritten from the original's files, then each
machine plans with the function `smithers-ci check --predict` uses. The replay stops if
any plan omits a check or falls back to no order.

Time to first new failure is simulated on four workers from recorded durations.
A new failure passed the last time it ran. The usual order follows recorded
start times. Scoring, training, startup and copying time are all excluded.

```sh
cd packages/ci
node --import vibelang/register benchmarks/results/2026-12-25-history-portability/run.mjs /tmp/history-portability
```

Name a directory that does not exist. Compare its output with the saved
[report.json](report.json). A repeat on macOS arm64 with Node 26.15.1 matched
all recorded ordering and timing results. Three serialized model sizes differed
by 1, 4 and 19 bytes.

## Limits

- The scheduler was tuned on this corpus, so the size of the benefit is
  optimistic. The comparison between machines uses the same scheduler throughout.
- These are GitHub job records replayed as independent jobs. They have no
  dependencies, queues, caches or import graph. A live fresh machine also has
  import evidence, which could narrow the gap.
- No live CI runner restored a store in this test. Cache upload and download time was not
  measured.
- Every arm had one writer. Parallel runners that save the same store lose
  results, and nothing merges them today.
- A copy cut off inside a line reads safely at first. The next append joins that
  line, and the observations become unreadable. `predict status` then fails with
  `Malformed observation`, while live checks silently rank without them.

## When to go further

Copying files is enough for one writer. A built-in merge is worth building only
if a real matrix workflow loses enough results to matter. The 10-runs-old row
suggests what missing results can cost. Stop if a trial on live runners shows that a
restored store gives no earlier failures than a fresh one, or that the copy
takes longer than the time it saves. A merge would also need a decision on trust. Today
`predict train --data` refuses to install imported history for live ranking.
