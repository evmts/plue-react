# PORT-4391: is this agent worse than the last one?

An experiment beside `@smthrs/scorers`. It changes no production file.

**Every agent and judge here is synthetic.** Scores come from seeded random distributions. No model was called, so these
numbers describe the method, not any real judge.

## The job

People use scorers to decide whether a changed prompt, model or agent is safe to merge. They need an answer they can
trust, for as few paid agent runs and judge calls as possible.

`@smthrs/scorers` is a published, MIT-licensed package of this repository. Its `ScoreGate` turns scores into an exit
code for `@smthrs/evals`, `@smthrs/testing` and `smthrs eval compare`.

## What goes wrong today

Today's gate compares numbers and ignores noise. `npm run demo` sends three candidates through the original `Runner`,
`Regression` and `Gate`, called as `smthrs eval compare` calls them:

| Candidate      | Today                  | Duel                                     | Duel, run again        |
| -------------- | ---------------------- | ---------------------------------------- | ---------------------- |
| the same agent | exit 1, 60 regressions | exit 0 after 160 draws, 334 scorer calls | exit 0, 0 scorer calls |
| 0.10 worse     | exit 1, 75 regressions | exit 1 after 31 draws, 76 scorer calls   | exit 1, 0 scorer calls |
| 0.05 better    | exit 1, 35 regressions | exit 0 after 45 draws, 104 scorer calls  | exit 0, 0 scorer calls |

The command has no tolerance option. The repository has met the same problem outside this gate: one benchmark report
(`packages/smithers/agent/harness/benchmarks/swebench/fullbench/reports/rerun-r94.md`) says three of its last four
waves, at about $25 each, were decided by margins no larger than the noise.

## The alternative

`Duel.run(suite, { baseline, candidate, margin, maxDraws })` takes the same suite, scorer and executors.

1. Each draw picks a random case, runs both agents on it, and scores both answers.
2. Two running bets watch the difference: one on "not worse by the margin", one on "worse". The bets are fair while
   their claim is false, so either one growing twentyfold is at most a 5% accident, at any number of draws.
3. The duel stops at the first such bet and interrupts what is still running.

What that gives the user:

- **A promise.** At most 5% of candidates that are worse by the margin pass, and at most 5% of equal ones fail. Both
  numbers can be set. The promise makes no assumption about the shape of the noise.
- **No size to choose.** Clear differences finish early, and close ones take longer.
- **A cost that does not grow with the suite.**
- **Safe reruns.** Draws are kept in the original `ScoreStore`. A rerun continues the evidence, and a finished duel
  answers for free. A crash loses only what was in flight.
- **Missing scores count at their worst**, instead of disappearing or making the whole run undecided.

## Results

120 cases and a margin of 0.05 unless stated. "Fixed size" is the best improvement I found for the current stack: run
both agents three times over the suite, then put an interval on the paired difference. "Today, tuned" silences the
per-case findings and sets `mean` halfway between "same" and "too much worse", which needs the API and a good guess.

Share of right answers, then mean scorer calls (400 repeats; the 5,000-case rows have 20):

| Candidate, kind of score      | Today, command | Today, tuned | Fixed size, 3 trials | Duel, up to 3,000 draws |
| ----------------------------- | -------------- | ------------ | -------------------- | ----------------------- |
| equal, graded                 | 0%, 120        | 92%, 120     | 95%, 720             | 96%, 211                |
| 0.05 worse, graded            | 100%, 120      | 90%, 120     | 100%, 720            | 97%, 218                |
| 0.10 worse, graded            | 100%, 120      | 100%, 120    | 100%, 720            | 100%, 105               |
| 0.05 better, graded           | 0%, 120        | 100%, 120    | 100%, 720            | 100%, 96                |
| equal, right or wrong         | 0%, 120        | 79%, 120     | 74%, 720             | 96%, 354                |
| 0.05 worse, right or wrong    | 100%, 120      | 68%, 120     | 68%, 720             | 97%, 444                |
| equal, twice the noise        | 0%, 120        | 84%, 120     | 93%, 720             | 97%, 446                |
| equal, 1% of replies unusable | 0%, 120        | 10%, 120     | 97%, 720             | 99%, 431                |
| equal, 5,000 cases            | 0%, 5,000      | 100%, 5,000  | 100%, 30,000         | 100%, 210               |
| 0.05 worse, 5,000 cases       | 100%, 5,000    | 100%, 5,000  | 100%, 30,000         | 95%, 194                |

Today's command is right about worse candidates only because it fails everything noisy. With the tolerances from the CI
guide (0.05 absolute, 0.1 relative) it also failed every equal agent.

