import * as CacheStore from "@smthrs/step-cache/CacheStore"
import type * as Frame from "@smthrs/time-travel/Frame"
import * as TimeTravel from "@smthrs/time-travel/TimeTravel"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as SqlClient from "effect/sql/SqlClient"
import * as Stream from "effect/Stream"
import { join } from "node:path"
import { beforeAll, describe, expect, it } from "vitest"
import { type Consensus, Journal, type JournalEvent } from "../../../packages/smithers/flows/journal/src/index.ts"
import * as setup from "../bench/setup.ts"
import { agent } from "../bench/workload.ts"
import * as PackedHistory from "../src/PackedHistory.ts"
import * as SegmentFormat from "../src/SegmentFormat.ts"

const directory = setup.freshDirectory()
const recorded = join(directory, "recorded.db")
const everything = { idleBefore: setup.always, rowsPerSegment: 256 }
let runs: ReadonlyArray<JournalEvent.RunId> = []
let rows: ReadonlyArray<string> = []
let copies = 0

/** A fresh copy of five synthetic agent runs, about 100 events each. */
const fresh = () => setup.copy(recorded, join(directory, `copy-${copies++}.db`))
type Services = Consensus.Consensus | Journal.Journal | PackedHistory.PackedHistory | SqlClient.SqlClient
const over = <A, E>(filename: string, effect: Effect.Effect<A, E, Services>) =>
  setup.run(effect.pipe(Effect.provide(setup.packed(filename)), Effect.scoped) as Effect.Effect<A, E>)
const unaware = <A, E>(filename: string, effect: Effect.Effect<A, E, Journal.Journal>) =>
  setup.run(effect.pipe(Effect.provide(setup.current(filename)), Effect.scoped) as Effect.Effect<A, E>)
const pack = (filename: string) =>
  over(filename, Effect.flatMap(PackedHistory.PackedHistory, (history) => history.pack(everything)))
const count = (filename: string, table: string): number =>
  setup.inspect(filename, (database) => Number(database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!["n"]))

beforeAll(async () => {
  await setup.run(setup.load(recorded, agent({ seed: 3, runs: 5, turns: 6 })))
  rows = setup.liveRows(recorded)
  runs = [...new Set(rows.map((row) => (JSON.parse(row) as { run_id: JournalEvent.RunId }).run_id))]
})

