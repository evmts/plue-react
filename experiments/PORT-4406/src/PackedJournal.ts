/**
 * The journal, with packed runs behind the same `Journal` service.
 *
 * A live run goes straight to the current package: its reads and writes are the same statements as today. Only
 * when that package answers `compacted` is the run looked up in the segments. A read is then served from them; a
 * write puts the run back first, in its own transaction, so the current package judges fences, duplicates and
 * conflicts against the complete history it wrote.
 */

import * as DurableWriter from "@smthrs/database/DurableWriter"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { Journal, JournalEvent } from "../../../packages/smithers/flows/journal/src/index.ts"
import * as PackedHistory from "./PackedHistory.ts"
import type { Row } from "./SegmentFormat.ts"

const streamPage = 256

const decodeEntry = Schema.decodeUnknownEffect(JournalEvent.Entry)

const toEntry = (row: Row): Effect.Effect<JournalEvent.Entry, Journal.JournalError> =>
  Effect.try({
    try: () => ({
      runId: row.runId,
      seq: row.seq,
      eventId: row.eventId,
      sourceId: row.sourceId,
      sourceSeq: row.sourceSeq,
      emittedAtMs: row.emittedAtMs,
      eventType: row.eventType,
      payload: JSON.parse(row.payloadJson) as unknown,
      meta: JSON.parse(row.metaJson) as unknown
    }),
    catch: (cause) => cause
  }).pipe(
    Effect.flatMap(decodeEntry),
    Effect.mapError((cause) =>
      new Journal.JournalError({ code: "decode_failed", message: "could not decode a packed journal row", cause })
    )
  )

/** How the current package refuses work on a run whose rows it cannot find. */
const maybePacked = (cause: Journal.JournalError): boolean =>
  cause.code === "compacted" || cause.code === "invalid_event" || cause.code === "checkpoint_invalid"

