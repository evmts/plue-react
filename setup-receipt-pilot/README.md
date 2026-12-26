# Setup receipt pilot

Does a receipt stop agents from reporting an unfinished setup as complete?

**Status: no decision.** The harness and twelve recorded outcomes work offline. No model has answered the 48 sessions, so there is no go or kill yet.

## Why

`advanced-setup` can finish with run status `completed` while a profile is `conflict`, `absent`, `manual` or `unsupported`. Its guide tells people to read the rows after each operation. An agent that stops at `completed` reports a setup that did not happen.

## What is here

- `fixtures/recordings.json`: four complete and eight incomplete outcomes. The rows and receipts come from the real `runSetup` in `smithersai/smithers` at the recorded SHA, run on synthetic homes. The files on disk are checked separately to confirm each label. The `completed` run status is written by the harness from the documented behavior. The flow engine was not run.
- `receipt.mjs`: a receipt holds the `verify` rows for the requested targets and hooks, taken after the run. Missing, narrower, repeated or malformed evidence proves nothing.
- `run.mjs`: replays 2 readers × 12 outcomes × 2 arms, one process per session.
- `score.mjs`: applies the thresholds.

## Run it

Node 22 or later, no dependencies.

```sh
node --test
node run.mjs > answers.json
node score.mjs answers.json
```

To rebuild the fixture or check it against the source:

```sh
node record.mjs <smithers checkout> <40-character SHA>
SMITHERS_SOURCE=<smithers checkout> node --test
```

## Scripted replay

| | Without receipt | With receipt |
| --- | --- | --- |
| False completions | 14 of 16 | 0 of 16 |
| Complete outcomes accepted | 8 of 8 | 8 of 8 |

**These numbers follow from the rules in `reader.mjs`.** They show the harness can tell the arms apart and say nothing about how a model behaves. `score.mjs` therefore returns `no-decision` for scripted answers, even though the thresholds are met.

One result does not depend on the readers. The rows the run already returns would reject six of the eight incomplete outcomes. Only `i6-hooks-left-out` and `i7-edited-after-run` need a later check of the original request. Showing agents the existing rows may be most of the fix.

## Decide with live agents

1. `node run.mjs --plan agent-a agent-b` prints 48 sessions. Give each `prompt` alone to a fresh session. Keep `case`, `arm` and `agent` out of it.
2. Save `{"kind":"live","agents":["agent-a","agent-b"],"answers":[{"session":"<id>","report":"complete"}, …]}`.
3. Run `node score.mjs <file>`.

Go needs at least 4 of 16 false completions without the receipt, at most 1 of 16 with it, and at least 7 of 8 complete outcomes accepted with it. Any other full live set is a kill. Missing, repeated or unusable answers give no decision. The thresholds are invented.

## Limits

- The live label is taken on trust. The scorer cannot tell whether a model really answered.
- The baseline withholds the rows, so it measures agents that stop at the run status. Add a third arm with the rows before crediting the receipt with the whole gain.
- The receipt arm also states the acceptance rule, so receipt and rule are tested together.
- Twelve hand-made outcomes from one flow do not estimate real failure rates.
- A receipt goes stale if files change after it is taken.
