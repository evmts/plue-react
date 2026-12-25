# PORT-4382: start the agent's reads while it is still writing

An experiment on `@smthrs/harness` (`packages/smithers/agent/harness`), the
built-in agent loop. Not a published package, and nothing in the harness is
changed.

**Decision: EXPERIMENT, and only on the simple version.** Starting reads while
the reply is still arriving works and changes no answer. The ambitious way to do
it, a second realm that runs the program ahead, does not earn its place: reading
the program's text finds almost everything it does. Do not adopt the second
realm. Pilot the text scan on live remote runs.

## Who this is for

The harness runs "code mode": each turn the model writes a JavaScript cell,
the cell runs in a persistent realm, and `ctx.call(flow, input)` is its only way
to touch the world. `CellTurn.run` is the controller. It is used by
`@smthrs/agent`, the `smthrs` CLI and TUI, the CI and migration packages and the
benchmark adapters. The people behind those are developers who start an agent
and wait for it, often with the files in a remote sandbox.

Their unmet job: *do not make me wait for reads the agent could already have
done.* On the remote host in `apps/mvp/docs/work/harness-frontier-eval.md` every
request has a 2.3 s floor, and a `read` takes 2.9 s.

The limitation today: a cell starts only when the whole reply has arrived, and
`driveCell` in `src/Sandbox.ts` settles calls one at a time in issue order, even
under `Promise.all`. That is deliberate, because a fixed order is what makes a
crash inside a cell replayable. So this experiment keeps that order and moves
only the *start* of a read.

## The arms

| Arm | What it does | Second realm |
| --- | --- | --- |
| original | The harness source in this checkout, unchanged | no |
| overlap | `current-stack/overlap.patch`: starts reads that are already waiting together | no |
| text scan | `src/scan.ts`: finds calls whose input is written out as a literal, as the text arrives | no |
| runahead | `src/shadow.ts`: runs the arriving program in a second realm with placeholders for unknown answers | yes |

The last two share everything else. They wrap the model stream, the call runner,
the tree measurement and the sandbox (`src/runahead.ts`), and the controller is
not touched.

What keeps answers the same:

- Only flows known to be reads start early. On a remote host every file flow is
  marked `irreversible`, so the host must name its reads (`remoteReads`).
- A declared write, or a command nobody measures, ends every early reading behind it.
- A read guessed past a measured command is used only if the command reports the
  tree unchanged. Otherwise it is thrown away and read again.
- Reads started during the reply are dropped if the tree measurement changes, or
  if there is none and the host has not said the tree is the run's alone.
- Flows whose reads license a later edit (`sessionBound`) never start early.
- The host's `permitted` must answer from permissions already granted. A call it
  turns down is simply not early.
- If the second realm fails, the run goes on without it.

## Run it

Needs Node 22.18 or newer (22.24.0 was used; the repository asks for 26.15.1,
which was not tried) and the `patch` command. From this directory:

```sh
npm install --ignore-scripts --no-package-lock
npm test                       # 86 s here, longer on a busy machine
RUNS=150 SEED=1000 node --test test/random.test.ts
node demo.ts                   # the three ways side by side, about 10 s
node bench.ts                  # every fifth recorded run
node bench.ts --all --table=1  # tables 1 to 5; all 45 runs
```

No model, agent CLI or sandbox is contacted. `lab/writer.ts` is a scripted model
stream and `lab/machine.ts` a scripted sandbox.

## What the numbers are made of

`packages/smithers/agent/harness/test/fixtures/r97Journals.json` holds 45
recorded SWE-bench runs: 303 frames, 862 calls. The call order and inputs come
from there. The recording has no cell source and no durations, so these are this
lab's assumptions:

- waits from the evaluation document: read 2.9 s, write 5.5 s, command 2.3 s and
  search 2.3 s, plus 10 s for a test suite and 0.3 s for other commands;
