# PORT-4411: a width limit that does not make work wait

`@smthrs/patterns` lets a developer declare a fan-out or a board that runs at
most N calls at a time. Today it does that by cutting the plan into batches. A
batch ends when its slowest member ends, so up to N - 1 seats sit empty while
one long agent run finishes, and on a board nothing reaches the second column
until every card has left the first.

This experiment runs three ways of holding the same limit side by side, on the
same members and the same engines:

| Arm | What it is | How the limit is held |
| --- | --- | --- |
| `today` | The published `Bounded.all` and `Kanban.make`, 1.0.0-rc.29 | One `Node.all` per batch, batches in sequence |
| `lanes`, `rolling` | The best found on the current stack (`src/topology.ts`) | Other edges between the same public nodes |
| `capacity` | A different approach (`src/capacity.ts`) | A number in the plan, enforced where each call is dispatched |

**Decision: EXPERIMENT.**

Played on five recorded runs of 45 agents at width 4, holding the limit at
dispatch shortens the schedule by 31% to 49% against today's batches. On a
three-column board built from the same recordings, the first finished card
arrives after 197 s instead of 10,420 s.

Speed alone is not the argument. `rolling` draws the same schedule out of
today's nodes for a few dozen members. What only `capacity` does is draw it
with a plan that grows no faster than the work, tried up to 5,000 members, and
let a killed run resume at a lower width, which every plan-shaped limit
refuses. No live agent was driven, so this is not yet a switch.

## The job

The end user is a developer who fans work out to agents: triage 45 issues, fix
45 bugs, check 62 packages. The provider or the machine allows only so many at
once. That developer wants four things together: the whole set done as early as
the limit allows, the first finished item early, a plan to read before the run,
and a run that survives a crash without paying for finished work again.

Today they choose. The declared forms are durable and reviewable, and they
batch. The Effect forms (`Bounded.run`) start the next member as soon as a seat
frees, and nothing about them is in a plan or a journal. `Burndown.round` rolls
too, but its plan is one opaque dispatch node. No form gives all four.

This is not a corner of the package: 17 of the flows in
`packages/smithers/agent/examples/use-cases` use `Bounded.all`, and the
migration guide sends `<Parallel maxConcurrency>` to it.

## What was built

```ts
import { within, layer } from "./src/capacity.ts"

// The plan holds the real dependencies and one number.
const body = () => within({ calls: 4 }, Node.all({ a: Fix.call(a), b: Fix.call(b), /* ... */ }))

// In place of Interpreter.layer(Sweep):
const wired = layer(Sweep)

// The provider is throttling today. Same plan, same recorded run, fewer seats:
const throttled = layer(Sweep, { atMost: { calls: 2 } })
```

- `within` puts one ordinary action node, `capacity/open`, before a subtree.
  Its payload is the limit, so a reviewer reads the limit in the plan.
- `layer` reads the graph a run is about to walk, finds the calls under each
  `capacity/open`, and holds each one at its dispatch until
  `Scheduling.make(...).admit` lets it through. That is the admission policy
  `@smthrs/plan` already ships and `PlanScheduler` already uses. The
  interpreter does not use it today.
- The wait happens before the member's own durable action, so attempts, keys
  and journal rows are the member's own, unchanged.
- `src/board.ts` declares a board with the options, call payloads and settled
  record of `Kanban.make`, where each card moves on its own. Cards that have
  started go before cards that have not.
- `src/forecast.ts` plays a built plan forward with known durations. It is the
  measuring instrument for the tables marked "played".

## Results

Every member is a deterministic stand-in that sleeps. No model was called.
Durations marked "recorded" were already in this repository and are listed with
their sources in `bench/recorded.json`. One recorded second is run as one
millisecond, which makes the engine's own cost look a thousand times larger
than it would beside real agents.

The three-column board is this experiment's own composition: three recorded
runs of the same 45 benchmark instances (r95, r90n, r97) stand for its build,
review and verify columns. The repository has no recording of a real board.

