# A merge queue that remembers what it has seen

An experiment beside `packages/smithers/flows/merge-queue`. Nothing in the package is changed.

## The people, and the job nobody does for them yet

The package has one consumer here, the host flow `.smithers/flows/merge-queue/flow.ts`. It is not on npm and not live:
the cut-over from VibeLang's `mq.py` waits for the gaps in `docs/cut-over.md` and for a shadow run. It is for the authors
of changes and the maintainers who press Merge. What they need is short:

> My change is good. Let it land soon, and never tell me I broke something I did not break.

The package proves a strong promise about the _target_: it only moves onto a tree whose every required check passed. It
promises nothing to the _person_, and two ordinary events show it, on its real kernel (`test/today.test.ts`) and its
real `Driver` and `CommandCi` (`test/real.test.ts`):

- **Somebody breaks the target past the queue.** Every waiting change is sent back, comes back unchanged because nothing
  is wrong with it, is sent back again and is rejected, although none of them touches what is broken.
- **One check fails for no reason.** The first result stands, so the author of a good change is told to repair it.

Neither is rare. In the records of `packages/ci`, 120 of 120 runs of this repository are red, and 136 of
565 changes replayed from 18 repositories failed or flaked.

## The idea

Today a verdict is about a tree: "run 17 was green on this list of revisions". Here it is about **the exact bytes a
check can read** (its command, declared inputs and toolchain), whichever change or run it came from. Three rules follow.
The first two are the whole of `src/evidence.ts`, and nothing reaches the target past them:

1. **Land** when every check that reads something new has passed on exactly those bytes. A check that reads nothing new
   carries over. A green target stays green; a red one never gets worse, and it does not stop everybody.
2. **A failure counts when it is seen twice** with no pass on the same bytes. One pass makes it a flake.
3. **Blame needs a comparison**: the check fails with the change and passes without it. If it fails without it too, the
   change waits, blameless.

People still decide. Only a change that a person approved can land, only with the edits they approved, and a repair needs
a new approval. An agent's approval is refused. Changes that wait for a person are checked on idle machines and stay put.

## Four queues

- **today**: the package as shipped, its real kernel over the behaviour of its `CommandCi`.
- **cached**: the same, with a caching runner such as this repository's `smithers-ci` as the check command. No code to
  write.
- **improved**, the best improvement on the current stack: the same kernel and Lean proofs, with the three rules behind
  the existing `Ci` service (`src/evidenceCi.ts`).
- **evidence**, the different approach: no runs and no trains. A pure planner (`src/queue.ts`) asks which check on which
  bytes is worth executing next, and lands whatever is proven, in any order that disturbs nobody.

## Method

**Simulation** (`sim/`): a virtual clock, one pool of 208 machines, and a ground truth of which trees really pass. Check
lengths, the dependency graph and the files of 119 real changes come from this repository's records (`data/build.mjs`):
104 check jobs, 408 machine minutes for a full run, the longest check 37 minutes. A file outside every project counts as
touching _every_ check, which is unfavourable to the new queues. Every queue gets the same changes, machines and luck,
and each execution costs 20 s of setup, except for `today`. Nine scenarios, five seeds, 60 changes each. The queues with
today's kernel are shown at the best of 4, 5 and 2 settings per scenario; `results/simulation.json` has them all. The
evidence queue has one setting, picked in earlier trial runs whose kept logs do not name their seeds: that it was not
tuned on these very days is **unverified**.

**Real processes** (`real/`): fourteen changes to a repository of ten packages with real test files. `today`, `cached`
and `improved` run the package's own `Driver`, the first two its own `CommandCi`; the evidence queue keeps its state in
plain files. `jj` was not available, so the package's `JjRepository` was **not** run: a small file store implements its
`Repository` interface instead. `cached` uses a small stand-in for `smithers-ci`. Afterwards a judge executes every check
on the whole tree of every position the target had.

```sh
cd experiments/PORT-4409                           # Node 26, the workspace installed
node --test 'test/*.test.ts'                       # 46 tests, about a minute
node demo.ts                                       # one bad day in half a minute
node sim/bench.ts rows 1/1 rows.jsonl              # 540 runs, about an hour
node sim/bench.ts table rows.jsonl > results/simulation.json
node real/bench.ts run <scratch directory> real.jsonl
node real/bench.ts judge real.jsonl > results/real.json
node data/build.mjs <repository root> > data/smithers.json
```

