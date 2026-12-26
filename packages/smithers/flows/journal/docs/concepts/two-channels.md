---
title: "The two channels"
description: "Why the journal has a lossless lifecycle channel and a lossy telemetry channel, what each receipt means, and why sequence gaps are valid."
sidebar:
  order: 1
---

The journal has one table and two ways into it. The split is deliberate: a
lifecycle fact and a telemetry sample have different costs when they are lost,
so they get different guarantees and the caller picks.

## The durable channel

`emitDurable(input, owner)` and `emitDurableUnfenced(input)` open a write
transaction inline, allocate the sequence inside it, insert the row, and return
only after the transaction commits. The returned `seq` is therefore already on
disk.

The receipt type says the rest. `DurableReceipt` is `Accepted | Duplicate`, so
a dropped lifecycle event is unrepresentable: the write commits, collapses onto
an identical earlier write, or fails with a typed `JournalError`.

Use this channel for anything a run's correctness depends on. A durable
boundary must not advance a run or expose its result until the lifecycle entry
that describes the move has committed.

## The lossy channel

`emitLossy(input)` validates the event, allocates its sequences from an
in-memory clock, and hands it to a bounded queue that one scoped writer drains
in batches. The call returns before SQL commits. Its `seq` is provisional until
commit; `sourceSeq` remains the stable producer identity.

`EmitReceipt` is `Accepted | Duplicate | Dropped`, and which of those you can
see depends on the layer's `overflow` policy:

| `overflow`    | A full queue produces                                                |
| ------------- | -------------------------------------------------------------------- |
| `reject`      | a `queue_overflow` failure                                           |
| `drop-newest` | a `Dropped` receipt for the event just offered                       |
| `drop-oldest` | an `Accepted` receipt whose `evicted` field counts what it displaced |

Use this channel for telemetry: spans, progress, per-frame samples. A process
crash can lose an accepted but unwritten entry, and that is the trade the
channel exists to make.

`emitLossy` opens no transaction and performs no deduplication lookup in SQL.
New allocation is read-free only when its allocation floors are warmed. On a cold
run, it reads `MAX(seq) + 1` from the run's durable entries. If `sourceSeq` is
omitted and the producer floor is uncached, it also reads
`MAX(source_seq) + 1` for `(runId, sourceId)`. An explicit `sourceSeq` avoids
the producer-floor read, but does not warm the run floor by itself.

Journals sharing a SQL client coordinate pending lossy reservations. Once a
batch settles, the next implicit allocation checks SQL again for other writers.
Simultaneous admissions on separate clients can read the same floor. Use a
distinct `sourceId` per concurrent producer or coordinate explicit `sourceSeq`
values across those clients.

A retained duplicate needs no allocation floors and returns from the identity
cache even when those floors are cold. For a new admission, cold floor reads
run outside the run permit. Admission then checks the compaction gate,
rechecks the producer identity, and takes the maximum of each read floor and
its current in-memory floor before reserving sequences. A batch holding the
database transaction can therefore drain while a new producer waits for SQL.
Top-level compaction drains accepted work with admission open, then acquires
its SQL transaction before its run locks. It checks the drain again before closing the
admission gate and reading the checkpoint. If work arrived while it waited for
SQL, compaction releases the transaction and drains again. It never holds a run
permit or a closed gate while waiting for a database connection. Producers in
an enclosing transaction can therefore finish admission and release SQL before
compaction closes the gate. Continuous admissions can postpone compaction until
the run drains; accepted work takes precedence over truncation.

Compaction inside an enclosing managed or raw SQL transaction already owns the
connection. It cannot wait for the queued writer. Instead, it inserts this run's
pending lossy entries inline before truncation, including the batch waiting for
SQL. It uses the same transactional insert path as the batch writer. Queue
settlement stays with that writer: an outer rollback leaves the entries queued,
and an outer commit makes their later batch attempts collapse by identity.
Managed transactions publish only after the outer commit; raw SQL transactions
leave replay authoritative, as with durable emits.

