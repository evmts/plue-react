# Decision receipts: a pilot

A Smithers flow that records which decision it read, checks that the decision
still holds immediately before it acts, and can audit finished work later. A
private experiment on synthetic records; nothing here is wired into Smithers.

```sh
npm install --ignore-scripts
npm run check && npm test
npm run pilot -- ../pilot-output   # a directory that does not exist; about three minutes
```

Node 22.19 or later. Tests write to `$TMPDIR`. Built against `@smthrs/*`
1.0.0-rc.29, the version on `main` at `ea8a0516828f7d6bb1c6c16da00ff01c0d0f6b08`.

## How it works

`Read` returns the decision and a receipt: record id, topic and file digest.
`Work` is the slow step. `Act` reloads the records and checks the receipt just
before its write.

| Standing     | Meaning                                         | `Act`                 |
| ------------ | ----------------------------------------------- | --------------------- |
| `current`    | still the decision                              | writes                |
| `edited`     | same record, different bytes                    | writes, and says so   |
| `superseded` | another record replaced it, named in `by`       | withholds the write   |
| `ambiguous`  | two live records, a cycle, or a missing record  | withholds the write   |

The artifact carries the receipt, so `audit` can check it against the records at
any later time. Supersession is an explicit link on either record.

## Results

Twenty planned runs ([`src/protocol.ts`](src/protocol.ts)), all synthetic, on the
Node durable engine. The baseline is Smithers' sealed-step cache: a run counts as
flagged when repeating the step misses. Two pilot runs gave identical detection.

|                                  | Affected flagged (12) | Unaffected flagged (8) |
| -------------------------------- | --------------------- | ---------------------- |
| Receipts                         | 12                    | 0                      |
| Cache, decision not declared     | 0                     | 0                      |
| Cache, declares the file read    | 6                     | 2                      |
| Cache, declares every record     | 10                    | 4                      |

The seven affected runs superseded before or during the run were stopped before
the write; the five superseded afterwards were found by the audit.

Added time, 160 records, median paired difference (bootstrap 95% interval):

|                 | Run 1                       | Run 2                        |
| --------------- | --------------------------- | ---------------------------- |
| One-second work | 0.8% (-0.9% to 1.6%)        | -0.1% (-1.1% to 0.7%)        |
| No work         | 5.6% (1.5% to 8.6%)         | 1.6% (-3.2% to 7.6%)         |

The shared machine's noise is larger than the effect. Timed alone, reloading 160
records and checking one receipt took a median 1.6 ms (95th percentile 3.2 ms).

Raw output is in [`results/`](results).

## Against the owner's criteria

The thresholds are imagined.

- **Go, 100% of affected and at most 5% of unaffected runs flagged:** met. With
  eight unaffected runs, zero flagged cannot establish a rate below 5%.
- **Go, under 2% added time:** met for a one-second step. Not shown for a flow
  that does no work.
- **Kill, the cache hash finds every affected run:** not met, but narrowly.
  Declaring every record finds all ten runs superseded after the read. It misses
  only the two that cite an already superseded record by number, and it also
  flags half the unaffected runs.
- **Kill, fewer than three real flows read decisions:** depends on what counts.

  | Flow under `.smithers/flows`                    | Reads                                             | Decision records? |
  | ----------------------------------------------- | ------------------------------------------------- | ----------------- |
  | `wrapped`                                       | `.smithers/wiki/decisions/*.md`, by memory default | yes               |
  | `memory/calibrate`                              | the same, while scoring past commits              | yes               |
  | `coding`                                        | notes a person accepted, minus superseded ones    | broadly           |
  | `commitment-verify`, `commitment-extract`       | commitments with `supersededBy`                   | broadly           |

  Strictly two, so the kill applies; broadly five. `.smithers/wiki/decisions`
  is empty at the pinned revision, and no flow reads the text of
  `apps/mvp/docs/decisions`. This was a source search, not run history.

## Limits

- The runs were written to exercise the link rules, so 12 of 12 shows the
  mechanism works, not how often real supersessions are found.
- An unlinked replacement under another topic is missed; a test records this.
- A decision reversed by editing its own record is only `edited`.
- Partial supersession is not modeled. Several real records are superseded "in
  part"; a receipt would flag every run that read them.
- Real records do not link consistently: in 11 superseding pairs sampled by hand
  from `apps/mvp/docs/decisions`, one lacks a link on the old record and two lack
  one on the new record. Those records are prose and would need a structured field.
- Another process can still supersede a decision between the check and the write.
