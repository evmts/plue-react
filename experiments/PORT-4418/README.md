# PORT-4418: failed runs by cause

**Decision: STAY on the current store.** Answer "what is broken, and what do I
resume?" with plain SQL over the rows `@smthrs/run-store` already keeps. The
separate, incrementally maintained cause index built here gives the same
answers. It is quicker only where plain SQL is already quick enough, so it is
not worth adopting at the sizes measured.

## The job

Someone comes back to a list of failed runs. They need to know how many
problems there are, what each has in common, whether it is still happening,
and which runs to resume once it is fixed.

Today every list shows runs, and none says why a run failed. `RunCatalogRead`
and `RunInspection.list` return no failure; the message is only in
`RunInspection.inspect`, one run at a time. Nothing says that a failed run has
already been retried either. So people open failures one by one, and resume by
hand.

The product this aims at is one row per problem: its count, first and last
time, what its runs share that healthy runs do not, the last good run before
it, and the exact runs nobody has retried yet. Fix it once, resume that set.

## Three approaches

| | A: today | B: best on the current stack | C: a different design |
| --- | --- | --- | --- |
| Source | `src/Today.ts` | `src/IndexedSql.ts` | `src/CauseIndex.ts` |
| How | The published `RunCatalogRead` and `RunInspection`: list failed runs, open each, group by exact message | Three extra indexes on `flows_runs`; a process reads the failures once, then only what `RunChangeFeed` says changed | An inverted index, cause to runs, in its own tables, updated with retractions from `RunChangeFeed` |
| Says what is left to resume | No | Yes | Yes |
| Says what the runs share | No | Yes | Yes |
| Facets | None | JSON paths, fixed when the index is made | Any function of the run |

B and C share `src/Fingerprint.ts`, which masks what varies between
occurrences of a problem and joins messages that differ in one often-changing
word, and `src/Failure.ts`, which compares a cause's runs with other runs of
the same flows.

C respects the flows rules: it uses the injected connection and the engine's
own change feed, and adds no fiber, queue, command ledger or lease. A page of
changes, its counters and the position reached commit together. Neither B nor C
edits an existing migration. Runs stored before `failure` was recorded are
still counted, under their closed error code and with none of their text.

## Results

Node 26.15.1, SQLite 3.54.1, 4 cores at 2.3 GHz, a **shared machine with a load
average of 13 to 18**, so compare columns, not absolute times. Approaches took
turns on the same rows. Milliseconds are median (p95). "Rows" counts every run,
children and retries included. A was sampled 3 times per cell, B and C 10 to
60 times.

### Latency

| Store | Question | A | B | C |
| --- | --- | --- | --- | --- |
| 3,574 rows, 160 failed | First answer, nothing remembered | 70 (100) | 3.9 (20) | 2.5 (6.8) |
| | After more runs settle | 57 (73) | **2.7 (5.0)** | 7.6 (15) |
| | What the runs share | cannot | 7.9 (12) | 0.8 (1.6) |
| 23,674 rows, 1,060 failed | First answer | 458 (745) | 21 (35) | 9.3 (26) |
| | After more runs settle | 263 (305) | **6.4 (13)** | 8.5 (16) |
| | What the runs share | cannot | 30 (38) | 2.1 (6.9) |
| 113,007 rows, 5,060 failed | First answer | 2,403 (2,888) | 120 (140) | 16 (27) |
| | After more runs settle | 1,829 (2,104) | 16 (30) | 13 (23) |
| | What the runs share | cannot | 180 (269) | 1.7 (15) |
| 5,807 rows of 40 kB state, 260 failed | First answer | 221 (260) | 7.0 (15) | 3.0 (10) |
| | After more runs settle | 205 (208) | **4.8 (16)** | 15 (27) |
| | What the runs share | cannot | 20 (35) | 0.8 (7.6) |
| 23,674 rows, every message different | First answer | 429 (561) | 31 (70) | 21 (51) |
| | After more runs settle | 407 (421) | **24 (41)** | 32 (57) |

At 113,007 rows C takes 11.8 s to build and 15.7 MB; B's indexes take 1.1 s and
11.1 MB.

B was then timed alone, reading only, on a store grown further (25 rounds, load
average 4 to 5). At 223,334 rows with 10,000 failed, its first answer takes 79
(247) and what the runs share takes 169 (504). **That second p95 is where B
reaches the threshold below**, on this machine. C was not measured at that size:
the disk allowance was used up.

### Cost to the engine

Runs settled one after another through the real `RunStore` while a page
refreshes every 200 ms on the same connection, from a 20,000-run store. Median
runs settled per second over 6 turns of 150 (lowest to highest):

| Stored state | No page | A | B | C |
| --- | --- | --- | --- | --- |
| 1 kB | 132 (67 to 148) | 60 (50 to 73) | 114 (73 to 135) | 115 (94 to 143) |
| 40 kB | 91 (77 to 96) | 56 (43 to 65) | 85 (72 to 99) | 86 (73 to 93) |

B and C cost the same. Their 5 to 14% drop is within the spread between turns,
so it is not established. Polling A costs 38 to 55%. No product screen polls A
today; it is the only way to compose this answer from published reads.

### Accuracy

Failures were provoked for real (files, sockets, V8, SQLite, zlib, schemas,
child processes) or, where marked in `bench/Corpus.ts`, written in the style of
a service that cannot be called here. Scores are over pairs of failures.
`src/Fingerprint.ts` was frozen before the held-out set was written
(SHA-256 `3cb553c5…`, printed by the benchmark). The same author wrote both.