The machine was shared: 12 workers on 4 cores. Timed rows were taken under a
lock, with the arms interleaved in every round.

### Timed on the durable SQLite engine

Seconds until the whole run settled: median (lowest–highest).

| Input | Rounds | today | lanes | rolling | capacity |
| --- | ---: | ---: | ---: | ---: | ---: |
| 45 agent runs (recorded, r95), width 4 | 5 | 9.17 (8.68–9.58) | 6.03 (6.01–8.51) | 9.96 (8.77–10.90) | 4.76 (4.48–5.01) |
| 45 cards × 3 columns (recorded), width 4 | 5 | 21.16 (18.27–23.57) | 11.81 (11.21–15.54) | 17.41 (14.54–22.11) | 12.99 (10.39–14.51) |
| 310 CI targets (recorded ÷ 20), width 5 | 3 | 33.87 (33.79–34.61) | 35.00 (34.07–35.98) | not run | 14.09 (13.72–15.25) |
| 32 equal calls, width 4 (control) | 5 | 1.80 (1.52–2.26) | 2.05 (1.68–2.44) | 5.03 (3.04–6.42) | 1.42 (1.24–1.78) |
| 4 agent runs, width 4 (control) | 5 | 0.32 (0.24–0.34) | 0.40 (0.29–0.53) | 0.31 (0.24–0.35) | 0.28 (0.24–0.38) |
| 64 empty calls, width 4 | 3 | 1.08 (0.82–1.24) | 1.66 (1.36–2.17) | 9.31 (7.84–10.71) | 0.83 (0.74–1.29) |
| 256 empty calls, width 4 | 3 | 3.83 (3.58–5.11) | 6.62 (5.47–6.89) | not run | 3.22 (3.11–3.59) |

Seconds until the first item had been through everything:

| Input | today | lanes | rolling | capacity |
| --- | ---: | ---: | ---: | ---: |
| 45 agent runs (recorded, r95), width 4 | 0.88 (0.48–1.02) | 1.15 (1.09–3.17) | 4.52 (3.88–5.51) | 0.61 (0.45–0.89) |
| 45 cards × 3 columns (recorded), width 4 | 17.70 (15.01–19.30) | 3.71 (3.09–6.60) | 8.02 (6.54–11.28) | 4.80 (2.97–6.66) |

Time `capacity` saved against each other arm, paired inside a round. A negative
number is time lost.

| Input | against today | against lanes | against rolling |
| --- | ---: | ---: | ---: |
| 45 agent runs (recorded, r95), width 4 | 48% (45% to 50%) | 25% (17% to 44%) | 55% (47% to 56%) |
| 45 cards × 3 columns (recorded), width 4 | 39% (36% to 43%) | 7% (-10% to 11%) | 28% (22% to 35%) |
| 310 CI targets (recorded ÷ 20), width 5 | 58% (56% to 60%) | 60% (56% to 61%) | not run |
| 32 equal calls, width 4 (control) | 21% (8% to 26%) | 27% (17% to 31%) | 72% (54% to 75%) |
| 4 agent runs, width 4 (control) | 16% (-59% to 24%) | 22% (-33% to 47%) | 6% (-49% to 16%) |
| 64 empty calls, width 4 | 10% (-4% to 23%) | 56% (6% to 62%) | 91% (88% to 91%) |
| 256 empty calls, width 4 | 16% (13% to 30%) | 48% (43% to 51%) | not run |

How to read this:

- **Recorded inputs.** The timed saving against today agrees with the played
  one below: about half on the agent runs, more on the CI targets.
- **Controls.** Equal calls have nothing to gain from scheduling (the played
  table says so), yet capacity still came out ahead. That part is engine cost:
  fewer plan nodes to record, at a compression that makes engine cost large. It
  should not be expected beside calls that take minutes. The four-member
  control is noise around zero.
