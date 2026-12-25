# Voice target pilot

Which target should a spoken command act on when the screen changes while someone speaks? This replays command
timings offline under three policies. It has no dependencies, audio, model calls or network access.

```sh
bun test --coverage
bun run.ts                   # synthetic scenarios
bun run.ts recordings.jsonl  # your recordings
```

| Policy | Target |
| --- | --- |
| Speech end | Whatever the reference picks out when speech ends |
| Human focus lock | The focus the person last chose; names and positions resolve at speech end |
| Capture and check | Captured at speech start; asks if ambiguous, or if the target closed or changed revision by dispatch |

**Capture and check** asks when the reference meant something else in the 700 ms before speech, when the system moved
focus and the person has not confirmed it, or when the person focuses another target while speaking. Streamed output
does not change a revision; anything that changes what a command would act on must.

## Gate

Go only if speech end is wrong in at least 2% of commands, and capture and check has no wrong target, asks on at most
10%, and has fewer wrong targets than focus locking. A tie prefers focus locking. `GO` and `KILL` need at least 200
recordings, all `consented-human`; anything else prints `UNDECIDED`.

## Synthetic results

No people were recorded. Rates are assumptions, and the speaker model was written alongside the policies, so these
results test the harness and show what the decision depends on. They do not estimate real error rates. Wrong/asked,
pooled over 500 seeds of 200 commands:

| Scenario | Speech end | Focus lock | Capture and check | Sets meeting every condition |
| --- | --- | --- | --- | --- |
| Still screen | 0.34% / 0% | 0.34% / 0% | 0% / 0.93% | 0 of 500 |
| Calm (0.2x changes) | 1.06% / 0.06% | 0.89% / 0.06% | 0% / 1.77% | 71 of 500 |
| Typical | 3.79% / 0.34% | 2.94% / 0.34% | 0% / 5.17% | 476 of 500 |
| Busy (3x changes) | 10.75% / 1.03% | 8.22% / 1.05% | 0% / 13.67% | 35 of 500 |
| Typical, slow to notice | 4.12% / 0.34% | 2.76% / 0.34% | 0.04% / 5.17% | 438 of 500 |
| Typical, 1% hidden intent | 4.74% / 0.34% | 3.87% / 0.33% | 0.89% / 5.24% | 72 of 500 |

Capture's zero in the first four rows follows from the speaker model: every ambiguity it creates is visible in the log
within 700 ms. Hidden intent, such as saying "this" about a pane someone is only looking at, breaks it. Even with real
recordings, no wrong targets in 200 leaves a true rate of up to about 1.5% (95% confidence).

## Recording format

One JSON object per line; `Recording` in `replay.ts` is the format. It holds opaque IDs, short target names, integer
milliseconds and the labelled intent. Extra fields are refused, so keep audio and transcripts out. Use placeholder
target names, and have the speaker label intent without seeing any policy's answer.
