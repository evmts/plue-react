/**
 * Where packed runs live, and the three operations that move them.
 *
 * A run is either live, in `flows_journal_events`, or packed, in segments: never both, and never neither. `pack`
 * and `thaw` move a whole run in one transaction and change nothing its history says, so they need no owner, no
 * checkpoint and no captured replay state: the things `Journal.compact` asks for because it destroys what it moves.
 */

import * as DurableWriter from "@smthrs/database/DurableWriter"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Semaphore from "effect/Semaphore"
import * as SqlClient from "effect/sql/SqlClient"
import { Journal } from "../../../packages/smithers/flows/journal/src/index.ts"
import * as SegmentFormat from "./SegmentFormat.ts"
import type { Row } from "./SegmentFormat.ts"

export interface PackOptions {
  /** Runs whose newest event is older than this epoch millisecond are packed. */
  readonly idleBefore: number
  readonly rowsPerSegment?: number
}

export interface PackReport {
  readonly runs: number
  readonly rows: number
  readonly bytes: number
  /** Runs left live: one that changed under the pass, or one whose segment did not give its rows back. */
  readonly kept: ReadonlyArray<{ readonly runId: string; readonly reason: "changed" | "lossy" }>
}

export interface Page {
  readonly rows: ReadonlyArray<Row>
  readonly hasMore: boolean
}

export interface Service {
  readonly pack: (options: PackOptions) => Effect.Effect<PackReport, Journal.JournalError>
  /** Puts a run back in the live table, byte for byte. Joins the caller's write transaction if there is one. */
  readonly thaw: (runId: string) => Effect.Effect<number, Journal.JournalError>
  /** Erases a packed run, and rewrites the segments that held it. */
  readonly forget: (runId: string) => Effect.Effect<void, Journal.JournalError>
  readonly packed: (runId: string) => Effect.Effect<boolean, Journal.JournalError>
  /** One page of a packed run, or `undefined` for a run that is not packed. */
  readonly page: (options: Journal.EntriesOptions) => Effect.Effect<Page | undefined, Journal.JournalError>
  /** The newest sequence of each run that has one, live or packed, read in one statement. */
  readonly tails: (runIds: ReadonlyArray<string>) => Effect.Effect<ReadonlyMap<string, number>, Journal.JournalError>
  /** Calls `listener` with the runs each pack of this process moves, so a caller can forget they were live. */
  readonly onPacked: (listener: (runIds: ReadonlySet<string>) => void) => void
}

export class PackedHistory extends Context.Service<PackedHistory, Service>()("experiments/PORT-4406/PackedHistory") {}

/**
 * The checkpoint state that marks a run as packed, and the one record that makes it so: deleting it, as retention
 * does, drops the run. A reader that has never heard of segments sees a compacted run and gets the typed
 * `compacted` refusal it already handles, never a shortened history.
 */
export const packedMarker = JSON.stringify({ _tag: "PackedHistory" })

/** Twice this packs 4% tighter and doubles the cost of a first read. */
const defaultRowsPerSegment = 512
/** Bounds the memory one segment takes to build, since a single entry may be 2 MiB. */
const maxSegmentText = 8 * 1024 * 1024
/** A segment this small is worth refilling on the next pass. */
const smallSegmentBytes = 64 * 1024
const readPage = 64
const insertPage = 256
const cachedSegments = 8
const cachedIndexes = 256
const attempts = 5

/** A run's stretch of rows inside one segment. */
interface Extent {
  readonly runId: string
  readonly firstSeq: number
  readonly lastSeq: number
  readonly segmentId: number
  readonly firstRow: number
  readonly rowCount: number
}

interface Sealed {
  readonly segmentId: number
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly checksum: string
  readonly rowCount: number
  readonly parts: ReadonlyArray<Extent & { readonly fingerprint: string }>
}

/** Rows that leave the segment they are in for a fuller one. */
interface Moved {
  readonly segmentId: number
  readonly extents: ReadonlyArray<Extent>
  readonly rows: ReadonlyArray<Row>
}