- **`lanes` on the board** is not distinguishable from capacity here. Its
  median is lower, the paired median favours capacity, and the sign changes
  between rounds.
- **`rolling`** draws the best schedule and then loses it here to the size of
  its plan. Beside real agents the same few seconds should not matter at 45
  members.

### Played on the real plans, without engine cost

Seconds (milliseconds in the last three rows). "Floor" is what no schedule can
beat.

| Input | Width | Floor | today | lanes | rolling | capacity |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 45 agent runs (r95) | 4 | 3,831 | 7,818 | 4,766 | 3,995 | 3,995 |
| 45 agent runs (r95) | 8 | 1,916 | 5,171 | 2,645 | 2,349 | 2,349 |
| 45 agent runs (r97) | 4 | 1,393 | 2,700 | 1,473 | 1,604 | 1,604 |
| 45 cards × 3 columns | 4 | 6,578 | 13,070 | 7,520 | 7,188 | 7,188 |
| 45 cards × 3 columns | 8 | 3,289 | 8,612 | 4,540 | 4,348 | 4,348 |
| 310 CI targets | 5 | 199 | 571 | 558 | 225 | 225 |
| 310 CI targets | 8 | 124 | 433 | 166 | 155 | 155 |
| 64 CI test suites | 4 | 2,532 | 6,540 | 4,671 | 3,773 | 3,773 |
| every 4th call slow (built to hurt lanes) | 4 | 1,040 | 3,200 | 3,200 | 1,240 | 1,240 |
| longest call last (built to hurt capacity) | 4 | 400 | 700 | 700 | 700 | 700 |
| equal calls (control) | 4 | 800 | 800 | 800 | 800 | 800 |

Capacity and `rolling` make the same schedule. `lanes` depends on the deal:
close behind on most rows, ahead on r97, and no better than today when slow
members repeat at the lane width, which is what 62 packages of five targets
each do at width 5.

The order members are declared in is luck, so each recorded run was also
shuffled 400 times at widths 2, 4 and 8. Capacity was never slower than today;
the median saving was 25% to 34% at width 2, 42% to 51% at width 4 and 49% to
58% at width 8. On 3,000 random boards it was never slower either.

### Today at its strongest

`Bounded.all` ranks members by priority. A caller who knows how long each will
take can put long beside long, which is the best case for batches.

| Order given to both | Capacity saves, width 4 | Capacity saves, width 8 |
| --- | ---: | ---: |
| As declared | 41% (31% to 49%) | 50% (32% to 55%) |
| Longest first, by the other four runs' times | 39% (38% to 53%) | 48% (44% to 59%) |
| Longest first, by the true times | 17% (10% to 22%) | 31% (18% to 38%) |

Knowing roughly does not help batches, because one wrong guess per batch is
enough to stall it. Knowing exactly closes much of the gap, though not all of
it, and nobody has the exact times before the run.

### Killed and resumed

A 12-card, 3-column board at width 4 (35 calls, one card rejected) is killed
with SIGKILL and finished by a new process on the same SQLite file. A ledger
outside the engine counts what really ran.

| Arm | Resumed at width 4 | Finished calls repeated | Resumed at width 2 | Control: memory engine, repeated |
| --- | ---: | ---: | ---: | ---: |
| `today` | 3 of 3 | 1, 1, 1 of 6, 17, 26 | refused `plan_changed`, 2 of 2 | 17 of 17 |
| `lanes` | 3 of 3 | 1, 0, 3 of 6, 17, 26 | refused `plan_changed`, 2 of 2 | 17 of 17 |
| `rolling` | 3 of 3 | 1, 0, 1 of 6, 17, 26 | refused `plan_changed`, 2 of 2 | 17 of 17 |
| `capacity` | 3 of 3 | 1, 1, 1 of 6, 17, 26 | settled 2 of 2, at most 2 at once, 1, 1 repeated | 17 of 17 |