| Grouping | Development F1 | Held-out precision / recall / F1 | Held-out groups for 23 causes |
| --- | --- | --- | --- |
| Fingerprint (B and C) | 1.000 | 1.000 / 0.912 / **0.954** | 96 |
| Today: exact message | 0.673 | 1.000 / 0.392 / 0.564 | 552 |
| Today: error tag | 0.732 | 0.463 / 1.000 / 0.633 | 13 |
| Fingerprint without joining names | 0.952 | 1.000 / 0.653 / 0.790 | 294 |
| Control: causes shuffled | 0.069 | 0.041 / 0.037 / 0.039 | 96 |
| Control: every message masked | 0.773 | 0.692 / 1.000 / 0.818 | 19 |

The step and tag alone, with every message masked, already score 0.818. What the
message adds is precision: no two causes are joined.

On the 113,007-row store the known 37 causes read as 109 rows, against 784 by
exact message and 5,060 runs today.

**Adverse messages break it.** When the word that differs is the cause (eight
missing properties in one step) or the message names nothing ("fetch failed"
from two services), precision falls to 0.144, worse than exact messages
(0.830). A resume button must therefore show the messages it covers, and must
not resume a joined cause without confirmation.

### Correctness and controls

- Both approaches equal, field by field, a slow oracle that reads every stored
  run, and each other on all 990 comparisons made during the timings. The oracle
  shares the fingerprint and the facet statistics with them, so it checks the
  selecting, counting and updating, not those two.
- 400 random operations through the real `RunStore`, with retries, deletions and
  heartbeats, leave C identical to an index rebuilt from nothing.
- A process catching C up was killed with SIGKILL before each of its 24
  statements, and 12 times from outside at random moments. All 36 recovered to
  exactly the right counts. **Control:** with the shared transaction removed, 5
  of 26 kills left wrong counts, so the check can fail.
- Two processes catching up one store at once count every run once.
- A cause planted in one region is explained by that region and nothing else.
- B's full reads are checked, in SQLite's compiled programs, never to open a
  run's stored state, so B is measured at its best.

### Demo

`demo/Demo.ts` is an incident on the real engine. Forty orders run and 20 fail.
Triage shows two causes, each with its region. Payments is repaired and that
cause is resumed with the engine's own `Flow.retryFrom`, in a process killed by
SIGKILL after 3 of 10 retries have started. A second process finishes them:
10 retries, all completed, no order retried twice, no completed step run again,
and the other cause's 10 runs untouched. It passes on B and on C.

## Decision and threshold

STAY. C is the more ambitious design and does not make a better product: the
same answers, no better live refresh, the same cost to the engine, and first
answers and explanations that plain SQL already gives in under 0.3 s up to
113,007 rows. The one real store this package's notes describe kept 258 runs
(`run-store/test/LineageRead.md`).

- **Switch to C** if, on a copy of a real store, B's p95 for the first answer or
  for what the runs share exceeds 500 ms while C stays under 100 ms, or if hosts
  need facets that JSON paths cannot express.
- **Ship B's view** only if, on at least 200 hand-labelled failures from at
  least three real stores, precision is at least 0.98 and F1 at least 0.90. If
  precision misses, list causes but offer no resume for joined ones.

## Limits

- Stores are synthetic, with states shaped like the engine's and known causes.
  No real user's failures were available, so accuracy on them is unmeasured.
- SQLite only. C is written for both databases but was never run on PostgreSQL
  (it could not be started here). B's indexes are SQLite-only.
- A cause's id comes from its text, so it changes when messages are joined. An
  old id is refused, never answered with fewer runs.
- A root whose child failed is grouped by the child's failure. Resuming it needs
  the root's own failing step, which the demo does not cover.
- C at more than 113,007 rows is unmeasured, so the switch below 100 ms is
  expected from its flat timings, not shown.
- The view has no interface here: these are reads, not a screen.

## Run it

Needs Node 26 and, in a `node_modules` above this directory, version
`1.0.0-rc.29` of `@smthrs/{crypto,database,engine-store,flows,journal,platform-node,run-store}`,
`effect@4.1.1`, `fast-check@5.0.1`, `typescript@5.9.3` and `@types/node@26`.
Everything is written under `TMPDIR` or the paths given, and left there.

```sh
node --no-warnings --test 'test/*.test.ts'                   # about 3 minutes
tsc -p tsconfig.json
node --no-warnings bench/Accuracy.ts results/accuracy.json
node --no-warnings bench/Scale.ts $TMPDIR/a.db 2000 1000 results/scale-2000.json
node --no-warnings bench/Scale.ts $TMPDIR/b.db 20000 1000 results/scale-20000.json
node --no-warnings bench/Scale.ts $TMPDIR/c.db 100000 1000 results/scale-100000.json
node --no-warnings bench/Scale.ts $TMPDIR/d.db 4000 40000 results/scale-4000-40kB.json
node --no-warnings bench/Scale.ts $TMPDIR/e.db 20000 1000 results/scale-20000-unique.json unique
node --no-warnings bench/Limit.ts results/limit.json $TMPDIR/b.db $TMPDIR/c.db
node --no-warnings bench/Live.ts $TMPDIR/live.db $TMPDIR results/live.json
node --no-warnings demo/Demo.ts $TMPDIR/demo sql results/demo-sql.json
```

`Scale.ts` settles 1,200 more runs while it measures, which is why the stores
above are larger than their arguments.
