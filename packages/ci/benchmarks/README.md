# Predictive CI benchmark inputs

The December 15, 2026 snapshot includes **18 repositories, 2,100 pinned commits and 33,496 GitHub Actions job records**. The compressed files contain public job metadata and change paths. They contain no checkout, build output or log text. Replay needs no GitHub credentials. See [benchmark instructions](../docs/predictive-benchmark.md).

To run a real check from these projects in a fresh Cloudflare Sandbox, see the [Incur and Viem replay diagnostics](wevm/README.md). Those runs measure individual checks separately from this historical sample.

The [savings forecast pilot](savings-forecast/README.md) asks whether test reuse on an unseen repository can be predicted from these 18.

## What is in the sample?

Each link opens the original workflow. TS is GitHub's share of language bytes at collection time. Generated code, fixtures and other languages can change that share considerably. Empty counts runs without a timed pass or failure. Jobs counts all timed passes and failures. Red counts runs with at least one such failure, including existing failures. Typical jobs, span and worker minutes are separate medians over nonempty runs. Span measures first job start to last completion, including gaps between jobs. Worker minutes sum job durations, so concurrent jobs count separately.

| Workflow                                                                                 |      TS | Runs | Empty |  Jobs | Red | Typical jobs | Span (min) | Worker min |
| ---------------------------------------------------------------------------------------- | ------: | ---: | ----: | ----: | --: | -----------: | ---------: | ---------: |
| [smithersai/smithers](https://github.com/smithersai/smithers/actions/workflows/ci.yml)   |  82.90% |  120 |     0 | 4,101 | 120 |           34 |      100.4 |      860.0 |
| [Effect-TS/effect](https://github.com/Effect-TS/effect/actions/workflows/check.yml)      |  99.39% |  120 |     0 | 2,725 |  10 |           23 |        6.4 |       61.5 |
| [pingdotgg/t3code](https://github.com/pingdotgg/t3code/actions/workflows/ci.yml)         |  95.46% |  120 |     2 | 1,776 |   6 |           15 |        3.3 |       14.1 |
| [wevm/viem](https://github.com/wevm/viem/actions/workflows/pull-request.yml)             |  73.25% |  120 |    18 | 2,538 |  75 |         26.5 |       11.5 |      113.0 |
| [wevm/ox](https://github.com/wevm/ox/actions/workflows/pull-request.yml)                 |  90.37% |  120 |    10 | 1,042 |  28 |            9 |        8.1 |       19.4 |
| [wevm/incur](https://github.com/wevm/incur/actions/workflows/pull-request.yml)           |  35.37% |  120 |    11 |   543 |   4 |            5 |        4.3 |        9.5 |
| [wevm/wagmi](https://github.com/wevm/wagmi/actions/workflows/pull-request.yml)           |  98.95% |  120 |    56 |   867 |  43 |           15 |        4.8 |       39.7 |
| [evmts/tevm](https://github.com/evmts/tevm/actions/workflows/ci.yml)                     |  54.37% |  120 |     4 |   116 |  61 |            1 |       12.8 |       12.8 |
| [vitest-dev/vitest](https://github.com/vitest-dev/vitest/actions/workflows/ci.yml)       |  96.32% |  120 |     0 | 2,563 |  32 |           22 |       14.3 |      104.9 |
| [typeorm/typeorm](https://github.com/typeorm/typeorm/actions/workflows/tests.yml)        |  99.30% |  120 |     5 | 3,558 |   7 |           37 |       15.3 |      125.8 |
| [TanStack/router](https://github.com/TanStack/router/actions/workflows/pr.yml)           |  97.21% |  120 |     0 |   360 |   8 |            3 |       10.6 |       13.4 |
| [trpc/trpc](https://github.com/trpc/trpc/actions/workflows/main.yml)                     |  99.39% |  120 |     0 | 1,920 |  19 |           16 |        5.1 |       25.3 |
| [TanStack/query](https://github.com/TanStack/query/actions/workflows/pr.yml)             |  97.35% |  120 |     2 |   356 |  12 |            3 |        7.5 |       10.1 |
| [wevm/abitype](https://github.com/wevm/abitype/actions/workflows/pull-request.yml)       | 100.00% |   60 |     1 |   861 |  14 |           17 |        2.4 |       14.1 |
| [wevm/mppx](https://github.com/wevm/mppx/actions/workflows/pull-request.yml)             |  99.96% |  120 |     7 | 1,356 |  18 |           12 |        2.2 |       15.6 |
| [vitejs/vite](https://github.com/vitejs/vite/actions/workflows/ci.yml)                   |  84.98% |  120 |     3 | 1,022 |  48 |            9 |        5.0 |       18.4 |
| [aomi-labs/aomi](https://github.com/aomi-labs/aomi/actions/workflows/ci.yml)             |  89.83% |  120 |     0 | 1,237 |  24 |           11 |        8.9 |       29.6 |
| [microsoft/TypeScript](https://github.com/microsoft/TypeScript/actions/workflows/ci.yml) |  15.40% |  120 |     8 | 3,294 |  16 |           29 |       29.9 |      314.6 |

Use these numbers to choose workloads. They do not measure predictor savings. In particular, a single-job workflow like Tevm gives no opportunity to reorder jobs. The Smithers sample is unusually red. A change from a pass to a failure in a different pull request is a proxy, even when both runs used the same job name. Attribution requires a clean paired execution and confirmation that the change caused the failure.

## Selection and provenance

We screened public TypeScript projects, projects in [Awesome Smithers](https://github.com/smithersai/awesome-smithers/tree/26356fe8fe16c1413d03a6bc76c160a5add77506), the [production factories](../../../docs/architecture/ecosystem.md#public-production-factories), and Wevm repositories. Selection favors substantial test or check workflows, sustained activity, TypeScript content and widely used libraries. Incur and Tevm are mixed-language cases. Microsoft TypeScript is included for its compiler test workload despite its language breakdown. Aomi is a listed Smithers user. T3 Code is a separate public project from T3 Chat. Redux Toolkit was excluded because its matrix had identical job names, which made matching individual targets across commits ambiguous.

The sampling frame consists of the most recent completed runs in the selected workflow at collection, up to nine pages of 100, stopping after at least 120 eligible changes or the end of history. Across 4,370 distinct workflow run IDs examined, we excluded 0 other event types, 1,485 outcomes other than success or failure, 105 reruns, 67 duplicate revisions and 613 older changes outside the window. We kept up to 120 distinct first-attempt revisions per repository for pushes, pull requests and merge groups. This conditions the sample on workflow completion. The benchmark cannot estimate abandonment, retry frequency or the cost of cancelled workflows.

- [predictive-repos.json](predictive-repos.json) pins each repository's default-branch revision at collection, workflow ID, chronological run IDs and SHA-256 of the **decompressed bytes**. Historical rows use each run's own head SHA. The manifest revision must never supply historical features for other commits.
- The original run is at `https://github.com/<owner>/<repo>/actions/runs/<runId>`. The GitHub API returned job metadata from `repos/<owner>/<repo>/actions/runs/<runId>/attempts/1/jobs`. We checked the job count and the run ID, attempt and SHA of every job before projection. Invalid or skipped jobs remain in the archive. The replay records exclusions. GitHub can expire run data, so the checked-in archive is the reproducible input.
- File lists describe the head commit against its first parent from the GitHub commits API. They can differ from a full pull-request diff. We withheld file features for 72 changes at the 100-file response limit and 0 unavailable commit lookups, instead of treating a partial list as complete. No job output, author, branch name or source patch is needed.
- The corpus test validates the hashes, schema, repository, workflow, unique revisions, chronological ordering and job conservation. When updating a cohort, update its manifest and archives together. Give a new cohort a separate baseline. Preserve the full holdout for evaluation and keep tuning on the smaller development slice.

## Which runs enter the simulation?

The table describes **raw collection**, before scheduling exclusions. The frozen Smithers roster uses the eight non-matrix jobs listed in `ciJobs`. Its package and graph matrices frequently cancel unfinished siblings. Other projects use all timed jobs. A cancellation, timeout, outage or incomplete job within the measured roster removes the entire run from both schedules. The report accounts for jobs outside the Smithers roster as skipped. Coverage of the eight Smithers jobs does not imply coverage of the whole workflow.

For each project, `developmentRunCount` is the position of the first held-out revision after those exclusions, expressed as the number of raw pins before it. The corpus test recomputes this boundary. Update it alongside the archives when refreshing the cohort. A custom holdout split defines a different experiment.

## Compare cutoff calibration locally

Run `node packages/ci/benchmarks/cutoffs.mjs` from the repository root with Node 24 and workspace dependencies installed. Each synthetic input has 24 runs of 34 jobs, the Smithers median job count in the December 15, 2026 table above. The mixed case exercises the cutoff sweeps. The all-passing control skips them. Each case includes one untimed warmup and seven timed calls to `freezePolicyCutoffs`. Assertions outside the timer check repeatability within one revision.

The recall goals share one sweep. A candidate that misses too many optional failures cannot meet the next goal. Survivors still count every selected check in rank order. The weekly and Facebook bars use binary search because lowering the score threshold at a fixed top-K can only add checks. These timings cover calibration alone. Measure training, planning and the complete run separately.

To isolate this change, compare against `5c41400496bd` from the repository root. To include the earlier removal of per-candidate sorting, substitute `d80d796d97e8` in the command below. This uses the same benchmark, dependencies and rules for both implementations. It prints medians in milliseconds only after checking that both return identical frozen policies.

```sh
(
  set -eu
  scratch=$(mktemp -d packages/ci/benchmarks/cutoffs.XXXXXX)
  mkdir -p "$scratch/src/predictive" "$scratch/benchmarks"
  cp packages/ci/benchmarks/cutoffs.mjs "$scratch/benchmarks/"
  cp packages/ci/src/predictive/Rules.ts "$scratch/src/predictive/"
  git show 5c41400496bd:packages/ci/src/predictive/Cutoffs.ts > "$scratch/src/predictive/Cutoffs.ts"
  node "$scratch/benchmarks/cutoffs.mjs" > "$scratch/before"
  node packages/ci/benchmarks/cutoffs.mjs > "$scratch/after"
  node --input-type=module - "$scratch" <<'JS'
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
const read = (name) => readFileSync(process.argv[2] + "/" + name, "utf8").trim().split("\n").map((line) => JSON.parse(line))
const before = read("before")
const after = read("after")
const policies = (rows) => rows.map(({ scenario, expected }) => ({ scenario, expected }))
assert.deepEqual(policies(after), policies(before))
for (const [i, row] of after.entries()) console.log(row.scenario, before[i].medianMs, row.medianMs)
JS
  rm "$scratch/before" "$scratch/after" "$scratch/benchmarks/cutoffs.mjs" "$scratch/src/predictive/"*.ts
  rmdir "$scratch/benchmarks" "$scratch/src/predictive" "$scratch/src" "$scratch"
)
```
