# PORT-4379: an agent run that survives a change of plan

`@smthrs/chain` lets a model write a script, runs it one call at a time, and
journals every answer, so a killed process resumes where it stopped. It does
that well. It protects a run from crashes, but not from the thing that happens
far more often: a step fails and the model writes a new script.

This experiment names a call by **what it did and the writes it could have
seen**, instead of by its place in a script. Finished work then keeps its name
when the script changes.

**Decision: EXPERIMENT.** The naming rule is worth trying in the current stack,
as a wrapper around its catalog. The new engine is not worth a switch.

## Who this is for

- **Owner.** `packages/smithers/agent/chain` belongs to this repository. It is
  private, at 0.1.0, and not published.
- **Consumers.** No `package.json` in the repository depends on it. A fuzz test,
  a browser contract and the docs use it. Its one application was removed on
  2026-10-21, and the library was kept on purpose.
- **The direct user** is therefore a developer building an agent host from a
  checkout. **The person it finally serves** gives that agent a goal, waits, and
  pays for the model.

**Their unmet job:** "when a step fails, carry on. Don't do the finished steps
again." In a recorded worker run in this repository, 8 of 65 tool calls failed,
so a long run should expect to need this.

**Today's limit.** A call's key is `(link, script digest, ordinal)`. A failed
step makes the model write a new script, which is a new link with a new digest,
so every finished call loses its key. The model isn't told what finished either.
`npm run demo` shows the result on the unmodified package: four people get the
same mail twice, and version 2.6 is published after 2.5.

## Run it

It needs Node 26 and a checkout where `@smthrs/chain` has its dependencies
installed (`pnpm install --filter "@smthrs/chain..."`). It has no dependencies of
its own. If the installed checkout is elsewhere, set `SMITHERS_ROOT` to it.

```sh
cd experiments/PORT-4379
npm run demo                  # one release on today's chain, then on the candidate
npm test                      # about 40 s; CASES=4000 runs more random programs
npm run bench -- scenarios 5  # what each stack does, and how long it takes
npm run bench -- scenarios 9 chapters  # only the scenarios with that word in their name
npm run bench -- overhead 5   # what a stack itself costs per call and on resume
npm run bench -- crashes 6    # real processes, killed twice each
```

## The three stacks

| | What it is |
| --- | --- |
| original | `@smthrs/chain` as it is on disk, through its public API (`src/original.ts`) |
| improved | The same unmodified package. A host wraps its catalog with the naming rule, adds a `parallel` entry and tells the author what is done (`src/improved.ts`) |
| candidate | A new loop that also starts calls at once when they can't disturb each other (`src/engine.ts`) |

The improved original and the candidate share `src/story.ts`, which holds the
rules. What differs between them is only the loop. All three use the same files,
journal format on disk, fsync, QuickJS build, tools, waits and failures.

The rules, in short:

1. The same call after the same writes returns what the journal holds.
2. A finished write nothing has disturbed returns its receipt. Something
   irreversible, like a sent mail, is never done again for the same request.
3. Anything else runs, after the earlier calls it conflicts with.
4. If the script was told something that is no longer certain, it may not change
   anything on the strength of it. It starts over and reads again.

They depend on each tool declaring what it reads and writes. The repository's
standard tools already do (`effectsFor`). A tool that says nothing is treated as
touching everything, which is today's behaviour.

## Results

Everything here is **measured** unless it says otherwise: Node 26.15.1, 4 cores,
stacks run in turn within each round. "Wrong" counts what a person would complain
about: a mail sent twice, a wrong version published. It comes from a ledger the
tools write, and it was the same in every round.

### What goes wrong, and how much is done again

Each cell is wrong things / tool calls / model turns.

| Scenario | original | improved | candidate |
| --- | --- | --- | --- |
| Release, a mail fails; recovery repeats the script | 7 / 18 / 2 | 0 / 10 / 2 | 0 / 10 / 2 |
| The same; recovery looks at the files first | 7 / 20 / 2 | 0 / 11 / 2 | 0 / 11 / 2 |
| The same; recovery sends the mails first | 7 / 18 / 2 | 0 / 10 / 2 | 0 / 10 / 2 |
| Six chapters by sub-agents, one tool fails | 0 / 31 / 14 | 0 / 30 / 14 | 0 / 30 / 14 |
| A finished run, then one tool is fixed | 1 / 90 / 2 | 0 / 49 / 2 | 0 / 49 / 1 |
| A finished run, then the goal gains one name | 20 / 41 / 2 | 0 / 21 / 2 | 0 / 21 / 2 |
| A recovery drops a finished step | 0 / 4 / 2 | 0 / 4 / **3** | 0 / 4 / 2 |
| Tools declare nothing | 7 / 18 / 2 | 7 / 18 / 2 | 7 / 18 / 2 |
| A tool lies about what it writes | 0 / 3 / 1 | 0 / 3 / 1 | **1** / 3 / 1 |

**The rule does the work, not the new loop.** A host can add it today and gets
the same correctness as the candidate in every row but the last, where it does
better.

