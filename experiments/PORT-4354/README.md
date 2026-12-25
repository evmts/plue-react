# What runs again?

You changed one step of a run that took an hour. Before you press run, which
steps will happen again, for how long, and what will they do outside the
workspace a second time?

This experiment answers that from the run's own log. Pick a step and every other
step says **Runs again**, **Might run**, **Reused** or **Not reached**, and why.
It is one HTML file with no dependencies and no network.

```sh
node --no-warnings demo.mjs out/demo.html   # the flow the prototype draws
node build.mjs out/page.html                # empty; open a log in it
smthrs runs logs <run> --format jsonl > run.jsonl
```

Open two or more runs of the same flow together. One run cannot show whether
your host reuses results, so with one run the page says "might".

## Why

`docs/flow-builder/mockups/source` shows an edit to one step costing 4.9 seconds
and $0.02, with eight cache hits. The engine does not work that way.
D-044 and D-060 in `docs/flow-builder/decisions.md` already found that plan keys
do not predict what runs, and left an honest preview blocked. Running the
prototype's own flow on the real engine gives:

| After changing `repository/jev-semantic-check` | Steps that run | Time | Cost |
|---|--:|--:|--:|
| What the prototype shows | 3 | 4.9 s | $0.02 |
| What the engine ran, on a host that shares results | 7 | 57m 42s | $10.47 |
| The same, when the approval really asks a person | 8 | 1h 1m | $10.47 |
| What the engine ran, on a host set up the default way | all 10 | 1h 1m | $10.47 |

The steps were counted on the engine, the approval in a small flow of its own.
The times and prices are the prototype's figures added up, not measurements.
Retrying from the step **without** changing it does run three steps, and the page
has a button for that question.

## The rules

- Only a sealed step whose result was saved can be reused by a new run.
- A saved result is looked up by the values the step read. If the step before it
  runs again and gives the same answer, the result still holds.
- Work that changes files, acts outside, or asks a person always runs again.
- Whether the host reuses results at all is read from the log, never assumed.
- When the log cannot settle something, the answer is "might".

## Results

**Right steps.** 120 generated flows with decisions, handlers, broken steps and
stopped runs, on the published engine (1.0.0-rc.29), half on each kind of host.
1,709 steps, forecast from logs in the shape the command line prints.

| | Wrong, of all 1,709 | Wrong, of the 844 it was sure of |
|---|--:|--:|
| The prototype's rule: this step and everything after it | 791 | 409 |
| `PlanDiff` | 791 | not counted |
| Saying "everything runs again" | 486 | 93 |
| This forecast, reading "might" as "runs" | 393 | 0 |

The forecast said "might" for the other 865 steps, and 472 of those ran. So it was
never wrong when it was sure, but it was sure only half the time. Against the plain
sentence "everything runs again" the gain is small: 234 wrong against 307 on a host
that shares results, and 159 against 179 on the default one. Counts move by a step
or two between runs of the same seed, because a stopped run is cut off by the clock.

**Time.** 30 flows whose steps really take time, forecast from six earlier runs,
on seeds not used while writing it.

| | Typical error |
|---|--:|
| Adding up the changed step and everything after it, as the prototype does | 63% |
| This forecast | 22% |

The range is meant to hold the real time in 8 runs out of 10. It held it in 22
of 30.

**Speed.** Median milliseconds in headless Chromium on a shared 4-core cloud
machine, 3 rounds, turn about. *Improved* is the same drawing library with this
forecast, a faster layout and only the visible steps mounted.

| Steps | | Original | Improved | This page |
|--:|---|--:|--:|--:|
| 14 | Open | 88 | 59 | 27 |
| | Pick a step | 30 | 19 | 21 |
| 500 | Open | 2,130 | 367 | 34 |
| | Pick a step | 498 | 41 | 36 |
| | Pick, zoomed in | | 21 | 34 |
| 2,000 | Open | 35,454 | 1,667 | 46 |
| | Pick a step | 2,012 | 162 | 73 |
| | Pick, zoomed in | | 23 | 66 |
| 10,000 | Open | over 60 s | 6,916 | 86 |
| | Pick a step | | 652 | 128 |
| | Pick, zoomed in | | 32 | 112 |

Zoomed in, the improved version answers a pick faster at every size from 500 up.
This page's figure also includes working out time and cost.

## Decision: experiment

Leave the prototype as it is. It is a design record and says so.

The forecast is worth trying in Smithers Flows, next to its Cache and Debug
views. The drawing code is not the reason: up to the 2,000 steps the Cache view
accepts, the current stack answers a pick fast enough once it is given the forecast
and a faster layout.

Record 50 real pairs of "changed a step, ran it again" and compare. Go ahead only if:

- no step that ran was shown as Reused or Not reached. One is enough to stop.
- every step shown as Runs again did run.
- at most 40% of steps say "might". Here it is 51%.
- reading "might" as "runs", it makes at most half the mistakes of "everything runs
  again". Here it makes 81% of them.
- time is shown only if its range holds in 70% of the pairs, and only if decision
  0009, which shows no estimated time, is changed first. Otherwise ship the steps
  without it.

The generated flows miss the third and fourth marks, so this is not ready to ship.

Stop if the hosts people use still share no results between runs. Then every
answer is "all of it", which needs a sentence and not a page.

## Limits

- It covers a changed step, not one added, removed or moved.
- It assumes no step fails that did not fail before, and that the edit is new.
- Results that expire, files changed on disk since the run, races and child runs
  are not covered. A race or a child run is refused by name.
- The reader follows the log format in the source. It has not been given a log the
  command line itself wrote.
- A log holds no prices the reader understands, so cost reads "Unknown". Only the
  prototype's own data shows one.
- A log does not say which values a step reads. Without the compiled plan the
  answer is wider. The plan is checked against the log by shape only.
- A host whose declared environment changed between two runs looks like one that
  does not share results.
- The engine check uses generated flows, an in-memory store and steps that change
  no files. No real production log was available.

## Check it

```sh
npm test
```

needs Playwright; set `PLAYWRIGHT_FROM` to a directory it can be loaded from. To
judge the forecast against the engine, install it somewhere else first:

```sh
mkdir /tmp/engine && cd /tmp/engine && npm init -y
npm install --ignore-scripts effect@4.2.2 @effect/platform-node@4.2.2 @effect/sql-sqlite-node@4.2.2 \
  @smthrs/{plan,flow,engine,engine-store,journal,kernel}@1.0.0-rc.29
cd -
export ORACLE=/tmp/engine
node --no-warnings test/prototype-check.mjs
SHARING=on  node --no-warnings test/engine-check.mjs 60 901
SHARING=off node --no-warnings test/engine-check.mjs 60 902
node --no-warnings bench/estimate.mjs 10 31   # and 32, 33
PROTOTYPE=<installed copy of mockups/source> node --no-warnings bench/render.mjs out 14,500,2000,10000 3
```
