# PORT-4403: change a flow while its runs are in flight

**Unmet job.** A developer who writes durable flows cannot ship a change to one while its runs are waiting. A run that
wakes under a new plan ends with `plan_changed`. Whatever it paid for, and whoever approved it, is lost. Nothing says
beforehand which runs a deploy will end.

**Result.** With `Upgrade.layer` in place of `Interpreter.layerWithImplementations`, the same run, under the same id,
finishes on the new build. Steps that are the same effect stand, changed ones run, and an approval link that was
already sent still works. A step that would repeat something that cannot be undone parks the run for the author.
`Upgrade.preview` says all of this before the deploy and writes nothing.

**Decision: EXPERIMENT.** See the threshold below.

## The job, from the code

- `flow/docs/concepts/bodies-and-plans.md`, `engine-store/docs/troubleshooting.md`: a changed plan ends the run. The
  advice is to let runs settle before a deploy. `retryFrom` refuses a changed plan too. The engine's `ActionKey.ts`:
  "Version changes belong to newly planned executions, not upgrades of existing runs."
- `apps/mvp` decision 0150 wanted a better sample step. It shipped a second action, a second flow and a second
  execution id, and froze the first version (`worker/flows/DatabaseLoadPlan.ts`). Decisions 0134 and 0136 record runs
  that deploys ended. `.smithers/flows/coding/outside-stack.md` says "Drain admissions before deploying".
- A new `implementationVersion` alone, with no change to the flow, ends every waiting run of it.

Runs that wait for people or timers are what this package is for, and they are the ones a deploy hits.

## Three designs

60 runs of one flow, a third parked at each of three approvals. v2 changes the last step and adds one in the middle
(`bench/bench.ts fleet`, real SQLite engine):

| A waiting run after the deploy | Finishes | On the change | Paid effects repeated | Reads repeated | Approvals asked again |
| --- | --- | --- | --- | --- | --- |
| Today: resume it | 0 / 60 | 0 / 60 | 0 | 0 | 0 |
| Today: start over | 60 / 60 | 60 / 60 | 120 | 120 | 120 |
| Best on the current stack: keep v1 beside v2 | 60 / 60 | 0 / 60 | 0 | 0 | 0 |
| Today, picked up by another host id | 60 / 60 | 60 / 60 | **60** | 120 | 0 |
| **This** | 60 / 60 | 60 / 60 | 0 | 0 | 0 |

- **Today.** The run ends. Starting over repeats the work and asks people again.
- **Best on the current stack.** Keep v1 registered beside v2. Nothing is lost, and no waiting run ever gets the
  change, so a fix never reaches the runs that need it. This is what `apps/mvp` does.
- **This.** Plan the new build over what the run recorded, and carry on.

"Today, another host" is a finding, not a strategy. The plan check is filed under the host id, so a run picked up by
a host with another id skips it and replays by address. That silently repeats effects or returns stale results. The
same build on another host repeats nothing. What repeats depends on where the edit lands: with the new step first
instead of in the middle, the same 60 runs repeated 60 reads and no effect.

## How it works

`src/History.ts` journals the one fact the engine does not keep, the identity of each step's input, or its declared
idempotency key, in the run's own journal. `src/Planner.ts` walks the new plan with the package's own interpreter over
the recorded results and executes nothing. A step that will run yields an unknown, and the walk goes on wherever the
result only passes through, so a conflict far behind the edit is found before anything happens. `src/Upgrade.ts`
decorates two exported ports, `FlowRuntime` and `Action.Implementations`. A step that stands is dispatched at the
address it was recorded under, so the engine replays it itself, and timers, attempt counts and tokens carry over.

| The new plan's step | Sealed | Compensable or irreversible |
| --- | --- | --- |
| Same input | stands | stands |
| New version, or a result that no longer decodes | runs again | stands, or holds if it does not decode |
| New input, and the old effect is unaccounted for | runs | **holds** |
| Started and never settled | resumes | resumes if unchanged, else **holds** |