### How long it takes

Median ms [lowest-highest], nine rounds. The last two columns compare stacks
within a round, because every round draws new waits.

| Scenario | original | improved | candidate | candidate against original | candidate against improved |
| --- | --- | --- | --- | --- | --- |
| Six chapters, sub-agents at once | 1325 [810-2047] | 590 [362-706] | 421 [328-603] | 3.30x [2.46-3.67] | **1.36x** [1.10-1.66] |
| The same, one tool fails | 1429 [873-2174] | 625 [360-746] | 453 [328-605] | 3.05x [2.50-3.84] | **1.35x** [1.10-1.52] |
| Six chapters, one owner each | 1980 [1491-2402] | 546 [433-752] | 522 [418-742] | 3.59x [3.24-4.04] | 1.03x [1.01-1.05] |
| A finished run, one tool fixed | 497 [478-578] | 414 [394-437] | 248 [242-268] | 1.99x [1.93-2.16] | 1.65x [1.60-1.68] |

- The original runs sub-agents one after another, so most of the gain over it
  comes from running them at once. The improved original can do that too.
- The candidate stays ahead of it because a chapter doesn't wait for the slowest
  one at each step. Giving each chapter its own sub-agent closes that gap, at the
  price of six more model turns (19 instead of 13).
- After a tool fix the candidate keeps the old script, which saves a model turn.
- On the short release runs the three are within about 20% of each other.

### What it costs

Five rounds, a tool that answers at once, median [lowest-highest].

| Calls | | original | improved | candidate |
| --- | --- | --- | --- | --- |
| 100 | ms per call | 1.33 [1.14-2.72] | 2.34 [1.73-2.62] | 1.00 [0.93-1.28] |
| 1,600 | ms per call | 0.88 [0.68-1.05] | 2.05 [1.70-2.32] | 0.99 [0.85-1.20] |
| 1,600 | ms to resume | 490 [390-819] | 679 [580-800] | 254 [181-311] |
| 1,600 | KB on disk | 454 | 1109 | 656 |

The improved original pays the most, because it keeps a second journal. Next to a
model turn of about 32 s none of this is noticeable. Original and candidate don't
differ per call by more than the noise.

### Killed twice with SIGKILL, six runs each

| | original | improved | candidate |
| --- | --- | --- | --- |
| Release: runs that end right | 0 of 6 | 6 of 6 | 6 of 6 |
| Six chapters: runs that end right | 6 of 6 | 6 of 6 | 6 of 6 |
| Six chapters: model turns paid for | 88 | 91 | **105** |

The original's release runs are wrong because of the failed mail, not the kills.
The candidate pays for more model turns because more of them are under way when
the process dies.

## What the tests show

- 4,000 random programs with failures, lost answers, crashes and rewrites end as
  a clean run would. The reference is plain JavaScript that shares no code with
  the engine. Each run is also checked against what really happened: every write
  once, nothing changed on out-of-date information.
- The tests can fail. Ten copies of the engine, each with one rule removed, are
  all caught: eight by the random programs and two by directed tests.
- A process killed again and again with SIGKILL still sends each mail once.
- `test/stacks.test.ts` pins every count in the table above, including the rows
  where the idea does not help.

## Decision and threshold

**EXPERIMENT:** try the naming rule as a catalog wrapper on the current loop.
Keep the loop. The new one is 1.36 times faster here on the work that suits it
best, which lies between the two lines below.

- **SWITCH** to the new loop only if, on at least 200 recorded real runs with
  three or more sub-agents, it is at least 1.5 times faster at the median than
  the *improved original*, with no repeated irreversible call.
- **STAY** with today's loop and only the wrapper if that figure is below 1.2.
- **Drop the naming rule** if, in recorded recoveries, fewer than half of the
  finished calls are asked for again with the same payload, or if a single call
  is answered from the journal when its answer had changed. The first would mean
  models don't recover the way these fixtures do; the second, that footprints
  can't be trusted.

## Limits

- **How real models recover is unmeasured.** The scripts are fixtures written for
  this comparison and no model was called. A model that rewords a mail makes a
  different call, and it will be sent.
- **A false footprint gives a wrong answer.** The last row of the table shows it.
  Today's chain is right there, because it trusts nothing. The improved original
  is right in that row only because it runs calls in order. On a recovery the same
  false footprint would mislead it too (derived from its rules, not measured).
- The random programs test the candidate. The improved original has only the
  scenarios behind it, so it needs the same testing before anyone relies on it.
- A write that was running when the process died may happen twice unless the
  service honours the id it is given. That is also true today.
- Calls that race for one resource run in the order they were issued, but
  branches that race may finish in another order than today's strict sequence.
- The candidate leaves out steering, observability and the original's hardening
  of the script sandbox. A production version would need all three.
- In the improved original, a sub-agent's own sub-agents are matched only by
  position, because the package gives a host no way to wrap that entry.
- Times are for one Linux machine shared with other work, with one real second
  shortened to 3 ms.