- 600 visible tokens a reply at 60 tokens/s, a quarter of them before the cell;
- three ways of writing the same calls: `awaits` (one per line, literal inputs),
  `fanned` (`Promise.all`) and `chained` (reads that use a search's answer).

Tables 1 to 3 use a virtual clock and put no limit on host time, so everything
except host times repeats exactly.

## Results

Measured in the lab, all 45 runs, remote profile, no model thinking time:

| Cells written as | Arm | Tool wait | Wall clock | Answers that differ |
| --- | --- | --- | --- | --- |
| awaits | original | 4655 s | 7927 s | |
| | overlap | 0.0% | 0.0% | 0 |
| | text scan | -21.9% | -12.9% | 0 |
| | runahead | -21.9% | -12.9% | 0 |
| fanned | overlap | -14.5% | -8.5% | 0 |
| | text scan | -22.8% | -13.4% | 0 |
| | runahead | -22.8% | -13.4% | 0 |
| chained | overlap | 0.0% | 0.0% | 0 |
| | text scan | -18.2% | -10.7% | 0 |
| | runahead | -21.6% | -12.7% | 0 |

Derived, `awaits`, adding host work and the thinking a user also waits for:

| Thinking per frame | text scan | runahead |
| --- | --- | --- |
| 0 s | -12.8% | -12.3% |
| 11 s | -9.0% | -8.7% |
| 31 s | -5.9% | -5.6% |

Adverse conditions and ablations (measured, `awaits` unless noted, runahead):

| Condition | Tool wait | Wall clock | Extra requests |
| --- | --- | --- | --- |
| Only once the reply has ended (a seat that does not stream) | -14.9% | -8.7% | 1 |
| Never past a running command | -21.5% | -12.6% | 0 |
| Nobody vouches that the tree is the run's alone | -14.9% | -8.7% | 390 (+45%) |
| Reply at 30 / 150 tokens/s | -22.5% / -19.9% | -9.4% / -15.5% | 0 |
| Sandbox serves 2 / 1 at a time | -21.1% / -16.8% | -12.4% / -9.9% | 0 |
| Container on this computer | -2.0% | -0.9% | 0 |
| Bound, not reachable: commands as reads too | -55.0% | -32.3% | 0 |

With real waits (measured, one run at a tenth of full length, arms interleaved,
n=5 each, one heavy job at a time on a shared 4-core machine; seconds at full
scale):

| Arm | Median wall clock | Range | Virtual clock |
| --- | --- | --- | --- |
| original | 118.0 | 117.8 to 118.1 | 116.4 |
| overlap | 118.0 | 117.9 to 118.2 | 116.4 |
| text scan | 102.3 (-13.3%) | 102.2 to 102.6 | 100.8 |
| runahead | 102.3 (-13.3%) | 102.2 to 102.6 | 100.8 |

What the second realm costs the host (measured, median of 21, same machine):

| Held in variables | One look | Keeping in step, per frame |
| --- | --- | --- |
| nothing | 3.2 ms | 7.2 ms |
| 1 MB | 3.2 ms | 12.5 ms |
| 10 MB | 5.4 ms | 80.5 ms |

A cell that loops for ever is cut off after 20.6 ms (max 23.2). Resident memory
rose by 78 MB for the runtime and these realms. Over the 45 runs, on a busier
machine, host work per frame was 65 ms for the original, 74 ms for the text scan
and 202 ms for runahead.

Same answers: 150 random programs with writes, commands, checkpoints and
computed paths gave the original's calls, results and next requests on every arm
(885 reads started early, 798 used, 87 thrown away). The same comparison with the
checks turned off differs in 31 of 150, so it can see a wrong answer.
`test/durable-engine.test.ts` passes on the published `FlowEngineLike` with a
park and a resume, and `test/standard-flows.test.ts` on the published file and
command flows in a real directory.

## Against the idea

- **The second realm adds nothing when inputs are literals.** It is ahead of the
  text scan only on `chained`, by 3.4 points of tool wait and 2.0 of wall clock,
  and its host work makes it slightly slower on `awaits`. How often real cells
  compute their inputs is not in the recording. A comment in `Sandbox.ts` calls
  data-dependent calls "the normal case"; that was not checked.
- **The live ceiling is lower than the model.** In the one live batch the
  document describes, all file flows together, writes included, took about
  1,260 s of 9,896 s, before batching made each at least 2.2 times faster. That
  leaves about 6% to hide (derived), not 13%.
- **Guessing past a command is worth 0.4 points**, and it is the riskiest rule.
- **It does nothing useful locally**, where a read is quick.
- The bar set before measuring was -50% tool wait and -15% wall clock on the
  remote profile. It was missed.

## What would change the decision

Pilot the text scan alone, without reads past commands, on at least 30 paired
live remote runs:

- **Adopt it** if median wall clock falls by 5% or more, extra requests stay at
  or under 10%, and no journal differs.
- **Drop it** if median wall clock falls by less than 5%, or one journal differs.
- **Reconsider the second realm** only if, in the same runs, it beats the text
  scan by a further 5% of wall clock.

## Limits

- No live model and no live sandbox. Every percentage above is a lab result.
- `awaits` has no data dependencies, so it favours early reading.
- A file changed from outside after the frame was measured can be read slightly
  earlier than before. The original has the same race with a later read.
- Calls inside a loop or block appear only when the block has closed.
- Looking ahead stops after 400 ms of host time in a frame. The lab lifts that
  limit; 6 of 45 runs had a frame that would have reached it, on a busy machine.
- The realm needs memory of its own, and its cost grows with what the run holds.
