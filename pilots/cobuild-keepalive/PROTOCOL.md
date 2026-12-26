# Protocol, fixed before the first scored run

Two eight-trial development runs (seeds 7 and 8) came first. They are not scored.

- Seed 44, 200 trials: 50 cancellations, 50 crashes (25 kill the starter, 25 the
  builder), 50 failures and 50 near-identical keys. Half of the last two kinds
  also cancel the starter. Three branches per trial, each a real process.
- Each script runs through `shared` (the candidate), `current` (the unmodified
  `Cobuild.openSession`) and `solo` (one branch), one trial at a time, in
  rotating order. The stand-in build takes 1,500 ms.
- A duplicate is any execution of a key after its first in that trial,
  including the restart a killed builder needs.
- Completion runs from a live branch's request to its answer. Cancelled and
  killed branches are not counted. Process start-up before the request is excluded.

Go needs every gate:

1. no wrong-key result;
2. no live branch without an answer after 12 s, and none with the wrong answer;
3. at least 80% fewer duplicates than `current`;
4. p95 completion at most 1.10 times solo, both
   - over all trials, with solo suffering the same builder crashes, and
   - without the builder-crash trials, against undisturbed solo builds.

The literal reading, all trials against undisturbed solo builds, is reported
too. Builder crashes affect over 5% of completions here, and a build killed
half-way must start again, so no design without checkpoints can meet it.

One fix cycle is allowed, then the same seed runs again. A second miss is a kill.
