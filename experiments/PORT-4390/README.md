# loopdiff: what does this change do to agents?

Compares two versions of the Smithers agent loop, offline, and prints each
behaviour that changed with the smallest run that shows it.

```bash
bun loopdiff.ts --old <checkout or installed release> --new <checkout or installed release>
```

## The job

`@smthrs/eval-agent` (`packages/smithers/agent/regression`) guards the loop for
two groups. Maintainers land straight on `main`, with this suite as the gate.
Flow authors who upgrade `@smthrs/agent` rely on it without seeing it. Both
need the same answer before they commit to a change: **which of my agents'
runs will now go differently, and how?**

Today's suite answers another question: do 23 hand-written runs still end the
same way? It keeps each run's final value, error tag and call names. It drops
what the loop did in between and what the model was told. No case gives the
loop a workspace to measure, so most of the controls that hold a finished
answer cannot fire in any of them.

That has cost real runs. In #3994, a command that exits 1, such as a `grep`
with no match, could hold a finished answer. In #3993, a second model refused
10 runs, 9 of them correct. The harness changelog traces both to a paid
benchmark run of 2026-10-14. Undo the #3994 fix and today's suite still passes:

```bash
export SMITHERS_BASE=<checkout> HERE=$PWD
bun -e 'const { documented } = await import("./known.ts"); await Bun.write("/tmp/incident.json", JSON.stringify([documented(process.env.SMITHERS_BASE)[0].edit]))'
(cd $SMITHERS_BASE/packages/smithers/agent/regression && LOOP_EDITS=/tmp/incident.json bun --preload $HERE/overlay.ts run.ts)   # passed, exit 0
bun loopdiff.ts --old $SMITHERS_BASE --new $SMITHERS_BASE --edits /tmp/incident.json                                              # exit 1
```

loopdiff's report for the same edit (shortened):

```
ANSWER  another answer, after unresolved-demanded new
  smallest run (from gen-68, agent, maxFrames=6 observes):
    var r0_0_0 = await ctx.call("bash", {"command":"grep -n total src/cart.py"})
    var r0_0_1 = await ctx.call("bash", {"command":"cat src/cart.py"})
    ---- next reply
    ctx.done("Not finished: tax rounding still fails. mk68n4z")
```

That is the incident, found from a seed, with no model and no key. Only 1 of
the 100 generated runs hits it, so add the harness's recorded runs, as the
measurements below do; the second of those hits it too:
`--recorded $SMITHERS_BASE/packages/smithers/agent/harness/test/fixtures/r97Journals.json`.

## Design

| File | Role |
| --- | --- |
| `scenario.ts` | A run as plain JSON: replies, host, flow answers. Generated from a seed, read from the 60 benchmark runs the harness keeps as fixtures, or read from a run's own `control.agent.*` journal rows. |
| `worker.ts` | One process per version. Runs scenarios through that version's real loop, sandbox, call boundary and in-memory engine. Only the model and the flows are scripted. |
| `trace.ts` | Reduces a run to its outcome, calls, controls, what each prompt told the model and how much of it a provider can cache, then compares two runs. |
| `loopdiff.ts` | Runs both sides, groups differences by cause, shrinks one run per cause. |
| `overlay.ts` | Edits source in memory as it loads, so no checkout is touched. |

There are no expected values to write or update: the old version is the
expectation. A change in outcome, calls, controls, facts told to the model or
prompt cost exits 1. A changed default, instruction or phrase is listed and
exits 0.

`bench.ts`, `mutate.ts`, `known.ts`, `today.ts` and `backtest.ts` are the
measurements below.

## Results

Machine: 4 cores of a 2.1 GHz Xeon, 15 GB, Linux, Bun 1.4.5, shared with other
jobs. Base: `acec81215b2a1be500df52761fa7aa74246e30af`. Each gate saw the same
changes, one at a time:

- **today**: the suite as it is, with its real program and baseline.
- **traced**: the best improvement we found on the current stack. The same 23
  cases, but each keeps its whole trace as the expected value. "Any byte" also
  goes red on prompt text; "behaviour" uses loopdiff's comparison.
- **loopdiff**: 100 generated runs and 45 recorded benchmark runs.

### What each gate catches

Seeded faults are small slips (a flipped condition, a skipped `if`, a changed
constant) made by rule in the loop's 19 files and drawn by seed. Faults looked
at during development are excluded.

| Goes red on | today | traced, any byte | traced, behaviour | loopdiff |
| --- | ---: | ---: | ---: | ---: |
| **Draw 2, this code** (seed 4391, 100 faults) | 14 | 25 | 19 | **31** |
| of the 33 that any gate shows to change behaviour | 14 | 21 | 19 | **31** |
| of the 20 that change an answer, a call or a model call | 14 | 14 | 14 | **18** |
| Draw 1, earlier code (seed 4390, 100 faults) | 19 | 25 | 22 | **39** |
| 13 documented incidents, undone | 1 | 5 | 4 | **7** |
| 9 harmless changes (lower is better) | 1 | 3 | 1 | **0** |
| No change, twice | 0 | 0 | 0 | 0 |

- The second row counts what loopdiff itself calls behaviour, so it favours
  loopdiff. The third row does not, and there the lead is 1.3 times, not 2.2.