Agent runs equal scorer calls, except for right-or-wrong scores in the duel. There, two identical right answers need no
scoring, so agent runs are higher: a mean of 1,115 for the equal agent and 1,240 for the worse one.

A fixed-size test planned with the noise known in advance, and with the same two 5% risks, needs 162 to 859 draws for
mild, doubled and right-or-wrong noise. The duel's mean is 57% to 75% of that, without knowing the noise (1,000
repeats).

How often a candidate that is worse by exactly the margin passes (4,000 repeats, 1,000 for reruns):

| Method                                                          | Wrong passes |
| --------------------------------------------------------------- | ------------ |
| duel, worst of six kinds of noise                               | 4.3%         |
| control: a fixed-size test checked after every draw             | 18.6%        |
| control: 64 draws at once, counted as they finish               | 27.9%        |
| the same draws, counted in draw order as the duel does          | 3.8%         |
| control: missing scores left out (duel in the same world: 0.3%) | 6.1%         |
| rerun until green, 3 tries: today, tuned                        | 18.0%        |
| rerun until green, 3 tries: today, tuned, right or wrong        | 56.3%        |
| rerun until green, 3 tries: duel                                | 3.2%         |
| rerun until green, 3 tries: duel, right or wrong                | 4.7%         |

Wall-clock time through the real `Runner.run`, `Duel.run`, `Rubric` scorer and SQLite store, with 16 agent runs in
flight. A 40 ms sleep stands in for an agent run and 10 ms for a judge call. Median and range of 9 rounds, load 1.7:

| Candidate  | Today               | Fixed size, 3 trials      | Duel                  |
| ---------- | ------------------- | ------------------------- | --------------------- |
| equal      | 427 ms (421 to 467) | 2,552 ms (2,529 to 2,578) | 557 ms (205 to 1,271) |
| 0.10 worse | 426 ms (419 to 430) | 2,547 ms (2,525 to 2,554) | 358 ms (244 to 572)   |

## Where the original wins

- **Noise-free suites.** If the agent and the scorer are deterministic, today's command is exact, needs 120 calls to
  the duel's 146, and catches a single broken case. The duel missed that case in 97% of runs, because it judges the
  mean.
- **Small suites with mild noise.** Today's gate, well tuned, needs 120 calls to the duel's 211, for 8% to 10% errors
  instead of about 4%. It is also quicker when the agents are equal.
- **Coin-flip scores near the margin.** The duel's mean of 1,240 agent runs is more than the 720 of three trials, which
  in turn stay undecided 28% of the time.
- **Judges that break on bad answers.** With a drop of exactly the margin, the duel was still undecided after 3,000
  draws in 22% of runs, and three trials in 32%.

## Limits

- The duel trusts the scorer. A judge that people disagree with misleads every method here. `Rubric.agreement` measures
  that, and this experiment does not correct for it.
- The bounds hold after an early stop, but the estimate itself tends to overshoot.
- One scorer per duel. It has no per-case gate, so keep `perCase` for cases that must never break.
- `version` must change with the agent. Reusing one mixes two agents' evidence. Each new version is a new 5% chance, so
  an automatic search over many prompts needs a smaller risk.
- UNMEASURED: real judges, real agents, provider latency, PostgreSQL.

## Run it

Node 26.15.1 or later, in an installed checkout. Elsewhere, set `SMITHERS_BASE` to one. Tests and the demo leave small
databases in the temporary directory.

```bash
cd experiments/PORT-4391
npm run demo
npm test                            # 30 tests, about 20 s
npm run faults                      # breaks 5 lines, one at a time, and the tests must fail each time; about 65 s
npm run bench:decisions -- 400      # about 35 s
npm run bench:guarantee -- 4000     # about 60 s
npm run bench:stack -- 9            # about 60 s
```

Measured on 4 x Intel Xeon at 2.10 GHz, 15 GB of memory, Node 26.15.1, on a machine shared with other jobs (load 2 to
14). The decision numbers are seeded and do not depend on the load.

## Decision: EXPERIMENT

The gain is large, but it rests on synthetic noise. Replay recorded scores from two real judged suites of at least 40
cases each, 100 duels per row, at a margin of 0.05:

- equal agents: at most 9 of 100 fail;
- agents worse by the margin: at most 9 of 100 pass;
- both: on average, at most 80% of the draws of a fixed-size test planned with the noise known in advance.

A true 5% error rate gives 10 or more of 100 only 3% of the time. If all three hold on both suites, SWITCH suites with a
noisy scorer to the duel. If any fails, STAY. Suites without noise STAY on today's gate either way.
