# Estimation Operator Guide

Check scheduled starts even when no run exists. For running agents, compare work consumed with a prediction made at launch. Both features are opt-in. Neither installs a scheduler or sends notifications.

## Quick Start

Create a schedule file and run the monitor.

```sh
printf '[{"id":"audit","expectedAt":1,"graceMs":2}]' > schedule.json
smthrs runs estimates --schedule schedule.json --json
```

This returns `missed_unclaimed` with no job present. The external occurrence source supplies `expectedAt` (epoch ms), `graceMs`, and optional `claimedAt`, `startedAt`, `lastVerifiedAt`, `recoveryEvidence`. Recovery preserves the original `startStatus`.

## Directory Mode

```sh
smthrs runs estimates --directory DIR
```

Use an owner-only local directory created with `mkdir -m 700 estimates`. Substitute its path for `DIR`. The report lists running agents over their estimates first. The `elapsed` field uses milliseconds. A run without a terminal record appears as running. After a crash, confirm liveness independently.

## Unit Semantics

The estimation system tracks three units of resource consumption.

| Unit           | How it is measured                                                                             | Notes                                                                  |
| -------------- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `turns`        | Count of turn-opened events                                                                    | Each new turn increments the counter by one                            |
| `tokens`       | Sum of `usage.totalTokens` for model settlements, falling back to `inputTokens + outputTokens` | Unknown if any settlement lacks both measures or no usage was reported |
| `wall_seconds` | Seconds since the launch claim, including waits                                                | Stops at the terminal record                                           |

Each strategy reports an expected value and optimistic and pessimistic bounds. Consumption above the expected value counts as an overrun. Below that threshold, consumption above 80% of the high bound gives a warning. Missing measurements have unknown risk. Check `estimateStatus` to distinguish a pending estimate from a failed or unavailable one.

## Wrapping an Agent

```ts
import { type Agent, Estimate, SideQuestion } from "@smthrs/agent"
import * as Files from "@smthrs/cli/EstimateFiles"

function wrap(
  agent: Agent.Service,
  adapter: SideQuestion.Adapter,
  identity: Estimate.EstimateOptions["identity"],
  history: Estimate.EstimateOptions["history"],
  directory: string
) {
  const store = Files.make(directory)
  return {
    agent: Estimate.withEstimate(agent, {
      identity,
      adapter,
      history,
      store,
      version: "1",
      instruction: "Estimate remaining resource consumption for this task",
      timeoutMs: 30000,
      strategies: [{ name: "time", unit: "wall_seconds" }]
    }),
    store
  }
}
```

Call `store.drain?.()` at shutdown to flush pending writes. Remove the directory after stopping.

## Launch Identity

Supply a stable `(runId, launchId, attempt)` for each launch. Increment the attempt for a retry. Reusing a key skips duplicate estimation. The file store uses an exclusive claim across processes. An interruption after claiming can leave an unavailable estimate. The decorator never waits for the estimate to finish before returning the agent’s results.

## SideQuestion Adapter

Use `SideQuestion.modelStepAdapter(provider, modelId, countTokens, run)` with a host that executes a fresh, tool-free native `ModelRequest` in an isolated durable step. The host must return the actual provider and model from trusted response metadata. A requested model ID alone cannot establish which model ran.

Supply `Adapter.fork` only for a provider that can isolate an exact launch snapshot without parent writes. Otherwise the adapter uses the system text, supplied history and prompt. It keeps a head and tail excerpt only when the full snapshot plus output allowance exceeds the context window.

This wrapper targets `Agent.Service` with resolved `provider:modelId` seats. No provider is enabled automatically. Opaque CLI sessions, external jobs and shared conversation forks require separate host support. The wrapper cannot recover history the host does not supply.

## Privacy

Use only authorized, secret-free inputs. The private POSIX directory stores the original prompt, system text, history and actual side request in each immutable claim. Estimation sends that request to the selected provider. The CLI shows only the projection. Estimate and outcome records are separate and immutable. Progress records can change. Keep this directory out of version control and remove it when you no longer need replay.

## Eval

From `packages/smithers/agent/evals` run the backtest suite.

```sh
pnpm exec vitest run test/EstimateBacktest.test.ts --coverage.enabled=false --maxWorkers 1
```

### Local backtest

Run variants on the same held-out launch inputs. Predictors receive a frozen copy without the launch key or outcome. Keep prediction local unless you have explicit permission to send replay data. The example uses a constant 45-second predictor and a 120-second budget.

```ts
import * as Files from "@smthrs/cli/EstimateFiles"
import * as EstimateBacktest from "@smthrs/evals/EstimateBacktest"
import { Effect } from "effect"

const rows = Files.readAll("./estimates")
const inputs = rows.map((row) => row.claim)
const outcomes = rows.flatMap((row) => row.outcome ? [row.outcome] : [])

if (inputs.length === 0) {
  console.log("No inputs found, skipping eval")
  process.exit(0)
}

const firstInput = inputs[0]
if (!firstInput) {
  console.log("No valid input")
  process.exit(0)
}

const report = await Effect.runPromise(
  EstimateBacktest.run(inputs, outcomes, [{
    name: "constant",
    prompt: "offline",
    provider: firstInput.context.provider,
    modelId: "constant-v1",
    unit: "wall_seconds",
    budget: 120,
    predict: () => Effect.succeed(45)
  }])
)

console.log(report.variants)
```

### Understanding the Report

Each variant produces a per-unit report with these fields.

- **eligible** is the number of input-outcome pairs where the outcome has a measured actual value for the requested unit and status is `completed`.
- **coverage** is the fraction of eligible cases that received a valid numeric prediction.
- **mae** is the mean absolute error across cases with both a prediction and an actual value.
- **failed** counts predictions that errored, returned null or undefined (`no_prediction`), had a provider mismatch (`provider_mismatch`), or returned an invalid number (`invalid_prediction`). The `failures` array contains the key and error code for each.
- **censored** counts missing outcomes and running, stopped or failed runs.
- **tp/fp/tn/fn** count true positives, false positives, true negatives and false negatives. A positive means a value strictly above the variant’s budget. This threshold is used for scoring only.

## Migration

Existing agents need no migration. Opt out by removing the `withEstimate` wrapper. Permission errors surface if the estimate directory is inaccessible or has incorrect ownership.
