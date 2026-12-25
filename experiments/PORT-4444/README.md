# Is this harness change better, and how sure is that?

A harness developer changes the agent, runs the 43 scored SWE-bench instances
once per arm, and reads the two totals. That costs $45 to $48 and more than four
hours, and noise decides many of the answers. This experiment asks the question
one pair of runs at a time instead, and stops when the evidence is in.

```bash
cd experiments/PORT-4444
node --test "test/*.test.mjs"

# A hidden change, run against a simulated benchmark. No model is called.
export SIM_SEED=5 SIM_EFFECT='{"cost":1.6,"time":1.9,"odds":-1.5}'
node decide.mjs init --out /tmp/question
node decide.mjs run --out /tmp/question \
  --baseline "node bench/simulated-run.mjs" --candidate "node bench/simulated-run.mjs"
```

```
REJECT after 9 pairs, $9.68
  resolved  at most 3 fewer of 43?  not known yet    -31.5 to +9.8 of 43 (0 won, 1 lost)
  cost      cheaper?                no, not by 25%   0.81x to 7.27x
  time      faster?                 no, not by 25%   1.15x to 11.13x
```

With `SIM_EFFECT='{}'` the change does nothing: that is the control. Three pairs
run at once, so the exact numbers vary with which one finishes first.

## How it works

- **Pairs, ordered by a coin.** Both arms run the same instance back to back. If
  the change does nothing, swapping the labels changes nothing, whatever the
  instance, the provider's latency or the scheduler's choice. The false alarm
  rate rests on that and on nothing else.
- **Read it whenever you like.** The evidence is a betting martingale: a change
  that does nothing is called different in at most 5% of experiments in total,
  however often it is read (`lib/evidence.mjs`).
- **Pairs go where they can say something.** 35 of the 43 instances gave the same
  verdict in all four same-configuration lanes. Three pairs in four go to
  instances likely to disagree per dollar, the fourth sweeps the set evenly, and
  nothing is adopted before every instance has met the change
  (`lib/schedule.mjs`).
- **The question is fixed first.** The bar is the reports' own, cheaper and faster
  at the same or more resolved, plus the margins it needs to be answerable: 3
  instances, 25% cost, 25% time. `--bar` sets others; nothing changes them later.

State is files. Each arm keeps the rig's `manifest.jsonl`, which
`compare-runs.mjs` still reads. A killed run resumes where it stopped.

## Results

**Recorded lanes, no simulation** (`node bench/replay.mjs`). Four lanes ran the
same configuration. For 6 of their 6 pairs, `compare-runs.mjs` reports a lost
verdict. r95 looks significantly slower than r94 although nothing changed,
because the lanes ran hours apart.

**Known truth** (`node bench/compare.mjs --seed holdout-`). A benchmark calibrated
to those lanes, 1,000 experiments per cell, on worlds the scheduler was not tuned
on. `today` applies the bar to two lanes read by the real `compare-runs.mjs`;
"3 forgiven" allows it the same margin. Each cell is right / wrong; the rest
stayed open at $150 or at the end of the rounds.

| the change | today | today, 3 forgiven | 8 full rounds | 1 round + 12 of the movers | sequential |
|---|---|---|---|---|---|
| does nothing | 79 / 21% | 65 / 35% | 100 / 0% | 99 / 0.3% | **96 / 0.1%** |
| 35% cheaper, 40% faster | 63 / 37% | 94.5 / 5.5% | 81 / 0.2% | 82 / 0.2% | **84 / 0.3%** |
| faster only | 69 / 31% | 52 / 48% | 100 / 0% | 99 / 0.9% | **96 / 0%** |
| cheap and fast, loses about 5 | 97 / 3% | 71 / 29% | 100 / 0% | 100 / 0% | **100 / 0%** |
| cheap and fast, breaks 4 outright | 96 / 4% | 58 / 42% | 97 / 2% | 7 / 62% | **96 / 3%** |
| worse at everything (r91) | 100 / 0% | 100 / 0% | 100 / 0% | 100 / 0% | **100 / 0%** |
| cheap and fast, trades some for others | 53 / 47% | 92 / 8% | 71 / 6% | 67 / 9% | **54 / 21%** |
| mean dollars, by change | 40-63 | 40-63 | 316-499 | 176-278 | **18-99** |
| median simulated hours, by change | 1.7-3.0 | 1.7-3.0 | 14-24 | 7-12 | **0.8-4.3** |

Asked the same question twice, `today` gives opposite answers 36% of the time for
a change that does nothing and 50% for the good one; sequential does so 0.1% and
0.6% of the time.

Choosing the instances is what pays: with an even draw the same method settles 9%
of good changes for $150 instead of 84%, and with no earlier lanes to learn from,
57%.

**Can it be fooled?** (`node bench/validity.mjs`). No arm is ever better here, so
every claim is false. Read after each of 400 pairs; the promise is 5%.

| | false claims |
|---|---|
| as shipped | 3.4% |
| second run of a pair 20% cheaper | 3.6% |
| one pair in 20 costs up to 50x | 4.1% |
| latency drifts five times as hard | 3.5% |
| broken on purpose: baseline always first | 100% |
| broken on purpose: 5% t-test after every pair | 54% |
| broken on purpose: unwelcome pairs dropped | 98% |

## Limits

- No live run has been made. The simulator, the scheduler's prior and the
  scheduler's record all come from the same few lanes.
- A change that trades solved instances for others is wrongly rejected 21% of the
  time (last row). The verdict key assumes one shift shared by every instance, and
  the scheduler looks hardest at the instances that move. Read the wins and losses
  before believing a rejection that rests on `resolved`.
- One good change in six is still open at $150.
- Simulated hours are agent time plus 26 seconds a run, three runs at once. The
  recorded lanes took 1.4 to 4.6 times that, so compare methods by them and do not
  plan by them.
- Cost and time compare the typical instance, not the two invoices.
- Both arms run at the same time, and a rig checkout pins one harness in
  `.subject.json`. A live run needs two checkouts, and `lib/fullbench-instance.sh`
  has not been driven this way.
- Only two fixed-size designs were compared. A mix of full rounds and movers
  between them may be cheaper than either.

## Decision: EXPERIMENT

Keep `compare-runs.mjs` and the lanes, and run this beside them, with recorded
approval for the spend:

1. **Control.** Four questions with the same harness in both arms, $100 each. At
   5%, two or more false claims happen in 1.4% of such sets.
2. **Use.** The next eight real harness changes.

SWITCH if at most one control makes a claim, at least six of the eight changes
settle within $150, and their median cost is under $100. STAY if two controls make
a claim, or fewer than six settle: the noise model here would then be wrong, and
of the designs compared only full rounds, at $300 or more, were reliable without
it. Anything between is not enough to switch on, and the experiment continues.