A hold is answered with `decide: { "pay/Charge": "keep" | "run" | "drop" }`. `release` orders builds: a run moves to
higher ones only, and a rollback is the old body under a higher number.

Library catalog: "Make a durable workflow" (`@smthrs/flow`) and "Diff two versions" (`PlanDiff`). No entry carries a
run across a change, and `PlanDiff` compares plans, not a plan with what a run did.

## Measured

Node 22.24 (the repository asks for 26.15.1), effect 4.1.1, `@smthrs/*` 1.0.0-rc.29, base `e256d95933f7`.

Random flows, parked, then changed by one to three random edits: add, drop, swap, pair up, change an input, bump a
version. The oracle knows nothing of plans or keys. A finished run must return what a fresh run of the new program
returns and make exactly the calls the old run had not made, and a run may only be held where a write was replaced.

| The same 100 deploys | Finished | Held | Died | Repeated a write | Wrong |
| --- | --- | --- | --- | --- | --- |
| Published package | 13 | 0 | 87 | 0 | 87 |
| Published package, plan check out of the way | 100 | 0 | 0 | 26 | 44 |
| **This** | 90 | 10, 3 of them needlessly | 0 | 0 | 0 |

Over 400 deploys: 352 finished, 48 held of which 6 needlessly (1.5% of runs), none died, none wrong.

- **Cost to a run no deploy touches:** one more journal event per step, 8.7 to 9.8 at 120 steps (+12%), and 18% more
  journal bytes. CPU medians were 296 to 318 ms, 830 to 902 ms and 2,808 to 2,741 ms at 10, 40 and 120 steps. The
  ranges overlap and the machine was shared, so no claim about time.
- **Planning an upgrade:** 38, 102 and 290 ms of CPU for runs of 10, 40 and 120 finished steps.
- **Five mutants of the matcher** were each caught by the random oracle within 60 deploys: version left out of the key, input left out
  of the identity, one record standing for two steps, no hold, version ignored for sealed work. The first was a real
  defect of this prototype. A named test found it, and the random programs were extended until they found it too.

## Threshold

**SWITCH**, which means building this into `@smthrs/flow`, if all of these hold:

1. On the last 20 plan changes made to `.smithers/flows` and `apps/mvp`, replayed against runs parked at every step,
   at least 90% of runs upgrade with no decision from the author.
2. 10,000 random deploys, with races, children and process kills in the generator, repeat no effect.
3. The journal grows by at most 20% per step.

**STAY** if a single effect repeats without a decision, or if more than 5% of runs are held needlessly on real changes.

## Against it

- It relies on the engine's step key derivation. Every replay is checked against the engine's own attempt row and is
  copied where they disagree. A change to the derivation costs exactness, and would not be noticed for a step that was
  still open.
- Holds need a person, and a held run waits until someone resumes it. In a rolling deploy, an old build that wakes a
  moved run parks it the same way.
- 1.5% of random deploys were held needlessly. A race that moved always holds, even when nothing in it changed.
- A run that started before this was installed must wake once under its own build first.
- Two identical effects are interchangeable. A timer whose duration changed starts again.
- A build the interpreter refuses, for a missing implementation or a payload it cannot decode, still ends the run. The
  preview reports it.
- An effect in doubt after a crash ends the run with `irreversible_retry_requires_idempotency_key`, as it does today.

**Not measured:** Postgres, several hosts at once, wall time on an idle machine, real flows of this repository beyond
the shape of decision 0150, journal compaction (it could drop the bindings), Node 26.

## Run it

Put this directory in the repository, or in any tree whose `node_modules` holds the packages above.

```sh
EXPERIMENT_TMP=/some/dir npx vitest run --maxWorkers=1       # 29 tests
SEEDS=400 EXPERIMENT_TMP=/some/dir npx vitest run test/Random.test.ts
EXPERIMENT_TMP=/some/dir node --no-warnings bench/bench.ts   # or: fleet | overhead | plan
sh demo/demo.sh /some/empty/dir                              # one customer, one charge, two builds
```

Databases are left where they are written. Nothing here deletes them.
