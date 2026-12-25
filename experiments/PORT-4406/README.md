# PORT-4406: keep every run's history, at a size nobody has to delete

An experiment beside `@smthrs/journal`. Nothing in the package or its consumers changes.

## The job

A workspace's journal is the only account of what an agent did to a repository. Replaying, forking, auditing and
debugging a run all read it. The person who owns that workspace wants to keep it, and today has two ways to stop the
file growing, both of which destroy it:

- `gc` deletes finished runs outright. `Retention.ts` in `engine-store` says why: nothing forgets on its own, so the
  file only grew.
- `Journal.compact` replaces a run's events with a checkpoint. Replay then answers "history below that checkpoint no
  longer exists". It still keeps an identity record for every deleted event, so its file keeps growing too. It needs the
  run's owner, and a finished run has none, so nothing calls it for finished runs.

## The result

`pack` moves idle runs, whole, into compressed column segments in the same SQLite file. Every event stays readable
through the same `Journal` service. On two of the three corpora it takes less space than `compact` needs after deleting
those events.

| Corpus                               | Design           |  File KiB | History bytes per event | Events read back identical |
| ------------------------------------ | ---------------- | --------: | ----------------------: | -------------------------: |
| Real engine, 200 short runs          | today            |     4,240 |                   1,096 |             3,000 of 3,000 |
|                                      | today, compacted |     2,968 |                     638 |                 0 of 3,000 |
|                                      | row store        | (912) [1] |                     311 |             3,000 of 3,000 |
|                                      | **packed**       | **1,264** |                  **81** |             3,000 of 3,000 |
| Synthetic agent traces, 60 long runs | today            |    72,096 |                   1,880 |           39,250 of 39,250 |
|                                      | today, compacted |    21,084 |                     549 |                0 of 39,250 |
|                                      | row store        |  (14,540) |                     379 |           39,250 of 39,250 |
|                                      | **packed**       | **4,052** |                 **105** |           39,250 of 39,250 |
| Random text, the worst case          | today            |     3,656 |                   1,240 |             3,000 of 3,000 |
|                                      | today, compacted |   **736** |                 **243** |                 0 of 3,000 |
|                                      | row store        |   (2,520) |                     860 |             3,000 of 3,000 |
|                                      | packed           |     2,108 |                     711 |             3,000 of 3,000 |

[1] The row store holds history only. The other files also hold the engine's other tables, which nothing here shrinks.

`compact` was run at each run's last event. Files are measured after `VACUUM`; without it the freed pages are reused but
the file does not shrink.

What it costs, on the agent corpus (runs of about 654 events, median and range in ms, 15 interleaved repeats, a shared
4-core machine at load 7 to 9):

| Job                                    |             Today |              Packed |
| -------------------------------------- | ----------------: | ------------------: |
| Durable write to a live run            | 1.46 [1.26..1.84] |   1.50 [1.24..2.19] |
| Lossy write to a live run              | 0.24 [0.20..0.32] |   0.25 [0.21..0.48] |
| 100 events mid-run, first read         | 2.49 [1.45..6.05] |  7.67 [3.90..16.18] |
| Every model reply of a run, first read | 1.07 [0.93..1.82] | 10.77 [7.16..40.06] |
| A whole run, first read                | 8.42 [7.04..13.9] | 23.05 [11.36..38.1] |
| A whole run, read again                | 10.1 [6.96..14.7] |   6.20 [4.82..13.2] |
| First write to a packed run            | 2.05 [1.48..5.70] | 47.92 [42.07..64.8] |

An earlier run of the same benchmark at load 9 gave 11.67 and 19.01 for the first two packed reads and 72.02 for the
first write. Over three runs, packing all 39,250 events took 3.8 to 4.9 s, and the longest write
transaction held the file for 27 to 49 ms.

## Three options

1. **Today.** Keep everything at about 1 to 2 KB an event, or delete it.
2. **The best row store found** (`bench/RowStore.ts`). Interned names, no redundant indexes, and each body deflated
   against a shared dictionary. It keeps replay and reads fast, but one row per event leaves it 3.6 to 3.8 times larger
   than packed on realistic data. It would also change the table every live write and every direct reader uses.
