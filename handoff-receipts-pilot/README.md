# Handoff receipts pilot

Does a short receipt per handoff make a three-agent Smithers session easier to
follow than a log? A receipt says who took control and from whom, which files
that agent changed, and what it still waits on:

```text
2. translator took control from writer  +00:14
   Status   suspended
   Changed  saved guide/fr/install.md
            unconfirmed guide/fr/upgrade.md
   Waiting  approval: Keep the English product names?
```

`src/receipts.ts` is a read-only fold over engine journal entries that Smithers
already writes. It adds no event, table or dependency.

**Status: ready for volunteers. No person has taken the test, so there is no go
or kill verdict yet.**

## Where each fact comes from

| Receipt | Journal record |
| --- | --- |
| Who, from whom, when | `flows.engine.run-decision` `created`: `state.flowName`, `parentExecutionId`, `emittedAtMs` |
| Where | `changedPaths` of `flows.engine.diff-bundle-captured` |
| Saved | the `flows.engine.copy-back-settled` of the same run, step, attempt and bundle |
| Unconfirmed | a captured bundle with no such record |
| Status, waiting | the newest `executionFact.observation` |

`fixtures/recorded-session.json` is the whole journal of one session the real
engine ran at Smithers `5e88e7594b4948416e1e8f4fc92a957bc972fb60`, with the
workspace path replaced by `/workspace`. The agents were scripted actions, not
models. `probe/HandoffProbe.test.ts` recorded it.

## Run the test

Node 22.18 or later; nothing to install.

```sh
node --test test/pilot.test.ts
node src/main.ts page test.html
```

1. Give `test.html` to six people, numbered 1 to 6. It works offline and stores
   only the volunteer number, answers and times.
2. Each person reads 12 sessions, six as a log and six as receipts, alternating.
   Each session appears once per person and three times per format overall.
3. Collect the six saved files and score them:

```sh
node src/main.ts score volunteer-*.json
```

A trial counts only if who, where and saved are all right. **GO** needs all
three: at least 90% of receipt trials right, at least 20 points above the log,
and a median receipt time no slower than the log's. Any miss is **KILL**.
Missing, repeated or untimed trials give **INCOMPLETE**.

To read a journal of your own (a JSON array of entries), use
`node src/main.ts receipts journal.json`, or `log` for the other format.

## Keeping it fair

- Answers come from `fixtures/specs.ts`, which the fold never reads.
- The log prints every fact in full. The tests answer all 12 sessions from the
  log text alone, so it can be read correctly. Smithers' own `runs logs` line cuts these
  records to 80 characters, so beating it would prove little.
- The 12 sessions are synthetic. They clone the recorded entries and change only
  names, ids, paths, times and status.

## Limits

- "Where" is the folder of recorded file changes. Main has a hook that would
  record each child's workspace (`workspaceLease`), but no host uses it.
- Only work that runs in the workspace sandbox records paths. Other work shows
  "no file change recorded". So does rewriting a file with identical bytes.
- "Unconfirmed" means the journal does not confirm the save. The file may still
  be there: the engine copies files before it writes these records.
- Child runs are covered. Trampoline rounds, forks, steering, cached results and
  markdown children (`control.child.*`) were not tested.
- Six people and 72 trials can support this go/kill rule, not a general claim.

## Check against Smithers

Copy both files in `probe/` to `packages/smithers/gateway/test/` in a Smithers
checkout with dependencies and the `smithers-jj-export` helper built, then:

```sh
node src/main.ts traces /tmp/traces.json   # here
HANDOFF_TRACES=/tmp/traces.json HANDOFF_PROBE_OUT=/tmp/session.json \
  npx vitest run test/HandoffProbe.test.ts test/FixtureSchemas.test.ts --coverage.enabled=false
```
