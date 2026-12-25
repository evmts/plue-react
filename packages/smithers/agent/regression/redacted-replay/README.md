# Redacted replay pilot

Can a private failing session become a public test that still fails the same
way? This pilot answers for the agent loop, offline, on synthetic sessions only.

```bash
cd packages/smithers/agent/regression
bun redacted-replay/run.ts               # first set; also checks fixtures.json
bun redacted-replay/run.ts --set fresh   # 300 canaries the first run never saw
bun test redacted-replay
```

`run.ts` exits `0` for go, `1` for kill and `2` for neither. `--write` rewrites
`fixtures.json`; `--explain` prints both signatures of a mismatch.

## Method

1. `sessions.ts` generates 50 failing sessions: ten failure families, five
   variants each. Each carries six canaries: a person, a tool name, a path, a
   token, an account number, and a word at the site of the failure.
2. `loop.ts` runs each one through the production agent loop with a scripted
   model. The journal it leaves is the private history.
3. `fixture.ts` rebuilds a fixture from the history. It copies nothing: the
   schema has only closed words, small bounded integers and booleans. Equal
   private values become equal numbers. A history the schema has no words for
   gets no fixture.
4. `replay.ts` turns the fixture back into a session with placeholder text, and
   the same loop runs it. It never reads the expected signature.
5. The signature is the ending, the harness code, the model call count, and for
   each frame its refusals, ending, call outcomes, exit status and controls.

`canaries.ts` scans the fixture, the replayed session and the replay's whole
journal for any six-character piece of a canary, and for its reversed, base64,
hex, percent-encoded and digested forms.

## Result

Thresholds, imagined before the run: go at 0 leaks of 300 and 40 of 50
reproduced; kill on a leak in the fresh set or under 30 of 50.

| Set | Canaries in the histories | Leaked | Fixtures | Signatures reproduced |
| --- | --- | --- | --- | --- |
| first | 300 of 300 | 0 | 49 | 48 of 50 |
| fresh | 300 of 300 | 0 | 49 | 48 of 50 |

**Go.** No repair round was needed. The two sets give byte-identical fixtures,
so no canary decided any byte. All 50 signatures are distinct. Masking every
private string with `[REDACTED]` instead reproduces 0 of 50.

The two misses are left as they are:

- `irregular-0` floods the loop until it stops the cell at 64 calls, frame after
  frame. Its distinct inputs outnumber the 64 the schema can tell apart, so it
  gets no fixture.
- `irregular-2` calls an unknown flow and never prints the refusal. The rebuilt
  cell prints it, so one field of the signature differs.

## Limits

- One author wrote the sessions, the schema and the replay, after looking at
  the journals of trial sessions. The fresh set has new canaries, not new
  failure shapes. Real histories will hold shapes the schema lacks.
- The failure reproduced is the loop's. A tool's failure is replayed as an
  outcome, so a bug inside a private tool is not reproduced.
- The shape of a session does cross: frame and call counts, limits, outcome
  codes, and which values were equal. A rare shape could identify a session.
- The scan knows the encodings listed above and no others. The closed schema is
  the main protection; the scan checks it.
- Runs use the in-memory engine. Durable resume, concurrency within a cell,
  compaction, live providers and approvals from a person are not covered.
- `PACKAGE.ts` and the parent `tsconfig.json` do not name this directory, so no
  gate runs it yet.
