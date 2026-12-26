# PORT-4380: is the new version worse, or was that luck?

A prototype beside `@smthrs/evals`. It answers one question for someone who changed a prompt, model or agent profile: ship it, block it, or can't tell yet. It chooses which trials to run from the results so far, and stops when the answer is clear.

**Decision: EXPERIMENT.** The results below are simulated. No model was called.

## The problem

`smthrs eval compare` checks a run against a committed baseline, score by score, with no tolerance. A live agent does not give the same answer twice, so ordinary variation is reported as `nondeterminism` or `regression`, and a red result says little about the change. The repository's own notes say so (`apps/mvp/docs/features/agent-evals.md`: "a single red can be the model's variance"), and 6 of the 20 repeated case-runs committed under `apps/mvp/evals/results` disagree with themselves. `packages/smithers/agent/regression/character/run.ts` runs a profile before and after a change and leaves the comparison to the reader.

## What it does

1. Runs the new version once on every case. Where it fails, runs the old version on that case right away.
2. If the old version passes there, tries both versions side by side until the case is convicted or cleared. The failure that raised the suspicion never counts as evidence.
3. Repeats until one of these holds, or the budget (400 agent runs) is spent:
   - **BLOCK** (exit 1): the new version is worse, with the cases named where possible, or it gave one answer a zero-tolerance scorer refuses.
   - **SHIP** (exit 0): no case lost two thirds of its pass rate, and the suite did not lose 10% on average.
   - **UNDECIDED** (exit 5): neither is shown.

Results can be read after every batch without raising the error rate, so a `--ledger` file can be continued with a bigger budget. Running again adds to the evidence instead of drawing a new sample. A committed baseline only sets the first bets; a wrong one costs trials, not a wrong verdict.

`Suite`, `CaseExecutor`, the scorers and `Runner` are the package's own. `src/evidence.ts` holds the arithmetic and why it is valid, `src/session.ts` the plan and verdict, `src/ledger.ts` the record.

## Run it

From the repository root, with dependencies installed (Node 22.18 or later):

```bash
node experiments/PORT-4380/src/cli.ts experiments/PORT-4380/demo/better-tone.ts   # BLOCK, exit 1
node experiments/PORT-4380/src/cli.ts experiments/PORT-4380/demo/same-again.ts    # SHIP, exit 0
node --test experiments/PORT-4380/test/*.test.ts
node experiments/PORT-4380/bench/calibrate.ts 20000   # about 4 minutes
node experiments/PORT-4380/bench/compare.ts 1000      # about 17 minutes
node experiments/PORT-4380/bench/wall.ts 1000
```

## Results

40 simulated cases (30 pass 99.5% of the time, 5 pass 95%, 3 pass 80%, 2 pass 50%), 1,000 seeds, the same draws for every contender. Each cell is red / green / can't tell in percent, then median agent runs. Sampling error is about 3 points at most.

- **Original**: the package's `Runner`, `Baseline`, `Regression` and `Gate`, one trial.
- **Committed**: my best plan that keeps a committed baseline. Ten baseline trials, 3 to 10 new ones, exact tests with correction. Its green means only "nothing proven".
- **Fresh**: my best fixed plan that also runs the old version. Its green means the same as SHIP.

| Truth | Original | Committed | Fresh | This |
| --- | --- | --- | --- | --- |
| Nothing changed | 96 / 4 / 0, 40 | 1 / 100 / 0, 141 | 1 / 59 / 40, 204 | 0 / 98 / 2, 184 |
| Nothing changed, provider drifted down 10% | 100 / 0 / 0, 40 | 86 / 14 / 0, 211 | 0 / 1 / 99, 377 | 1 / 4 / 96, 426 |
| Nothing changed, 5% provider errors | 95 / 0 / 5, 40 | 1 / 100 / 0, 153 | 1 / 59 / 40, 214 | 0 / 95 / 5, 202 |
| One case collapses to 0 | 100 / 0 / 0, 40 | 100 / 0 / 0, 148 | 100 / 0 / 0, 227 | 100 / 0 / 0, 59 |
| One case drops to 1 in 2 | 98 / 2 / 0, 40 | 6 / 94 / 0, 148 | 35 / 14 / 51, 209 | 83 / 16 / 1, 142 |
| One case drops to 4 in 5 | 97 / 3 / 0, 40 | 1 / 99 / 0, 148 | 2 / 50 / 48, 206 | 16 / 79 / 5, 204 |
| Every case drops 10% | 100 / 0 / 0, 40 | 86 / 14 / 0, 211 | 47 / 0 / 53, 397 | 39 / 1 / 61, 406 |
| Every case drops 25% | 100 / 0 / 0, 40 | 100 / 0 / 0, 288 | 100 / 0 / 0, 634 | 100 / 0 / 0, 206 |

The original is red on the real regressions because it is red on nearly everything. Three trials make it worse (99.9% red when nothing changed), and up to four reruns still leave it 84% red.

**Wrong verdicts at the limit** (20,000 seeds, up to 2,000 agent runs, truth exactly on the line). The target is at most 5%. The worst false BLOCK rate was 1.1% and the worst false SHIP rate 4.1%. Two versions broken on purpose reached 30% and 17%, so the check can see a fault.

## Where it is worse

- **Cost when nothing changed**: a median of 184 agent runs, against 40 for one trial and 120 for three. At the $0.045 per trial of the committed flows suite that is about $8 instead of $2 (derived).
- **Waiting**: about 10 minutes against 4 for three trials, and 2.4 when a case collapses (derived from the committed run times, eight at a time).
- **Small losses**: it ships a case that fell from always to half the time in 16% of runs, and one that fell to 4 in 5 in 79%. SHIP says so. A 10% loss spread over every case usually ends as "can't tell".
- **Suites that are mostly shaky** usually end as "can't tell".
- **The old version must still run.** If it does not, use the committed plan.
- **Failures must be independent from case to case.** A new version that breaks the whole suite in one sweep out of ten would ship about 73% of the time after three clean sweeps (derived).

## What would change the decision

Run 20 live comparisons of an unchanged agent with itself, and 10 against versions already known to be broken, on a suite of about 40 cases.

- **SWITCH** the live before/after comparison if at most 1 of 20 is blocked, at least 16 ship, at least 9 of 10 known breakages are blocked, and the median is at most 240 agent runs.
- **STAY**, and add the committed plan to `eval compare`, if 4 or more of 20 are blocked (1.6% likely if the 5% limit holds) or fewer than 12 ship.
- Anything between: run 20 more.

Offline suites with scripted models should keep the original: they do repeat exactly, and any change there is news.