## Results

### Simulated days of this repository

Minutes from approval to landing for good changes, median / 95th percentile, and how many good changes were sent back at
least once. A good change breaks nothing and clashes with nothing. "Never" means it was rejected.

| scenario                                             | today       | cached      | improved     | evidence | good changes sent back |
| ---------------------------------------------------- | ----------- | ----------- | ------------ | -------- | ---------------------- |
| representative: 8 changes an hour, 10% break a check | 73 / 166    | 53 / 137    | **37 / 89**  | 37 / 88  | 25, 17, 0, 0 of 253    |
| busy: 16 an hour                                     | 110 / 267   | 82 / 250    | **51 / 162** | 39 / 139 | 10, 17, 0, 0 of 253    |
| scarce: half the machines                            | 81 / 209    | 69 / 152    | **41 / 94**  | 37 / 102 | 27, 10, 0, 0 of 253    |
| reviewed: open 3 hours before the approval           | 73 / 166    | 53 / 117    | **37 / 86**  | 37 / 86  | 25, 8, 0, 0 of 253     |
| flaky: 1 execution in 200                            | 151 / 359   | 72 / 269    | **37 / 89**  | 37 / 88  | 48, 65, 0, 0 of 253    |
| red target: broken past the queue for 4 hours        | 232 / never | 230 / never | **83 / 261** | 38 / 340 | 134, 127, 0, 0 of 253  |
| calm: nothing breaks, nothing flakes                 | **37 / 42** | 48 / 70     | 37 / 47      | 37 / 37  | 0, 0, 0, 0 of 300      |
| nothing independent: every change reads everything   | 83 / 154    | 78 / 200    | **44 / 90**  | 37 / 78  | 30, 49, 0, 0 of 253    |
| heavy setup: 120 s for every execution               | 73 / 166    | 64 / 134    | **39 / 95**  | 39 / 102 | 25, 17, 0, 0 of 253    |

- **Good changes stop coming back.** On the red target `today` rejected 92 of 253 good changes outright, and so did
  `cached`. The two new queues sent back none in any scenario.
- **They land sooner, unless the day is calm.** Then today's queue is as fast, on twice the machines (1,094 machine
  minutes per landing against 559). On most other days the improved queue uses more than today's best
  setting: 724 against 611 on the representative day, 1,334 against 587 when nothing is independent. On the red target
  it uses less, 798 against 1,270.
- **Caching alone does not do it, and its default hurts.** Repeating a failure before reporting it (`--reruns 1`) saves
  authors from flakes but holds the train for longer: with 8 runs of 4 the representative 95th percentile goes from 147
  to 687 minutes. Without the repeat, authors are blamed for flakes again.
- **The new planner earns little.** Over the 45 pairs of days its 95th percentile is shorter than the improved queue's
  25 times, equal twice and longer 18 times. Its median is better when the queue is busy or the target is red.
- No queue made the target worse in any of the 540 runs.

### Real processes

Two days of fourteen changes, five times each, so 70 changes per row. On the ordinary day one change is broken and two
clash. On the bad day also 2% of executions flake and somebody breaks the target past the queue for 5.4 s. The queues
took turns on a shared four-core machine, under a lock that kept other timing runs away but not other work. The kernel's
queues ran with 4 runs of 2, the best of three settings the simulator tried for this day, and `cached` with its default
of one repeat. Waits are the median of five runs (lowest to highest), from approval to landing.

| day      | queue    | landed | rejected | sent back | of these, wrongly | median wait, s      | longest wait, s       | executions |
| -------- | -------- | ------ | -------- | --------- | ----------------- | ------------------- | --------------------- | ---------- |
| ordinary | today    | 70     | 0        | 10        | 0                 | 8.7 (8.6 to 9.7)    | 12.9 (11.9 to 12.9)   | 1260       |
| ordinary | cached   | 70     | 0        | 10        | 0                 | 19.8 (14.8 to 21.9) | 23.5 (18.8 to 25.9)   | 676        |
| ordinary | improved | 70     | 0        | 10        | 0                 | 8.1 (7.6 to 8.4)    | 12.5 (11.9 to 12.9)   | 318        |
| ordinary | evidence | 70     | 0        | 10        | 0                 | 5.9 (5.7 to 6.0)    | 9.7 (9.5 to 9.8)      | 523        |
| bad      | today    | 64     | 6        | 53        | 46                | 10.0 (9.8 to 24.3)  | never (21.1 to never) | 2926       |
| bad      | cached   | 70     | 0        | 19        | 9                 | 23.4 (19.1 to 29.4) | 27.6 (23.1 to 33.2)   | 1174       |
| bad      | improved | 70     | 0        | 10        | 0                 | 13.7 (13.5 to 17.1) | 18.1 (17.9 to 21.8)   | 460        |
| bad      | evidence | 70     | 0        | 10        | 0                 | 7.8 (7.7 to 11.3)   | 10.1 (9.8 to 17.6)    | 783        |