3. **Packed history** (`src/`). Events of one kind differ only in their values, so shapes are stored once and values as
   columns. Live runs keep today's table and today's speed.

## How it stays safe

- A run is wholly live or wholly packed. One transaction deletes the live rows and commits the segment, and it compares
  the rows the `DELETE` returned with the segment decoded again. Any difference rolls it back.
- A packed run carries a checkpoint, so code that knows nothing of segments gets the package's typed `compacted`
  refusal, never a short page. Triggers refuse writes and rewinds that skip the thaw.
- The first write to a packed run puts its rows back in that write's transaction. The current package then judges fences
  and duplicates against the rows it wrote.
- Segments are checked against a SHA-256 checksum when read. A damaged one fails with `decode_failed`.

## Run it

From a checkout with dependencies installed, in `experiments/PORT-4406`:

```sh
npx tsc -p tsconfig.json
npx vitest run                               # 28 tests
SEEDS=60 FIRST_SEED=100 npx vitest run test/journal.test.ts
KILLS=60 npx vitest run test/crash.test.ts --testTimeout=170000
node demo.ts
node bench/bench.ts /tmp/some-directory sizes
node bench/bench.ts /tmp/some-directory times
```

From the repository root, the journal package's own unmodified suite against the packed journal:

```sh
npx vitest run --config experiments/PORT-4406/test/suite.config.ts
```

1,269 of its 1,271 tests pass. The two that fail count SQL statements: the first time a process touches a run it makes
one extra indexed read, to learn whether the run is packed.

With `PACK_EAGERLY=1` every run is packed before every call, which no real schedule would do. Then 23 fail. 13 read the
live table with their own SQL, 7 check statement counts, page counts or a query plan, and 1 parks the pack's own query.
1 rewrites a packed run directly and meets the guard, and 1 packs a run while its own compaction is in flight.

## What the tests found

- **In the current package.** After a resend that matches a stored event by `dedupe: "identity"` but carries other
  content, `emitLossy` refuses the stored event itself with `idempotency_conflict` until the process restarts. The
  durable channel answers `Duplicate`. `rememberCommitted` in `SqlJournal.ts` keeps the caller's content for a duplicate
  instead of the stored row's. `test/journal.test.ts` pins it. It is not fixed here.
- **In this experiment, now fixed.** The package's suite caught two deadlocks the wrapper added: `compact` waiting
  inside a transaction, and a first lossy write reading SQL that a waiting fiber held. It also caught a run ending at
  the largest sequence number, which could be packed but not read.

## Limits

- The corpora are synthetic, and the text in them repeats more than real prose may. The ratio on a real workspace is not
  measured, and the random corpus shows how far it can fall.
- The first write to a packed run costs time in proportion to the run: about 0.1 ms an event, holding the write lock.
- A thaw inserts rows again, and `run-store`'s progress trigger counts that as the run making progress.
- Runs with recent events are never packed. A run that already has its own checkpoint is skipped.
- Code that reads `flows_journal_events` with its own SQL sees a packed run as having no events. That includes fork,
  rewind and lineage in `time-travel`, `RunInspection`, `StepCacheFold`, `DeferredClockFold` and `RetentionOps` in
  `engine-store`, `SqlControlRuntime`, and the CLI's `Verify` and `RunTiming`. Each needs porting, or `thaw` first.
- A lossy event accepted just as another process packs its run is reported as a `compacted` loss.
- Kills were `SIGKILL` of a process. Power loss was not tested.
- SQLite only, on Node 22.24. The repository asks for 26.15.1. Postgres was not tried.

## Decision: EXPERIMENT

Run `bench/bench.ts` on copies of three real workspace files of at least 50,000 events.

- **SWITCH** if, on all three, packed history takes at most 1/8 of today's bytes per event and no more than `compact`
  keeps, 95% of first pages take under 50 ms, the longest run thaws in under 250 ms, and the direct SQL readers above are
  ported.
- **STAY** if any file packs worse than 1/4, or any event reads back different.