export const make = Effect.gen(function*() {
  const inner = yield* Journal.Journal
  const history = yield* PackedHistory.PackedHistory
  const writer = yield* DurableWriter.DurableWriter
  /** Runs with entries queued by `emitDeferred`, which the next write of the run carries. */
  const deferred = new Set<JournalEvent.RunId>()
  /** Runs this process knows to be live. Another process may still pack one: see `asToday`. */
  const live = new Set<string>()
  /** Runs put back by a transaction that may yet roll back, which would leave them packed. */
  const returning = new Set<string>()
  history.onPacked((runIds) => runIds.forEach((runId) => live.delete(runId)))

  const isLive = (runId: string) =>
    Effect.suspend(() => {
      // The current package is the one that judges a malformed id.
      if (typeof runId !== "string" || live.has(runId)) return Effect.succeed(true)
      return history.packed(runId).pipe(
        Effect.map((packed) => {
          if (!packed && !returning.has(runId)) live.add(runId)
          return !packed
        }),
        // A closed or failing database is the current package's to report.
        Effect.catch(() => Effect.succeed(true))
      )
    })

  /** Puts a packed run back, and into the index a restarted journal reads from the live table. */
  const restore = (runId: JournalEvent.RunId) =>
    Effect.flatMap(Effect.suspend(() => history.thaw(runId)), (rows) => {
      if (rows === 0) return Effect.void
      returning.add(runId)
      return Effect.andThen(
        inner.recall?.(runId) ?? Effect.void,
        inner.whenCommitted(Effect.sync(() => {
          returning.delete(runId)
          live.add(runId)
        }))
      )
    })

  /** Runs a write with its run live, putting it back in the same transaction. */
  const thawed = <A, E, R>(runId: JournalEvent.RunId, write: Effect.Effect<A, E, R>) =>
    writer.write(
      restore(runId).pipe(
        Effect.andThen(write),
        Effect.tap(() => inner.whenCommitted(Effect.sync(() => deferred.delete(runId))))
      ),
      { partition: runId }
    ).pipe(
      Effect.catchIf(
        (cause): cause is DurableWriter.DatabaseError => cause instanceof DurableWriter.DatabaseError,
        (cause) =>
          Effect.fail(new Journal.JournalError({ code: "sink_failed", message: "journal transaction failed", cause }))
      )
    )

  /** Works as today, and once more through `again` if another process packed the run in the meantime. */
  const asToday = <A>(
    runId: JournalEvent.RunId,
    work: Effect.Effect<A, Journal.JournalError>,
    again: () => Effect.Effect<A, Journal.JournalError>
  ) =>
    Effect.catchIf(
      work,
      maybePacked,
      (cause) => Effect.flatMap(history.packed(runId), (packed) => packed ? again() : Effect.fail(cause))
    )

  const durable = <A>(runId: JournalEvent.RunId, write: Effect.Effect<A, Journal.JournalError>) =>
    Effect.suspend(() => {
      // Built only when used: a write to a live run costs what it costs today.
      const again = () => thawed(runId, write)
      if (deferred.has(runId)) return again()
      return Effect.flatMap(isLive(runId), (found) => found ? asToday(runId, write, again) : again())
    })

  /** For what is not a write itself. Only the first call for a run reads, as the lossy channel does today. */
  const ensureLive = (runId: JournalEvent.RunId) =>
    Effect.flatMap(isLive(runId), (found) => found ? Effect.void : restore(runId))

  const managed = <A>(runId: JournalEvent.RunId, work: Effect.Effect<A, Journal.JournalError>) =>
    Effect.andThen(ensureLive(runId), asToday(runId, work, () => Effect.andThen(restore(runId), work)))

  /** Writes what is still queued, each run's lossy events first, as the current package's own flush orders them. */
  const flushDeferred = Effect.suspend(() =>
    Effect.forEach([...deferred], (runId) =>
      Effect.ignore(inner.awaitRunDrained?.(runId) ?? Effect.void).pipe(
        Effect.andThen(thawed(runId, inner.transact(Effect.void, { partition: runId })))
      ), { discard: true })
  )

  const entries: Journal.Service["entries"] = (options) => {
    const read = (again: boolean): Effect.Effect<Journal.EntriesPage, Journal.JournalError> =>
      Effect.catchIf(
        inner.entries(options),
        (cause) => cause.code === "compacted",
        (cause) =>
          Effect.flatMap(history.page(options), (page) => {
            if (page !== undefined) {
              return Effect.map(Effect.forEach(page.rows, toEntry), (entries) => ({ entries, hasMore: page.hasMore }))
            }
            // Not packed: compacted for good, or put back between the two reads.
            return again ? read(false) : Effect.fail(cause)
          })
      )
    return read(true)
  }

  const stream: Journal.Service["stream"] = ({ afterSequence, runId }) =>
    Stream.suspend(() => {
      let cursor = afterSequence
      const at = () => cursor === undefined ? {} : { after: cursor }
      const track = (read: Stream.Stream<JournalEvent.Entry, Journal.JournalError>) =>
        Stream.tap(read, (entry) =>
          Effect.sync(() => {
            cursor = entry.seq
          }))
      const packed = track(Stream.paginate(undefined, () =>
        Effect.map(
          Effect.suspend(() => entries({ runId, limit: streamPage, ...at() })),
          (page) => [page.entries, page.hasMore ? Option.some(undefined) : Option.none()] as const
        )))
      // Follows the live run, and drops to the segments whenever a pass moved the rows it still needs.
      const follow: Stream.Stream<JournalEvent.Entry, Journal.JournalError> = track(
        Stream.suspend(() => inner.stream({ runId, ...(cursor === undefined ? {} : { afterSequence: cursor }) }))
      ).pipe(Stream.catchIf((cause) => cause.code === "compacted", () => Stream.concat(packed, follow)))
      return follow
    })

  yield* Effect.addFinalizer(() =>
    flushDeferred.pipe(Effect.catch((cause) => Effect.logWarning("packed journal final flush failed", cause)))
  )

  return Journal.make({
    ...inner,
    emitDurable: (input, owner) => durable(input.runId, inner.emitDurable(input, owner)),
    emitDurableUnfenced: (input) => durable(input.runId, inner.emitDurableUnfenced(input)),
    emitLossy: (input) =>
      Effect.flatMap(
        // What the package's index already holds is answered from it: SQL may be held by a fiber waiting for this one.
        Effect.suspend(() =>
          live.has(input.runId) ? Effect.succeed(true) : inner.recorded?.(input) ?? Effect.succeed(false)
        ),
        (known) => known ? inner.emitLossy(input) : Effect.andThen(ensureLive(input.runId), inner.emitLossy(input))
      ),
    ...(inner.emitDeferred === undefined ? {} : {
      emitDeferred: (input, owner) =>
        ensureLive(input.runId).pipe(
          Effect.andThen(inner.emitDeferred!(input, owner)),
          // Another process may pack the run before the write that carries this entry, so that write checks.
          Effect.tap(() => Effect.sync(() => deferred.add(input.runId)))
        )
    }),
    ...(inner.recall === undefined ? {} : {
      recall: (runId) => Effect.andThen(ensureLive(runId), inner.recall!(runId))
    }),
    transact: (effect, options) => {
      const runId = options?.partition as JournalEvent.RunId | undefined
      return runId !== undefined && deferred.has(runId)
        ? thawed(runId, inner.transact(effect, options))
        : inner.transact(effect, options)
    },
    flush: Effect.andThen(flushDeferred, inner.flush),
    // Never inside a transaction of ours: `compact` waits for the run's writers, and they would wait for it.
    checkpoint: (options, owner) => managed(options.runId, inner.checkpoint(options, owner)),
    compact: (options, owner) => managed(options.runId, inner.compact(options, owner)),
    latestCheckpoint: (runId) =>
      Effect.map(
        inner.latestCheckpoint(runId),
        Option.filter(({ state }) => JSON.stringify(state) !== PackedHistory.packedMarker)
      ),
    entries,
    stream,
    project: (projection, options) =>
      stream(options).pipe(
        Stream.scanEffect(() => projection.initial, (state, entry) =>
          Effect.suspend(() =>
            projection.reduce(state, entry)
          ).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause as Cause.Cause<never>)
                : Effect.fail(
                  new Journal.JournalError({
                    code: "projection_failed",
                    message: `projection ${projection.name} failed`,
                    cause
                  })
                )
            )
          ))
      ),
    ...(inner.heads === undefined ? {} : {
      heads: (runIds) =>
        Effect.gen(function*() {
          const heads = yield* inner.heads!(runIds)
          const missing = heads.flatMap(({ maxSeq, runId }) => maxSeq === null ? [runId] : [])
          if (missing.length === 0) return heads
          const tails = yield* history.tails(missing)
          return heads.map((head) => ({ ...head, maxSeq: head.maxSeq ?? tails.get(head.runId) ?? null }))
        })
    })
  })
})

/** Wraps the journal in context; needs the same SQL client and durable writer that journal uses. */
export const layer = Layer.effect(Journal.Journal, make)