const failure = (code: Journal.JournalErrorCode, message: string) => (cause?: unknown): Journal.JournalError =>
  cause instanceof Journal.JournalError
    ? cause
    : new Journal.JournalError({ code, message, ...(cause === undefined ? {} : { cause }) })

/** Why a batch was rolled back, and which run to leave out of the next attempt. */
class LeftOut {
  readonly _tag = "LeftOut"
  readonly runId: string
  readonly reason: "changed" | "lossy"
  constructor(runId: string, reason: "changed" | "lossy") {
    this.runId = runId
    this.reason = reason
  }
}

/** A segment a concurrent pass replaced between two reads. */
class Replaced {
  readonly _tag = "Replaced"
}

const inOrder = (left: Row, right: Row): number =>
  left.runId === right.runId ? left.seq - right.seq : left.runId < right.runId ? -1 : 1

const sha256 = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    (byte) => byte.toString(16).padStart(2, "0")
  ).join("")

/** Every field of every row, in order. Equal fingerprints are what allows a live row to be deleted. */
const fingerprint = (rows: ReadonlyArray<Row>): Promise<string> =>
  sha256(new TextEncoder().encode(JSON.stringify(rows.map((row) => [
    row.runId,
    row.seq,
    row.eventId,
    row.sourceId,
    row.sourceSeq,
    row.emittedAtMs,
    row.eventType,
    row.payloadJson,
    row.metaJson
  ]))))

const toColumns = (row: Row): Record<string, unknown> => ({
  run_id: row.runId,
  seq: row.seq,
  event_id: row.eventId,
  source_id: row.sourceId,
  source_seq: row.sourceSeq,
  emitted_at_ms: row.emittedAtMs,
  event_type: row.eventType,
  payload_json: row.payloadJson,
  meta_json: row.metaJson
})

const textOf = (row: Row): number => row.payloadJson.length + row.metaJson.length

const rowsOf = (
  segment: SegmentFormat.Segment,
  extent: Pick<Extent, "firstRow" | "rowCount">
): ReadonlyArray<Row> => Array.from({ length: extent.rowCount }, (_, at) => segment.row(extent.firstRow + at))

/** A bounded map that forgets the entry used longest ago. Segments never change, so an entry never goes stale. */
const recent = <A>(bound: number) => {
  const held = new Map<number, A>()
  return {
    get: (key: number): A | undefined => {
      const value = held.get(key)
      if (value !== undefined) {
        held.delete(key)
        held.set(key, value)
      }
      return value
    },
    put: (key: number, value: A): void => {
      held.set(key, value)
      if (held.size > bound) held.delete(held.keys().next().value!)
    }
  }
}

