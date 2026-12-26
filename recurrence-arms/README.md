# Which fix stops a tool mistake from recurring?

An offline pilot comparing four arms on `apply_patch` mistakes: no change, a
skill lesson, a clearer tool error, and a preflight check.

**No model was called.** The tool is real: the unmodified `ApplyPatch.run` from
Smithers `87414044e5b87b0cdfe80d55b0198f66bc2c3666`, writing real files. The
agent is a script with four assumed chances. So this pilot does not answer the
go/kill question. It shows what each arm can do and what a live run must measure.

## Run it

```sh
export SMITHERS_SRC=/path/to/unpacked/smithers   # source tree, no install needed
npm install --ignore-scripts
npm run link    # adds links in $SMITHERS_SRC/node_modules
npm test
npm run pilot   # about 10 seconds; rewrites results/
```

Each run leaves small directories in `.work/`. Set `PILOT_WORK` to move them.

## What the real tool does

| 12 failure cases | Today | Clearer error | Preflight |
| --- | --- | --- | --- |
| 5 refused, reason unclear | lacks the facts to repair | has them | repeats today's error |
| 5 accepted, wrong result | says "Success" | says "Success" | stops them with the facts |
| 2 refused, reason clear | has the facts | unchanged | has the facts |

Preflight also stops 3 of 12 correct controls: a wanted first match, a wanted
append and a wanted full rewrite. Sending the same patch again overrides it.

## What the scripted agent does

`heed` is the chance it follows the lesson, `act` that it reads a message
rightly, `reread` that it reads the file again after an unhelpful message, and
`verify` that it checks the file after a success. Entries are gain in failure
cases / controls lost.

| Setting | Lesson | Clearer error | Preflight | Rule says |
| --- | --- | --- | --- | --- |
| Always heeds and acts, never recovers unaided | +10 / 0 | +5 / 0 | +5 / 0 | GO |
| All four at 0.5, seed 0 (the 288 runs) | +2 / 1 | +0 / 0 | +2 / 2 | KILL |
| All four at 1 | +1 / 0 | +0 / 0 | +1 / 0 | KILL |

- At 0.5, 200 seeds gave 46 GO, 46 KILL and 108 NEITHER. Three repeats of 24
  cases do not settle the question at that setting.
- Over 625 settings with 3 seeds each: 399 GO, 1,101 KILL, 375 NEITHER. These
  count settings; they are not probabilities.

A clearer error and preflight fix different failures, so the case mix decides
how much each can gain. The mix here is 5/5/2 so that either can just reach +5.

## The rule

A case passes on at least 2 of 3 repeats. GO: an arm gains at least 5 failure
cases and loses at most 1 control. KILL: no arm gains 3, or every arm that does
loses 2 or more controls. Otherwise NEITHER. The thresholds are imagined.

## Before a decision

Run the 288 episodes on one pinned model. `episode()` in `replay.ts` takes any
`Agent`, which sees only the instructions, task, files and replies. Write one
line per run, `{"case","arm","repeat","pass","model"}` with `repeat` 0 to 2, and
score them with `node run.ts --score runs.jsonl`. It refuses missing or repeated
runs and mixed models. Look at the no-change arm first: if the model already
recovers on 8 or more of the 12 cases, no arm can gain 5.

## Limits

- One author wrote the cases and the arms together, so this is not a blind
  holdout. The lesson covers every failure class by construction.
- The cases are small and cover one tool.
- `apply_patch` copies Codex's error text on purpose
  (`std/src/internal/ApplyPatch.ts`). Changing it may cost models trained on it;
  the pilot cannot measure that.
- Run on Node 22.24 with unpatched `@effect/platform-node` 4.1.1. Smithers pins
  Node 26.15.1 and patches that package.