- About a quarter of the faults are in code neither gate reaches. Many of the
  rest changed nothing that any gate could see.
- Today's suite caught two faults in draw 2, and one in draw 1, that loopdiff
  missed (`FailedCall.ts:139`, `FlowEngineLike.ts:87`, `FailedCall.ts:107`).
- After draw 1 we made two changes and drew again: loopdiff now reports the
  same lines in another order (two documented incidents had shown as wording
  only), and the scripted host puts checkpoints where a real one does. Six
  faults are in both draws.
- Neither gate sees 5 of the 13 incidents: two about capability patterns, one
  about the flow catalog, one about a realm out of memory, and one missing
  journal field. A sixth, a sentence in the system prompt, is listed by
  loopdiff but does not go red.
- The 13 are the fixes that one short edit can undo. Three listed fixes needed
  more and were left out: handler hashing, schema rendering, deep recursion.

### What it costs

Whole commands, three interleaved rounds, load average 6 to 9:

| Command | Median | Range |
| --- | ---: | ---: |
| today's suite | 7.2 s | 6.5 to 7.3 |
| loopdiff, nothing changed | 30.1 s | 28.9 to 37.7 |
| loopdiff, #3994 undone, smallest runs found | 33.7 s | 29.7 to 46.6 |

Today's suite is about four times faster. The time of **traced** as a command
is UNMEASURED; it runs the same cases as today's. No gate calls a model.

### Previews of real upgrades

The same 145 runs, between releases installed from npm:

| Upgrade | Runs that change | What it found |
| --- | ---: | --- |
| rc.6 to rc.9 | 76 | Answers no longer held for a `grep` (#3994) or refused by the judge (#3993), and the changed default behind it |
| rc.9 to rc.23 | 24 | See below |
| rc.23 to rc.29 | 0 | One error message is worded differently |
| rc.29 to this base | 0 | Nothing, to the last byte of every prompt |

From rc.9 to rc.23, a baseline check taken at a checkpoint is refused when its
command names the workspace by absolute path, such as `/testbed/tests`. That
is deliberate: such a command would test the live tree. It still changes 7 of the
45 recorded runs, and one of them loses its answer in that frame. The only
notice we found is one commit line in the repository's root changelog.

### Do the replays behave like the real runs?

The recorded runs kept which answers their loop held: 12 of 45. Replayed on
rc.6, the oldest release here, 13 are held, and 38 of 45 runs match the record
exactly. On rc.9, rc.29 and this base, 7 are held. The changelog explains the
drop with the #3994 fix; here it shows without paying for a run.

## Limitations

- It shows how the loop treats the same replies. It cannot show how a model
  would reply differently to a changed prompt; that still needs a paid run.
- It reports change, not harm. A person decides which it is.
- Where a version asks a second model to judge an answer, a scripted judge
  replies.
- The harness fixtures hold calls and exit codes, not cell text. The replays
  write the cells back by rule, and count a recorded test command as the run's
  declared check.
- Compaction, steering, plugins, memory, model failures and fallback seats are
  not generated. loopdiff's runs show 23 of the loop's event kinds; today's
  suite shows 15 of the same 23.
- A journal keeps at most 64 KiB of a field. A longer value replays as its
  marker.
- Known faults were chosen by one rule, but by someone who had read the
  incidents. The seeded faults are the blind test.
- Needs Bun, as the suite does.

## Decision

**EXPERIMENT.** Run loopdiff beside today's suite, on changes to the loop and
before each release. Keep the suite: it is faster, it states what the loop
*should* do, and it is the only one that can fail when both versions are wrong.

The bar we use: at least 1.5 times as many seeded faults caught as today's
suite, no red verdict on a harmless change, and a verdict within 60 seconds.
Draw 2 gave 2.2 times (31 to 14), none of 9, and 30 seconds. **We wrote this
bar down after seeing both draws and the timings**, so meeting it is a
description, not a passed test. The test is the next 20 changes, below.

We do not say SWITCH: the lead is 1.6 times over **traced** and 1.3 times on
the strictest count, the faults are synthetic, and nobody has yet landed a
change with it.

Go back to **STAY**, and keep whole traces in the 23 cases instead, if any of
these holds over the next 20 changes to the loop on `main`:

- a fresh seed (`bench.ts --seed`) gives less than 1.5 times today's count;
- more than 1 of the 20 goes red for something the author calls no change;
- it reports no change that the suite missed and the author wanted to know;
- the median verdict takes more than 60 seconds on 4 cores.

Move to **SWITCH**, making it the release gate, if none of them holds and it
reports at least 3 such changes.

## Run it

Bun 1.4 and a Smithers checkout with its packages installed. Nothing here
writes to the checkout or uses the network.

```bash
export SMITHERS_BASE=<checkout>
bun test ./loopdiff.test.ts                              # 13 tests
LOOP_FAULT=any-check-holds bun test ./loopdiff.test.ts   # one seeded fault: must fail
bun bench.ts --out <dir>                                 # repeat until it prints "complete"
bun bench.ts --out <dir> --report
bun bench.ts --out <dir> --time
bun backtest.ts <root> <root>
```