export const make = (options: { readonly encode?: typeof SegmentFormat.encode } = {}) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const writer = yield* DurableWriter.DurableWriter
    const packing = yield* Semaphore.make(1)
    const encode = options.encode ?? SegmentFormat.encode
    const segments = recent<SegmentFormat.Segment>(cachedSegments)
    const indexes = recent<SegmentFormat.Index>(cachedIndexes)
    const listeners: Array<(runIds: ReadonlySet<string>) => void> = []

    yield* Effect.forEach([
      sql`CREATE TABLE IF NOT EXISTS flows_history_segments (
        segment_id INTEGER PRIMARY KEY,
        row_count INTEGER NOT NULL,
        checksum TEXT NOT NULL,
        data BLOB NOT NULL
      )`,
      sql`CREATE TABLE IF NOT EXISTS flows_history_extents (
        run_id TEXT NOT NULL,
        first_seq INTEGER NOT NULL,
        last_seq INTEGER NOT NULL,
        segment_id INTEGER NOT NULL,
        first_row INTEGER NOT NULL,
        row_count INTEGER NOT NULL,
        PRIMARY KEY (run_id, first_seq)
      ) WITHOUT ROWID`,
      sql`CREATE INDEX IF NOT EXISTS flows_history_extents_segment_idx ON flows_history_extents (segment_id)`,
      // The refusal the journal's own dedup guard uses: the insert returns no row, and the writer reports `compacted`.
      sql`CREATE TRIGGER IF NOT EXISTS flows_history_insert_guard BEFORE INSERT ON flows_journal_events
        WHEN EXISTS (SELECT 1 FROM flows_history_extents WHERE run_id = NEW.run_id)
        BEGIN SELECT RAISE(IGNORE); END`,
      // A rewind archives live rows and would find none.
      sql`CREATE TRIGGER IF NOT EXISTS flows_history_rewind_guard BEFORE INSERT ON flows_journal_generations
        WHEN EXISTS (SELECT 1 FROM flows_history_extents WHERE run_id = NEW.run_id)
        BEGIN SELECT RAISE(ABORT, 'this run is packed; thaw it before rewriting its history'); END`,
      sql`CREATE TRIGGER IF NOT EXISTS flows_history_unmark AFTER DELETE ON flows_journal_checkpoints
        WHEN OLD.state_json = '${sql.literal(packedMarker)}'
        BEGIN DELETE FROM flows_history_extents WHERE run_id = OLD.run_id; END`
    ], (statement) => statement).pipe(Effect.mapError(failure("sink_failed", "could not install packed history")))

    const reading = failure("read_failed", "packed history read failed")
    const writing = failure("sink_failed", "packed history write failed")
    const damaged = (segmentId: number) => failure("decode_failed", `history segment ${segmentId} is damaged`)

    const extentColumns = sql.literal(`run_id AS "runId", first_seq AS "firstSeq", last_seq AS "lastSeq",
      segment_id AS "segmentId", first_row AS "firstRow", row_count AS "rowCount"`)
    const rowColumns = sql.literal(`run_id AS "runId", seq, event_id AS "eventId", source_id AS "sourceId",
      source_seq AS "sourceSeq", emitted_at_ms AS "emittedAtMs", event_type AS "eventType",
      payload_json AS "payloadJson", meta_json AS "metaJson"`)

    const extentsOf = (runId: string) =>
      sql<Extent>`SELECT ${extentColumns} FROM flows_history_extents WHERE run_id = ${runId} ORDER BY first_seq`.pipe(
        Effect.mapError(reading)
      )

    const stored = <A>(segmentId: number, decode: (bytes: Uint8Array) => Promise<A>) =>
      Effect.gen(function*() {
        const [found] = yield* sql<{ readonly data: Uint8Array<ArrayBuffer>; readonly checksum: string }>`
          SELECT data, checksum FROM flows_history_segments WHERE segment_id = ${segmentId}
        `.pipe(Effect.mapError(reading))
        if (found === undefined) return yield* Effect.fail(new Replaced())
        return yield* Effect.tryPromise({
          try: async () => {
            if (await sha256(found.data) !== found.checksum) throw new RangeError("checksum mismatch")
            return decode(found.data)
          },
          catch: damaged(segmentId)
        })
      })

    const segment = (segmentId: number) =>
      Effect.suspend(() => {
        const held = segments.get(segmentId)
        return held !== undefined
          ? Effect.succeed(held)
          : Effect.tap(
            stored(segmentId, SegmentFormat.decode),
            (decoded) => Effect.sync(() => segments.put(segmentId, decoded))
          )
      })

    const index = (segmentId: number) =>
      Effect.suspend(() => {
        const held = segments.get(segmentId)?.index ?? indexes.get(segmentId)
        return held !== undefined
          ? Effect.succeed(held)
          : Effect.tap(
            stored(segmentId, SegmentFormat.decodeIndex),
            (decoded) => Effect.sync(() => indexes.put(segmentId, decoded))
          )
      })

    /** Starts over when a concurrent pass moved the run while it was being read. */
    const settled = <A, E>(
      read: Effect.Effect<A, E | Replaced>,
      left = attempts
    ): Effect.Effect<A, E | Journal.JournalError> =>
      Effect.catchIf(
        read,
        (cause): cause is Replaced => cause instanceof Replaced,
        () => left > 1 ? settled(read, left - 1) : Effect.fail(failure("read_failed", "packed history kept moving")())
      ) as Effect.Effect<A, E | Journal.JournalError>

    const page: Service["page"] = ({ after = -1, eventTypes, limit, order, runId }) =>
      settled(Effect.gen(function*() {
        const extents = yield* extentsOf(runId)
        if (extents.length === 0) return undefined
        const newestFirst = order === "desc"
        const found: Array<readonly [segmentId: number, at: number]> = []
        for (const extent of newestFirst ? [...extents].reverse() : extents) {
          if (extent.lastSeq <= after) continue
          if (found.length > limit) break
          const { seqs, typeNames, types } = yield* index(extent.segmentId)
          const wanted = eventTypes === undefined
            ? undefined
            : new Set(eventTypes.map((name) => typeNames.indexOf(name)))
          for (let step = 0; step < extent.rowCount && found.length <= limit; step++) {
            const at = extent.firstRow + (newestFirst ? extent.rowCount - 1 - step : step)
            if (seqs[at]! > after && (wanted === undefined || wanted.has(types[at]!))) {
              found.push([extent.segmentId, at])
            }
          }
        }
        const rows = yield* Effect.forEach(
          found.slice(0, limit),
          ([segmentId, at]) => Effect.map(segment(segmentId), (decoded) => decoded.row(at))
        )
        return { rows, hasMore: found.length > limit }
      }))

    const tails: Service["tails"] = (runIds) =>
      sql<{ readonly runId: string; readonly tail: number | null }>`
        SELECT value AS "runId", COALESCE(
          (SELECT MAX(seq) FROM flows_journal_events WHERE run_id = value),
          (SELECT MAX(last_seq) FROM flows_history_extents WHERE run_id = value)
        ) AS tail FROM json_each(${JSON.stringify(runIds)})
      `.pipe(
        Effect.map((rows) => new Map(rows.flatMap(({ runId, tail }) => tail === null ? [] : [[runId, tail]]))),
        Effect.mapError(reading)
      )

    /** Encodes rows, decodes the result, and refuses it unless every run comes back as it went in. */
    const seal = (rows: ReadonlyArray<Row>) =>
      Effect.gen(function*() {
        const bytes = yield* Effect.tryPromise({
          try: () => encode(rows),
          catch: failure("sink_failed", "could not encode a history segment")
        })
        const checksum = yield* Effect.promise(() => sha256(bytes))
        // Derived from the content, so an id never names two different segments, even after a rollback.
        const segmentId = Number.parseInt(checksum.slice(0, 12), 16)
        const spans: Array<Pick<Extent, "runId" | "firstRow"> & { rowCount: number }> = []
        rows.forEach(({ runId }, firstRow) => {
          const open = spans.at(-1)
          if (open?.runId === runId) open.rowCount++
          else spans.push({ runId, firstRow, rowCount: 1 })
        })
        const decoded = yield* Effect.option(Effect.tryPromise(() => SegmentFormat.decode(bytes)))
        const parts: Array<Sealed["parts"][number]> = []
        for (const { firstRow, rowCount, runId } of spans) {
          const original = rows.slice(firstRow, firstRow + rowCount)
          const wanted = yield* Effect.promise(() => fingerprint(original))
          const kept = decoded._tag === "None" ? undefined : yield* Effect.option(
            Effect.tryPromise(() => fingerprint(rowsOf(decoded.value, { firstRow, rowCount })))
          )
          if (kept?._tag !== "Some" || kept.value !== wanted) return yield* Effect.fail(new LeftOut(runId, "lossy"))
          parts.push({
            runId,
            segmentId,
            firstRow,
            rowCount,
            firstSeq: original[0]!.seq,
            lastSeq: original.at(-1)!.seq,
            fingerprint: wanted
          })
        }
        return { segmentId, bytes, checksum, rowCount: rows.length, parts } satisfies Sealed
      })

    /**
     * Swaps live rows for segments in one transaction. The rows judged are the ones the DELETE itself returned, so
     * what leaves the live table is exactly what the segments give back, or nothing leaves.
     */
    const swap = (made: ReadonlyArray<Sealed>, fresh: ReadonlySet<string>, moved: ReadonlyArray<Moved>) =>
      writer.write(Effect.gen(function*() {
        for (const { extents, segmentId } of moved) {
          const held = yield* sql<Extent>`
            DELETE FROM flows_history_extents WHERE segment_id = ${segmentId} RETURNING ${extentColumns}
          `
          const known = new Set(extents.map((extent) => JSON.stringify(extent)))
          if (held.length !== known.size) return yield* Effect.fail(new Replaced())
          for (const extent of held) {
            if (!known.delete(JSON.stringify(extent))) return yield* Effect.fail(new Replaced())
          }
          yield* sql`DELETE FROM flows_history_segments WHERE segment_id = ${segmentId}`
        }
        const tails = new Map<string, number>()
        for (const part of made.flatMap(({ parts }) => parts)) {
          if (!fresh.has(part.runId)) continue
          const removed = yield* sql<Row>`
            DELETE FROM flows_journal_events
            WHERE run_id = ${part.runId} AND seq BETWEEN ${part.firstSeq} AND ${part.lastSeq} RETURNING ${rowColumns}
          `
          const actual = yield* Effect.promise(() => fingerprint([...removed].sort(inOrder)))
          if (actual !== part.fingerprint) return yield* Effect.fail(new LeftOut(part.runId, "changed"))
          tails.set(part.runId, part.lastSeq)
        }
        for (const [runId, tail] of tails) {
          const [left] = yield* sql`SELECT 1 FROM flows_journal_events WHERE run_id = ${runId}
            UNION ALL SELECT 1 FROM flows_journal_checkpoints WHERE run_id = ${runId} LIMIT 1`
          if (left !== undefined) return yield* Effect.fail(new LeftOut(runId, "changed"))
          // One above the last packed row: every cursor that would miss a packed row is below this floor.
          yield* sql`INSERT INTO flows_journal_checkpoints (run_id, seq, state_json, created_at_ms, compacted_at_ms)
            VALUES (${runId}, ${tail + 1}, ${packedMarker}, 0, 0)`
        }
        for (const { bytes, checksum, parts, rowCount, segmentId } of made) {
          // Packing the rows a thaw left behind names the same segment again.
          yield* sql`DELETE FROM flows_history_segments WHERE segment_id = ${segmentId}
            AND NOT EXISTS (SELECT 1 FROM flows_history_extents WHERE segment_id = ${segmentId})`
          yield* sql`INSERT INTO flows_history_segments (segment_id, row_count, checksum, data)
            VALUES (${segmentId}, ${rowCount}, ${checksum}, ${bytes})`
          yield* Effect.forEach(
            parts,
            (part) =>
              sql`INSERT INTO flows_history_extents (run_id, first_seq, last_seq, segment_id, first_row, row_count)
              VALUES (${part.runId}, ${part.firstSeq}, ${part.lastSeq}, ${segmentId}, ${part.firstRow},
                ${part.rowCount})`
          )
        }
      })).pipe(
        Effect.mapError((cause) => cause instanceof LeftOut || cause instanceof Replaced ? cause : writing(cause))
      )

    /** Segments holding rows nothing refers to any more, and one that is mostly empty. */
    const reclaimable = (rowsPerSegment: number) =>
      Effect.gen(function*() {
        const candidates = yield* sql<{ readonly id: number; readonly whole: number }>`
          SELECT segment_id AS id, row_count = live AS whole FROM (
            SELECT segment_id, row_count, LENGTH(data) AS size, COALESCE((
              SELECT SUM(held.row_count) FROM flows_history_extents AS held WHERE held.segment_id = segments.segment_id
            ), 0) AS live FROM flows_history_segments AS segments
          ) WHERE live < row_count OR (row_count * 2 < ${rowsPerSegment} AND size < ${smallSegmentBytes})
          ORDER BY whole
        `.pipe(Effect.mapError(reading))
        const small = candidates.find(({ whole }) => whole === 1)
        const chosen = candidates.filter((candidate) => candidate.whole === 0 || candidate === small)
        return chosen.map(({ id, whole }) => ({ id, whole: whole === 1 }))
      })

    const lift = (segmentId: number) =>
      Effect.gen(function*() {
        const extents = yield* sql<Extent>`
          SELECT ${extentColumns} FROM flows_history_extents WHERE segment_id = ${segmentId} ORDER BY first_row
        `.pipe(Effect.mapError(reading))
        if (extents.length === 0) return { segmentId, extents, rows: [] }
        const decoded = yield* segment(segmentId)
        return { segmentId, extents, rows: extents.flatMap((extent) => rowsOf(decoded, extent)) }
      })

    const liveRows = (runId: string, after: number, limit: number) =>
      sql<Row>`
        SELECT ${rowColumns} FROM flows_journal_events WHERE run_id = ${runId} AND seq > ${after}
        ORDER BY seq LIMIT ${limit}
      `.pipe(Effect.mapError(reading))

    const pack: Service["pack"] = ({ idleBefore, rowsPerSegment = defaultRowsPerSegment }) =>
      packing.withPermits(1)(Effect.gen(function*() {
        const report = { runs: 0, rows: 0, bytes: 0, kept: new Array<PackReport["kept"][number]>() }
        const settle = (made: ReadonlyArray<Sealed>, fresh: ReadonlySet<string>) => {
          for (const listener of listeners) listener(fresh)
          report.runs += fresh.size
          for (const { bytes, parts } of made) {
            report.bytes += bytes.length
            for (const { rowCount, runId } of parts) if (fresh.has(runId)) report.rows += rowCount
          }
        }

        /** Commits short runs together. One that will not go is left out, and the rest go without it. */
        const together = (runs: ReadonlyMap<string, ReadonlyArray<Row>>, moved: ReadonlyArray<Moved>): Effect.Effect<
          void,
          Journal.JournalError
        > =>
          Effect.gen(function*() {
            const rows = [...moved.flatMap((from) => from.rows), ...[...runs.values()].flat()].sort(inOrder)
            const fresh = new Set(runs.keys())
            const made = rows.length === 0 ? [] : [yield* seal(rows)]
            yield* swap(made, fresh, moved)
            settle(made, fresh)
          }).pipe(Effect.catchIf(
            (cause) => !(cause instanceof Journal.JournalError),
            (cause) => {
              if (cause instanceof Replaced) return together(runs, [])
              report.kept.push({ runId: cause.runId, reason: cause.reason })
              const rest = new Map(runs)
              // A run that is already packed cannot be left out, so its segment stays as it is.
              return rest.delete(cause.runId) ? together(rest, moved) : together(rest, [])
            }
          ))

        /** Commits one long run across several segments of its own, holding one segment's rows at a time. */
        const alone = (runId: string, rowCount: number) =>
          Effect.gen(function*() {
            const target = Math.ceil(rowCount / Math.ceil(rowCount / rowsPerSegment))
            const made: Array<Sealed> = []
            let rows: Array<Row> = []
            let text = 0
            for (;;) {
              const next = yield* liveRows(runId, rows.at(-1)?.seq ?? made.at(-1)?.parts[0]!.lastSeq ?? -1, readPage)
              for (const row of next) {
                rows.push(row)
                text += textOf(row)
                if (rows.length < target && text < maxSegmentText) continue
                made.push(yield* seal(rows))
                rows = []
                text = 0
              }
              if (next.length < readPage) break
            }
            if (rows.length > 0) made.push(yield* seal(rows))
            const fresh = new Set([runId])
            yield* swap(made, fresh, [])
            settle(made, fresh)
          }).pipe(Effect.catchIf(
            (cause) => !(cause instanceof Journal.JournalError),
            (cause) =>
              Effect.sync(() =>
                report.kept.push({ runId, reason: cause instanceof LeftOut ? cause.reason : "changed" })
              )
          ))

        // A run with a checkpoint of its own is already managed by its owner's compaction policy.
        // The marker needs a sequence above the run's last that the package still accepts.
        const idle = yield* sql<{ readonly runId: string; readonly rows: number; readonly text: number }>`
          SELECT run_id AS "runId", COUNT(*) AS rows, SUM(LENGTH(payload_json) + LENGTH(meta_json)) AS text
          FROM flows_journal_events GROUP BY run_id HAVING MAX(emitted_at_ms) < ${idleBefore}
            AND MAX(seq) < ${Number.MAX_SAFE_INTEGER - 2}
            AND NOT EXISTS (SELECT 1 FROM flows_journal_checkpoints AS own
              WHERE own.run_id = flows_journal_events.run_id)
          ORDER BY run_id
        `.pipe(Effect.mapError(reading))
        let runs = new Map<string, ReadonlyArray<Row>>()
        let moved: Array<Moved> = []
        let count = 0
        let text = 0
        const close = Effect.suspend(() => {
          const closing = together(runs, moved)
          runs = new Map()
          moved = []
          count = 0
          text = 0
          return closing
        })
        for (const { id, whole } of yield* reclaimable(rowsPerSegment)) {
          if (whole && idle.length === 0) continue
          const from = yield* settled(lift(id))
          if (count > 0 && count + from.rows.length > rowsPerSegment) yield* close
          moved.push(from)
          count += from.rows.length
        }
        for (const run of idle) {
          if (run.rows > rowsPerSegment || run.text > maxSegmentText) {
            yield* alone(run.runId, run.rows)
            continue
          }
          if (count + run.rows > rowsPerSegment || text + run.text > maxSegmentText) yield* close
          runs.set(run.runId, yield* liveRows(run.runId, -1, run.rows + 1))
          count += run.rows
          text += run.text
        }
        if (runs.size > 0 || moved.length > 0) yield* close
        return report
      }))

    const thaw: Service["thaw"] = (runId) =>
      writer.write(
        settled(Effect.gen(function*() {
          const extents = yield* extentsOf(runId)
          if (extents.length === 0) return 0
          yield* sql`DELETE FROM flows_journal_checkpoints WHERE run_id = ${runId} AND state_json = ${packedMarker}`
          let restored = 0
          for (const extent of extents) {
            const rows = rowsOf(yield* segment(extent.segmentId), extent)
            for (let at = 0; at < rows.length; at += insertPage) {
              const [first, ...rest] = rows.slice(at, at + insertPage).map(toColumns)
              const added = yield* sql`INSERT INTO flows_journal_events ${sql.insert([first!, ...rest])} RETURNING seq`
              restored += added.length
            }
          }
          if (restored !== extents.reduce((sum, extent) => sum + extent.rowCount, 0)) {
            return yield* Effect.fail(failure("sink_failed", `run ${runId} could not be put back whole`)())
          }
          return restored
        })),
        { partition: runId }
      ).pipe(Effect.mapError(writing))

    return PackedHistory.of({
      pack,
      thaw,
      forget: (runId) =>
        writer.write(
          sql`DELETE FROM flows_journal_checkpoints WHERE run_id = ${runId} AND state_json = ${packedMarker}`
        ).pipe(Effect.mapError(writing), Effect.andThen(pack({ idleBefore: 0 })), Effect.asVoid),
      packed: (runId) => Effect.map(extentsOf(runId), (extents) => extents.length > 0),
      page,
      tails,
      onPacked: (listener) => {
        listeners.push(listener)
      }
    })
  })

export const layer = Layer.effect(PackedHistory, make())
