# Return summary pilot

Does a five-line summary tell a returning maintainer where a run stopped better
than raw output does, and do they then start a second project?

```
Stopped    completed
Last seen  2026-12-01 09:05 UTC
Changed    src/backoff.ts and 1 more
Check      not run since the last change (failed before it): pnpm test
Next       run the check again
```

`smthrs status` prints this same run as `completed: Added the retry cap. All tests pass.`

**No person has answered a question yet, so there is no go or kill result.**
This directory holds the summary, six synthetic saved runs, the question sheets
and the scorer. It uses no model, network or private record.

## Run it

Needs Node 22.19 or later. The tests need nothing installed.

```sh
node --test                    # tests
node replay.mjs                # what each view holds
node study.mjs plan            # who sees which view
node study.mjs packet 0        # one person's sheet, 0 to 4
node study.mjs odds            # how often a study this size decides
node study.mjs score <file>    # apply the go/kill rule
```

`views.json` was rendered with `@smthrs/cli` 1.0.0-rc.29. To check it against an
installed copy, or to replay the public recordings in a Smithers checkout:

```sh
node views.mjs --check --cli <node_modules/@smthrs/cli>
node replay.mjs --recorded <smithers checkout> --cli <node_modules/@smthrs/cli>
```

## What was measured

Six synthetic runs, five questions each. "Facts present" counts the answers
whose facts appear in the view. It limits what a reader could answer; it is not
a score any reader earned.

| View | Facts present | Lines, all runs | Characters |
| --- | --- | --- | --- |
| Raw (`Forensics.renderTranscript`) | 26 of 30 | 91 | 4,090 |
| `smthrs status` today | 17 of 30 | 44 | 2,362 |
| Return summary | 30 of 30 | 30 | 1,321 |

- The raw transcript leaves out the approval question, the limit that was
  reached and the failure cause.
- `smthrs status` leaves out the last changed file and whether a check has
  passed since. Those two lines are what the summary adds.
- The same author wrote the runs, the questions and the summary, so 30 of 30
  shows the summary was built to its questions, and no more.

Six public recordings (five SWE-bench runs and one terminal session, all
committed in Smithers) also replay through the summary. Their transcripts run 38
to 201 lines; the summaries run 4 or 5. The replay leaves out
model text and most command output, so real transcripts are longer. They exposed one mistake, now tested: a
narrow check that passed hid a wider one that had failed since the last change.

## Running the study

1. Five approved maintainers each get one packet. Each sees all six runs once,
   three as summaries and three raw. That makes 75 answers per view.
2. Record answers in the shape `score` documents in `study.mjs`. Use opaque
   labels for people and projects, and set `synthetic` to `false`.
3. For 14 days, record each project start and whether anyone prompted it.

| Result | Rule |
| --- | --- |
| Go | Summary accuracy at least 90%, gain at least 25 points, and at least 2 of 5 people start a second project unprompted |
| Kill | Gain under 10 points, or no second-project start once every window closes |
| Inconclusive | All data is in and neither rule applies |
| Incomplete | People, answers or days are missing |

## Limits

- Five people decide little. If the summary scores 95%, raw output 60% and one
  person in five would start a second project, the study says go 24% of the time
  and kill 33%. `node study.mjs odds` prints more cases.
- Nobody goes without the summary during the 14 days, so second starts cannot be
  credited to it.
- Raw output is the approved comparison. `smthrs status` is the stronger one, and
  the study does not test it.
- Checks are found by command name. A one-off script reads as "no known check
  ran", and changes made by shell commands show without a file name.
- The summary reads `control.agent.*` call events. It does not decode native
  engine call facts, which `uniqueCallEvents` in `@smthrs/gateway` normalizes.