A finished call can repeat when the process dies after the call returned and
before its row is committed. It happens under every arm. At another width the
first three arms draw another plan, and the engine answers "The rebuilt plan
differs from the recorded plan; start a new execution". A new execution knows
nothing of the calls already paid for. Capacity keeps its plan and takes the
lower width from the host. Raising the declared limit still changes the plan,
as it does today.

### Size

| Arm | Members | Width | Plan nodes | Run on the memory engine |
| --- | ---: | ---: | ---: | ---: |
| `today` | 1,996 | 4 | 3,995 | settled 1,996 |
| `today` | 2,000 | 4 | refused | `graph_too_deep` |
| `today` | 998 | 2 | 2,997 | settled 998 |
| `today` | 1,000 | 2 | refused | `graph_too_deep` |
| `lanes` | 1,000 | 4 | 4,007 | settled 1,000 |
| `lanes` | 2,000 | 4 | refused | `graph_too_deep` |
| `capacity` | 2,000 | 4 | 2,004 | settled 2,000 |
| `capacity` | 5,000 | 4 | 5,004 | settled 5,000 |
| `rolling` | 100 | 4 | 5,339 | settled 100 |
| `rolling` | 200 | 4 | 20,689 | settled 200 |
| `rolling` | 400 | 4 | 81,389 | settled 400 |

Batches and lanes are chains, and the graph builder refuses a chain past a
depth of 1,000, so today's limit is roughly 500 batches. `rolling` stays
shallow enough here but its plan grows with the square of the count: at 400
members it is already 81,389 nodes.

### Engine cost per call

1,000 empty calls at width 4 on the memory engine, so all of the time is the
engine's:

| Arm | Rounds | Run, ms: median (lowest–highest) |
| --- | ---: | ---: |
| `today` | 7 | 484 (472–598) |
| `lanes` | 7 | 603 (568–643) |
| `capacity` | 7 | 462 (440–517) |

Capacity's time over today's, paired inside a round: 0.97 (0.74 to 1.02).
Holding calls at dispatch costs nothing visible here, and building the smaller
plan is not counted. A single earlier pair, run outside the lock on an earlier
version of `src/capacity.ts`, had capacity at 2,870 ms and today at 1,090 ms.
These rounds did not reproduce it.

### A negative result: forecasts

The same admission code can answer "how long will this take?" before a run. It
did not work on this data. Forecasting each recorded run from the other four,
the true finish time fell inside the 10th to 90th percentile 0 times in 10, and
the share of time saved 5 times in 10, where 8 were due. The playing itself is
exact given the durations (see the tests); durations recorded under another
harness or model are not good enough to predict from. Nothing here should be
offered to users as an estimate.

## Checks and controls

- `npm test`: 30 tests, all passing, and a clean type check. Random fan-outs,
  random nested plans and random boards must settle with the same record, and
  make the same calls, as today's package.
- The number of calls in flight is read from the members' own start and end
  events, by code that shares nothing with the pool.
- `play` must equal the arithmetic of each shape on 150 random inputs, and must
  give the order in which a real run ends its calls.
- 17 deliberate faults, applied one at a time (an extra seat, calls that slip
  past the bound, a seat never given back, ignored priority, a gate that opens
  early, a forecast that skips dependencies, and so on), were each caught by a
  named test. `results/results.json` lists which.
- Equal calls and a fan-out no wider than the limit are in the tables as
  controls. Scheduling has nothing to win there, so whatever they show is
  engine cost or noise, and the timed rows should be read with that in mind.
- The memory engine is the control for the crash trial: with nothing durable,
  all finished calls repeat, and the ledger shows it.

## Where it does not hold

- **Against the documented design.** `BoundedMake.ts` says the plan carries the
  limit "as dependency edges rather than as a note a scheduler has to honour".
  Capacity is exactly such a note. A run wired without the layer is refused
  before its first call, but the guarantee moves from the plan's shape to the
  engine.