describe("packed history", () => {
  it("moves every run out of the live table and puts it back byte for byte", async () => {
    const filename = fresh()
    const report = await pack(filename)
    expect(report).toMatchObject({ runs: 5, rows: rows.length, kept: [] })
    expect(count(filename, "flows_journal_events")).toBe(0)
    await over(filename, Effect.flatMap(PackedHistory.PackedHistory, (history) => Effect.forEach(runs, history.thaw)))
    expect(setup.liveRows(filename)).toEqual(rows)
    await pack(filename)
    // The segments the thaw emptied are gone; the same rows are back in as many.
    expect(count(filename, "flows_history_segments")).toBe(Math.ceil(rows.length / everything.rowsPerSegment))
  })

  it("refuses a reader that does not know it at every cursor that would miss an event", async () => {
    const filename = fresh()
    await pack(filename)
    const runId = runs[0]!
    const tail = rows.filter((row) => row.includes(`"run_id":"${runId}"`)).length - 1
    await unaware(
      filename,
      Effect.gen(function*() {
        const journal = yield* Journal.Journal
        for (let after = -1; after <= tail + 1; after++) {
          const read = journal.entries({ runId, limit: 10, ...(after < 0 ? {} : { after: after as JournalEvent.Seq }) })
          const seen = yield* read.pipe(
            Effect.map(({ entries }) => entries.length),
            Effect.catch(({ code }) => Effect.succeed(code))
          )
          expect([after, seen]).toEqual([after, after < tail ? "compacted" : 0])
        }
      })
    )
  })

  it("refuses a writer that does not know it, and loses nothing of what that writer sends elsewhere", async () => {
    const filename = fresh()
    await pack(filename)
    const event = (runId: string) =>
      ({ runId, sourceId: "late", eventType: "late", payload: 1, meta: {} }) as unknown as JournalEvent.Input
    await unaware(
      filename,
      Effect.gen(function*() {
        const journal = yield* Journal.Journal
        expect((yield* Effect.flip(journal.emitDurableUnfenced(event(runs[0]!)))).code).toBe("compacted")
        yield* journal.emitLossy(event(runs[1]!))
        yield* journal.emitLossy(event("run-new"))
        expect((yield* Effect.flip(journal.flush)).code).toBe("compacted")
        expect(yield* setup.history("run-new")).toHaveLength(1)
      })
    )
    expect(count(filename, "flows_journal_events")).toBe(1)
    expect((await over(filename, setup.history(runs[1]!))).length).toBeGreaterThan(0)
  })

  it("judges a late write against the whole history, and leaves the run packed when it refuses it", async () => {
    const filename = fresh()
    await pack(filename)
    const original = JSON.parse(rows.find((row) => row.includes("model-settled"))!) as Record<string, unknown>
    const retry = {
      runId: original["run_id"],
      sourceId: original["source_id"],
      sourceSeq: original["source_seq"],
      eventType: original["event_type"],
      payload: JSON.parse(original["payload_json"] as string) as unknown,
      meta: JSON.parse(original["meta_json"] as string) as unknown
    } as JournalEvent.Input
    await over(
      filename,
      Effect.gen(function*() {
        const journal = yield* Journal.Journal
        const history = yield* PackedHistory.PackedHistory
        yield* setup.own(retry.runId, setup.ownerOf("holder"))
        const refused = yield* Effect.flip(journal.emitDurable(retry, setup.ownerOf("zombie")))
        expect([refused.code, yield* history.packed(retry.runId)]).toEqual(["fence_lost", true])
        const changed = yield* Effect.flip(journal.emitDurableUnfenced({ ...retry, payload: "other" }))
        expect([changed.code, yield* history.packed(retry.runId)]).toEqual(["idempotency_conflict", true])
        const receipt = yield* journal.emitDurable(retry, setup.ownerOf("holder"))
        expect(receipt).toMatchObject({ _tag: "Duplicate", seq: original["seq"] })
        expect(yield* setup.history(retry.runId)).toHaveLength(
          rows.filter((row) => row.includes(`"run_id":"${retry.runId}"`)).length
        )
      })
    )
  })

  it("keeps one follower complete and in order while its run is packed, resumed and packed again", async () => {
    const filename = fresh()
    const runId = runs[2]!
    await over(
      filename,
      Effect.gen(function*() {
        const journal = yield* Journal.Journal
        const history = yield* PackedHistory.PackedHistory
        const before = yield* setup.history(runId)
        const added = 12
        const follower = yield* Effect.forkChild(
          journal.stream({ runId }).pipe(
            Stream.tap(() => Effect.sleep("1 millis")),
            Stream.take(before.length + added),
            Stream.runCollect
          )
        )
        const folded = yield* Effect.forkChild(
          journal.project(
            { name: "count", initial: 0, reduce: (total: number) => Effect.succeed(total + 1) },
            { runId }
          ).pipe(Stream.take(before.length + added + 1), Stream.runLast)
        )
        for (let at = 0; at < added; at++) {
          yield* history.pack(everything)
          yield* Effect.sleep("15 millis")
          yield* journal.emitDurableUnfenced(
            { runId, sourceId: "late", eventType: "late", payload: at, meta: {} } as unknown as JournalEvent.Input
          )
        }
        yield* history.pack(everything)
        const seen = yield* Fiber.join(follower)
        expect(seen).toEqual(yield* setup.history(runId))
        expect(yield* Fiber.join(folded)).toMatchObject({ value: before.length + added })
      })
    )
  })

  it("commits an entry another process packed the run under", async () => {
    const filename = fresh()
    const [runId, owner] = [runs[0]!, setup.ownerOf("holder")]
    await over(
      filename,
      Effect.gen(function*() {
        const journal = yield* Journal.Journal
        yield* setup.own(runId, owner)
        const before = (yield* setup.history(runId)).length
        yield* journal.emitDeferred!(
          { runId, sourceId: "d", eventType: "deferred", payload: 1, meta: {} } as unknown as JournalEvent.Input,
          owner
        )
        yield* Effect.promise(() => pack(filename))
        yield* journal.flush
        expect((yield* setup.history(runId)).slice(before).map(({ eventType }) => eventType)).toEqual(["deferred"])
      })
    )
  })

  it("drops a run when retention deletes it, and rewrites the segment that held it", async () => {
    const filename = fresh()
    await pack(filename)
    // The statements `RetentionOps` runs for the journal's tables.
    setup.inspect(filename, (database) => {
      for (const table of ["events", "checkpoints", "dedup", "generations"]) {
        database.prepare(`DELETE FROM flows_journal_${table} WHERE run_id = ?`).run(runs[0]!)
      }
    })
    const held = () =>
      setup.inspect(filename, (database) => {
        const { rows: kept } = database.prepare("SELECT SUM(row_count) AS rows FROM flows_history_segments").get()!
        return Number(kept)
      })
    expect(held()).toBe(rows.length)
    await over(
      filename,
      Effect.gen(function*() {
        const history = yield* PackedHistory.PackedHistory
        expect(yield* setup.history(runs[0]!)).toEqual([])
        yield* history.pack({ ...everything, idleBefore: 0 })
        yield* history.forget(runs[1]!)
        expect(yield* setup.history(runs[1]!)).toEqual([])
      })
    )
    const survivors = rows.filter((row) =>
      !row.includes(`"run_id":"${runs[0]}"`) && !row.includes(`"run_id":"${runs[1]}"`)
    )
    expect(held()).toBe(survivors.length)
    await over(filename, Effect.flatMap(PackedHistory.PackedHistory, (history) => Effect.forEach(runs, history.thaw)))
    expect(setup.liveRows(filename)).toEqual(survivors)
  })

  it("leaves a run live when no sequence is left for its marker", async () => {
    const filename = join(directory, "ceiling.db")
    const last = Number.MAX_SAFE_INTEGER - 1
    const seen = await over(
      filename,
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO flows_journal_events
          (run_id, seq, event_id, source_id, source_seq, emitted_at_ms, event_type, payload_json, meta_json)
          VALUES ('run-ceiling', ${last}, 'external', 'external', 0, 0, 'event', 'null', 'null')`
        yield* (yield* PackedHistory.PackedHistory).pack({ idleBefore: setup.always })
        return yield* setup.history("run-ceiling")
      })
    )
    expect(seen.map(({ seq }) => seq)).toEqual([last])
  })

  it("refuses a rewind that would archive an empty history", async () => {
    const filename = fresh()
    await pack(filename)
    expect(() =>
      setup.inspect(
        filename,
        (database) =>
          database.prepare("INSERT INTO flows_journal_generations (run_id, generation, after_seq) VALUES (?, 1, 3)")
            .run(runs[0]!)
      )
    ).toThrow("thaw it")
  })

  it("reports a damaged segment instead of a history", async () => {
    const filename = fresh()
    await pack(filename)
    setup.inspect(filename, (database) => {
      const { data, id } = database.prepare("SELECT segment_id AS id, data FROM flows_history_segments LIMIT 1")
        .get()! as { id: number; data: Uint8Array }
      data[data.length >> 1]! ^= 1
      database.prepare("UPDATE flows_history_segments SET data = ? WHERE segment_id = ?").run(data, id)
    })
    const codes = await over(
      filename,
      Effect.forEach(
        runs,
        (runId) => setup.history(runId).pipe(Effect.as("read"), Effect.catch(({ code }) => Effect.succeed(code)))
      )
    )
    expect(codes).toContain("decode_failed")
  })

  it("keeps a run live when its segment would not give it back", async () => {
    const filename = fresh()
    const forgetful = PackedHistory.make({
      encode: (input) =>
        SegmentFormat.encode(
          input.map((row) => row.runId === runs[1] && row.seq === 7 ? { ...row, payloadJson: "null" } : row)
        )
    })
    const report = await setup.run(
      Effect.flatMap(PackedHistory.PackedHistory, (history) => history.pack(everything)).pipe(
        Effect.provide(setup.packed(filename, Layer.effect(PackedHistory.PackedHistory, forgetful))),
        Effect.scoped
      ) as Effect.Effect<PackedHistory.PackReport>
    )
    expect(report).toMatchObject({ runs: 4, kept: [{ runId: runs[1], reason: "lossy" }] })
    expect(setup.liveRows(filename)).toEqual(rows.filter((row) => row.includes(`"run_id":"${runs[1]}"`)))
  })

  it("lets the published time-travel reader replay a packed run, which today's compaction ends", async () => {
    const runId = runs[3]!
    const events = rows.filter((row) => row.includes(`"run_id":"${runId}"`))
    const lineageId = `smithers-journal-lineage/v1:["${runId}"]`
    const seen = {
      initial: [] as ReadonlyArray<string>,
      reduce: (all: ReadonlyArray<string>, entry: { readonly eventType: string }) => [...all, entry.eventType]
    }
    const replay = Effect.flatMap(
      TimeTravel.ReadOnlyTimeTravel,
      (reader) => reader.replay({ runId, frame: { lineageId, seq: (events.length - 1) } as Frame.Frame }, seen)
    )
    const reader = TimeTravel.readOnly.pipe(
      Layer.provide(CacheStore.layerNoop({ get: () => Effect.succeed(Option.none()) }))
    )
    const read = (journal: Layer.Layer<any, any>) =>
      setup.run(
        Effect.exit(
          replay.pipe(Effect.provide(reader.pipe(Layer.provide(journal as never))), Effect.scoped)
        ) as Effect.Effect<any>
      )

    const live = await read(setup.current(recorded))
    expect(live).toMatchObject({ _tag: "Success" })
    expect(live.value.length).toBeGreaterThan(0)
    const packed = fresh()
    await pack(packed)
    expect(await read(setup.packed(packed))).toEqual(live)
    const compacted = fresh()
    await setup.run(
      setup.compactAll.pipe(Effect.provide(setup.current(compacted)), Effect.scoped) as Effect.Effect<number>
    )
    expect(JSON.stringify(await read(setup.current(compacted)))).toContain("no longer exists")
  })
})