- On the bad day `today` sent changes back 46 times that made no check worse, and gave up on 6 changes that the
  other queues landed. `cached` still sent 9 back wrongly. The two new queues never did.
- **The improved queue is not faster here.** On the ordinary day it is as fast as today's, on a quarter of the
  executions. On the bad day its median change waits longer (13.7 s against 10.0 s), most likely
  because one change that reads the broken check holds up the runs behind it until the target is repaired.
- The evidence queue is the fastest on both days. That is fourteen changes with checks of seconds: it says little about
  a repository with checks of half an hour, where the simulation finds no such lead at the 95th percentile.
- The judge found no position of the target that was worse than the one before, and the auditor found no problem.

### Controls

- A queue that lands whatever it is handed makes the target worse on 238 of 300 random days: the judge can see.
- A check that reads a file it does not declare lets a broken target land when it gets the whole tree. When it gets only
  its declared files it is found out before anything lands.
- 300 random days without flakes: every change ends and nobody is blamed without cause, by both new queues. 300 more with
  one execution in twenty flaking: the target still never gets worse.
- The evidence queue, killed with `SIGKILL` again and again on one day, lands each change once and executes no finished
  check twice. Two of them on one target land nothing twice.
- The auditor finds a landing without a proof or a person's approval, and a certificate that lies.

## Decision

**EXPERIMENT**: put the evidence rule behind the existing `Ci` service and run it in the shadow of the first real queue.
Keep the proven kernel. Do not switch to the new planner.

Staying means that a red target rejects everybody's work. Switching the queue out would give up the Lean proofs and the
landing order for a planner that, on simulated days of this repository, is no better at the 95th percentile than a small
change in front of the kernel.

The shadow run covers at least 200 approved changes. Adopt the improved `Ci` only if all of these hold, and stay with
today's if one fails:

1. Executing every check again on every landed tree finds none that got worse, and fewer than 1 in 1,000 reused passes
   fails when it is executed again three times.
2. Good changes sent back are at most a fifth of what today's queue sends back.
3. The 95th percentile of the wait is at most 0.75 of today's queue at its best setting, caching runner included, for at
   most 1.5 times the machine minutes. The simulation says 0.65 on the representative day and 1.1 on a calm one: if real
   days are calm, today's queue is good enough.

The evidence planner decides along in the shadow, without landing. It comes back only if its 95th percentile there is at
most 0.8 of the improved queue's. The simulation says 0.99; the longest waits of the small real days say 0.78 and 0.56.

What it takes: a `Layer` for `Ci` that asks the check runner for the key of each check on a commit, and one new word in
the `Ci` contract, so that a check that fails with and without the change can be shown to its author as "waiting for the
target" instead of silence.

## What it does not show

- The big numbers are simulated, on one repository's checks. The rates of breakage (10%), clashes (2%) and flakes (0.1%)
  are assumptions, and simulated checks read exactly what they declare.
- A key is only as good as the declared inputs. The prototype copies the declared files into an empty directory, which
  finds an undeclared file but does not stop a check from reading an absolute path, the network or the clock. A real one
  should take its keys from `smithers-ci`, which confines a step to the files it declares.
- One pass settles a key. A change that makes a check fail _sometimes_ can land, as it can today.
- In the evidence queue changes overtake each other when they share no check, and up to four times when they do, so the
  Lean invariant that nothing ready is overtaken does not hold there. The improved queue keeps the kernel's order, but
  the proofs are then about what `Ci` reports: the evidence rule becomes part of what is trusted.
- The evidence queue here is a plain loop over files. In the product it would be a durable flow, as `QueueFlow` is.
- `jj`, merges of edited text, priorities and `MQ_FINISH_COMMAND` are not covered.