- **FLOW-2 holds:** `within` returns an ordinary node, the graph is the one
  `Graph.build` builds, and the policy is `@smthrs/plan`'s. **DUR-2 is the
  harder rule:** the pool is a waiting list, and libraries do not write queues.
  It holds no work and dies with the run, but its home is the interpreter in
  `@smthrs/flow`, not this package. The decorated services in `layer` stand in
  for that change so that no package had to be edited.
- A limit inside a limit, and a `.child()` run inside a limit, are refused.
  `Bounded.all` accepts both.
- The limit counts calls, not members. A member of several calls gives its seat
  up between them. Finish-first order kept a board at no more open cards than
  seats in every trial, but that is an order, not a guarantee.
- One process holds the pool. Two hosts would each have their own.
- `lanes` is sometimes faster than `capacity`: it had the luckier deal in 6% to
  14% of the shuffled orders, depending on run and width.
- Some boards want the barrier. If a column must see every card at once, such
  as a merge that needs all the builds, `Kanban.make` is right as it is.
- `onComplete`, `until` and repeated passes of `Kanban` were not built.
- All timing is on stand-ins. Not measured: real providers, token-rate limits,
  contention between agents at a higher width, PostgreSQL, Bun, Cloudflare.

## Decision and threshold

**EXPERIMENT.**

The saving over today held on every recorded input, and 6,000 shuffled orders
and 3,000 random boards turned up no case where capacity's schedule was slower
than today's. Three things keep it from being a SWITCH:

- No live agent was driven.
- The guarantee moves from the plan into the engine, against the documented
  design.
- Speed alone does not need a new approach. For a few dozen members `rolling`
  draws the same schedule with today's nodes, and `lanes` usually gets most of
  it.

What only capacity gives is that schedule from a plan that grows no faster than
the work, a plan that stays the same when the width drops, and a second limit
on some of the calls (`agents`) inside the first.

Switch `Bounded.all` and `Kanban.make` to capacity in the interpreter when all
of these hold on 20 consecutive real runs of at least 20 members each:

1. the median run finishes at least 25% sooner than its own recorded durations
   played through today's batches;
2. no run's journal shows more calls in flight than the declared limit;
3. no run repeats a finished call that today's form would have replayed;
4. engine time per call stays within 10% of today's on the same store.

Stay with batches if the median saving is under 10%, or if any run breaks the
second or third condition. In between, `lanes` is the drop-in worth shipping as
an option: it needs no engine change and its schedule is never slower than
batches. Its cost is that a lower-ranked member can start before a
higher-ranked one in a slower lane.

## Running it

Tested with Node 26.15.1 only. From this directory:

```sh
npm install --ignore-scripts
npm test
npm run check
node demo.ts                 # today and capacity, drawn as they ran
```

The benchmark, writing raw rows to `$RAW`:

```sh
for round in 0 1 2 3 4; do
  for input in agents board equal small; do
    node bench/measure.ts $input $round $SCRATCH $RAW/timed.jsonl
  done
done
for round in 0 1 2; do
  node bench/measure.ts empty64 $round $SCRATCH $RAW/timed.jsonl
  node bench/measure.ts empty256 $round $SCRATCH $RAW/timed.jsonl today lanes capacity
  node bench/measure.ts targets $round $SCRATCH $RAW/timed.jsonl today lanes capacity
done
node bench/crash.ts $SCRATCH $RAW/crash.jsonl
node bench/scale.ts capacity 5000 4 memory $SCRATCH $RAW/scale.jsonl   # and the other rows
node bench/scale.ts capacity 1000 4 memory $SCRATCH $RAW/cost.jsonl    # each arm in turn, 7 rounds
for part in fixed shuffled ranked hunt forecasts; do node bench/sweep.ts $part $RAW/sweep-$part.json; done
echo '[]' > $RAW/mutants.json   # the deliberate faults came from a script that is not in this patch
node bench/summarize.ts $RAW results/results.json
```

Everything in the tables is in `results/results.json`.