A pending reservation below the chosen checkpoint moves above the durable tail
when inserted inline. It survives replay after the checkpoint, with unchanged
producer identity and content checks. Reservations below a previously compacted
floor retain the existing loss behavior. Durable writers register as active
only after acquiring SQL; a writer waiting for the compactor's connection has
allocated no canonical sequence and inserts above the surviving tail later.

Inside `Journal.transact` or `DurableWriter.write` using the same SQL client,
these floor reads join the caller's transaction. A raw `sql.withTransaction`
on that client also supplies the read transaction, but lossy admission remains
a separate queued write: it is not atomic with the caller's commit or rollback.
For atomic state and event writes, use
[`transact` with `emitDurable`](../guides/commit-state-and-entry.md).

If another transaction holds the shared connection without passing its SQL
transaction context to the admission, a cold floor read can wait on that
connection while its holder waits on the caller. Only warmed allocations avoid
that read dependency. Admit outside that transaction when the required floors
may be cold, including after truncation invalidates them. Do not wait for
`flush` while holding a transaction the queued writer needs.

## Flushing queued entries

`flush` waits for queued lossy entries and commits deferred lifecycle entries.
An ordinary durable write already waits for commit unless it joins an outer
transaction.

A producer still waiting for a cold allocation-floor read has not queued an
entry. Await its `emitLossy` receipt before flushing to cover that entry. If
the journal closes during this admission wait, the emit fails with
`journal_closed` after the wait instead of offering to the closed queue.

A batch the writer cannot persist is lost and reported once: to the `flush`
waiters that covered it, to live `stream` consumers of a run that lost an entry
and were following at the time, and, if nobody was waiting, to the next
`flush`. A loss in one run never ends another run's `stream`. The writer fiber
survives the failure. Entries queued behind the lost batch stay outstanding, so
a later `flush` still waits for them rather than vouching for unpersisted work.

Never call `flush` inside `transact`. It waits on the queued writer while your
transaction holds the write lock the writer needs.

## Two sequence domains

Every admitted event gets two numbers, and they answer different questions.

- `seq` is the run's canonical durable order. Replay, paging, streams, and
  projections all use it, and it is shared by both channels: a durable entry
  and a lossy entry from the same run interleave in one history.
- `sourceSeq` is per `(runId, sourceId)`. It identifies a producer's retries
  and is the idempotency key. A producer may supply its own; otherwise the
  journal allocates the next one.

## Commit ordering

Both channels allocate canonical `seq` inside the write transaction, above the
run's committed tail. The lossy writer uses its admission reservation as a
minimum. If a durable commit or another journal instance overtakes that
reservation, the queued entry moves forward when it commits. For example,
lossy admission `0`, followed by durable commit `1`, commits the lossy entry at
`2`. Replay and followers then deliver `1, 2`.

The durable tail is therefore a committed-prefix watermark: a pending entry
cannot later commit below it. Readers can advance to the last returned row
without skipping later commits, including commits from independent connections.
No persisted reservation or local pending-writer registry is needed.

Use committed entries or committed duplicate receipts for paging and checkpoint
cursors. An `Accepted` lossy receipt or a pending `Duplicate` carries the
provisional reservation, not a durable cursor. `sourceSeq` and event identity do
not change when the canonical sequence moves. The compaction guard still drops
queued reservations at or below an already compacted boundary and reports the
loss through `flush`.

## Gaps are valid

A rejected or dropped admission still consumes both allocations. Allocation is
`MAX(seq) + 1` and replay is `ORDER BY seq`, so nothing reads a gap as
anything: a missing number is not a missing entry, and no reader should treat
it as one.

The one receipt that consumes neither allocation is a `Duplicate` the
in-process producer index still holds. It returns the original event's
`seq`, provisional while pending and canonical after commit.

## Where the durable channel is fenced

`emitDurable` requires an `OwnerId` and refuses to write behind a live
successor. That is the subject of [the owner fence](./owner-fence.md).
`emitDurableUnfenced` is the same durability with no fence, for an admission
that is genuinely ownerless.
