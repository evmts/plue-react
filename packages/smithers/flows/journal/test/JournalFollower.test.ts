import { describe, expect, it } from "@effect/vitest"
import { DurableWriter, layer as writerLayer } from "@smthrs/database/DurableWriter"
import * as NodeDatabase from "@smthrs/database/node/NodeDatabase"
import * as TestDatabase from "@smthrs/database/test/TestDatabase"
import { Context, Deferred, Effect, Fiber, Layer, Stream } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import { TestClock } from "effect/testing"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Journal } from "../src/Journal.ts"
import { type Entry, Input, RunId, type SourceId, type SourceSeq } from "../src/JournalEvent.ts"
import * as JournalGeneration from "../src/JournalGeneration.ts"
import * as Migrations from "../src/Migrations.ts"
import * as SqlJournal from "../src/SqlJournal.ts"

const runId = "mixed-channel-follower" as RunId
const input = (sequence: number) =>
  new Input({
    runId,
    sourceId: "producer" as SourceId,
    sourceSeq: sequence as SourceSeq,
    eventType: "event",
    payload: sequence
  })

const migrated = (filename: string) =>
  Layer.provideMerge(Migrations.layer, Layer.provideMerge(writerLayer(), NodeDatabase.layer({ filename })))

const gateFirstWrite = (reached: Deferred.Deferred<void>, release: Deferred.Deferred<void>) => {
  let first = true
  return Layer.merge(
    Layer.effect(SqlClient.SqlClient, SqlClient.SqlClient),
    Layer.effect(
      DurableWriter,
      Effect.map(DurableWriter, (writer) =>
        DurableWriter.of({
          write: (effect) => {
            if (!first) return writer.write(effect)
            first = false
            return Deferred.succeed(reached, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(writer.write(effect))
            )
          }
        }))
    )
  )
}

describe("mixed-channel followers", () => {
  it.effect("retains pending reservations when recall first observes a peer's rewind", () =>
    Effect.scoped(
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        const reached = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const reader = Context.get(
          yield* Layer.build(
            SqlJournal.layer({ capacity: 8, overflow: "reject" }).pipe(
              Layer.provide(gateFirstWrite(reached, release))
            )
          ),
          Journal
        )
        const peer = Context.get(yield* Layer.build(SqlJournal.layer({ capacity: 8, overflow: "reject" })), Journal)
        const other = RunId.make("unrelated")
        const implicit = (id: RunId, payload: number) =>
          new Input({ runId: id, sourceId: input(0).sourceId, eventType: "event", payload })
        yield* sql`INSERT INTO flows_journal_generations (run_id, generation, after_seq) VALUES (${runId}, 1, -1)`
        yield* Effect.gen(function*() {
          expect(yield* reader.emitLossy(implicit(runId, 0))).toMatchObject({ _tag: "Accepted", seq: 0, sourceSeq: 0 })
          yield* Deferred.await(reached)
          yield* reader.emitLossy(implicit(other, 0))
          yield* reader.recall!(runId)
          for (const id of [runId, other]) {
            expect(yield* reader.emitLossy(implicit(id, 1))).toMatchObject({ _tag: "Accepted", seq: 1, sourceSeq: 1 })
          }
          // The same identity reaches SQL through a peer first. A recall
          // must leave the reader's reservation pending until its own batch settles.
          yield* peer.emitDurableUnfenced(input(0))
          yield* reader.recall!(runId)
          expect(yield* reader.emitLossy(input(0))).toMatchObject({ _tag: "Duplicate", status: "pending", seq: 0 })
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
        yield* reader.flush
        expect(yield* reader.emitLossy(input(0))).toMatchObject({ _tag: "Duplicate", status: "committed", seq: 0 })
        for (const id of [runId, other]) {
          const page = yield* reader.entries({ runId: id, limit: 8 })
          expect(page.entries.map(({ seq, sourceSeq, payload }) => [seq, sourceSeq, payload]))
            .toEqual([[0, 0, 0], [1, 1, 1]])
        }
      }).pipe(Effect.provide(Layer.provideMerge(Migrations.layer, TestDatabase.layer)))
    ))

  it.effect("coordinates pending implicit identities on a shared client before either batch commits", () =>
    Effect.scoped(
      Effect.gen(function*() {
        const reached = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const open = () =>
          Effect.map(
            Layer.build(
              SqlJournal.layer({ capacity: 8, overflow: "reject" }).pipe(
                Layer.provide(gateFirstWrite(reached, release))
              )
            ),
            (context) => Context.get(context, Journal)
          )
        const left = yield* open()
        const right = yield* open()
        const event = new Input({ runId, sourceId: input(0).sourceId, eventType: "sample", payload: 1 })
        yield* Effect.gen(function*() {
          expect((yield* left.emitLossy(event)).sourceSeq).toBe(0)
          yield* Deferred.await(reached)
          expect((yield* right.emitLossy(event)).sourceSeq).toBe(1)
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
        yield* left.flush
        yield* right.flush
        const { entries } = yield* left.entries({ runId, limit: 8 })
        expect(entries.map((entry) => entry.sourceSeq).sort()).toEqual([0, 1])
      }).pipe(Effect.provide(Layer.provideMerge(Migrations.layer, TestDatabase.layer)))
    ))

  it.effect("orders a marker behind a queued answer without waiting on another run", () =>
    Effect.scoped(Effect.gen(function*() {
      const reached = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const journal = Context.get(
        yield* Layer.build(
          SqlJournal.layer({ capacity: 8, batchSize: 1, overflow: "reject" }).pipe(
            Layer.provide(gateFirstWrite(reached, release)),
            Layer.provide(migrated(":memory:"))
          )
        ),
        Journal
      )
      const drain = journal.awaitRunDrained
      if (drain === undefined) return yield* Effect.die("SQL journal must support per-run drain")
      const queued = yield* journal.emitLossy(input(0))
      expect(queued._tag).toBe("Accepted")
      yield* Deferred.await(reached)
      const marker = yield* drain(runId).pipe(
        Effect.andThen(journal.emitDurableUnfenced(input(1))),
        Effect.forkChild({ startImmediately: true })
      )
      yield* Effect.gen(function*() {
        yield* drain("unrelated" as RunId)
        expect(marker.pollUnsafe()).toBeUndefined()
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
      yield* Fiber.join(marker)
      const page = yield* journal.entries({ runId, limit: 10 })
      expect(page.entries.map((entry) => entry.sourceSeq)).toEqual([0, 1])
      const nested = yield* Effect.result(journal.transact(drain(runId)))
      expect(nested).toMatchObject({ _tag: "Failure", failure: { code: "sink_failed" } })
    })))

  for (const independent of [false, true]) {
    for (const grow of [false, true]) {
      it.effect(`detects a rewind during follow (independent=${independent}, grow=${grow})`, () =>
        Effect.acquireUseRelease(
          Effect.promise(() => mkdtemp(join(tmpdir(), "journal-rewind-"))),
          (directory) =>
            Effect.scoped(Effect.gen(function*() {
              const filename = join(directory, "journal.sqlite")
              const open = () =>
                Layer.build(
                  SqlJournal.layer({ capacity: 8, overflow: "reject" }).pipe(
                    Layer.provideMerge(migrated(filename))
                  )
                )
              const first = yield* open()
              const reader = Context.get(first, Journal)
              const second = independent ? yield* open() : first
              const writer = Context.get(second, Journal)
              const sql = Context.get(second, SqlClient.SqlClient)
              yield* reader.emitDurableUnfenced(input(0))
              yield* reader.emitDurableUnfenced(input(1))
              const caughtUp = yield* Deferred.make<void>()
              const seen: Array<number> = []
              const following = yield* reader.stream({ runId }).pipe(
                Stream.runForEach((entry) =>
                  Effect.sync(() => {
                    seen.push(entry.sourceSeq)
                    if (entry.seq === 1) Deferred.doneUnsafe(caughtUp, Effect.void)
                  })
                ),
                Effect.flip,
                Effect.forkChild
              )
              yield* Deferred.await(caughtUp)
              const keepThrough = grow ? 0 : -1
              yield* writer.transact(Effect.gen(function*() {
                yield* sql`DELETE FROM flows_journal_events WHERE run_id = ${runId} AND seq > ${keepThrough}`
                yield* sql`INSERT INTO flows_journal_generations (run_id, generation, after_seq)
                  VALUES (${runId}, 1, ${keepThrough})`
              }))
              yield* JournalGeneration.forget([runId]).pipe(Effect.provideService(SqlClient.SqlClient, sql))
              yield* reader.recall!(runId)
              expect(yield* reader.recorded!(input(0))).toBe(grow)
              expect(yield* reader.recorded!(input(1))).toBe(false)
              if (grow) {
                for (const seq of [2, 3, 4]) yield* writer.emitDurableUnfenced(input(seq))
              }
              yield* TestClock.adjust("2 seconds")
              yield* TestDatabase.until(Effect.sync(() => following.pollUnsafe() !== undefined))
              expect(yield* Fiber.join(following)).toMatchObject({ code: "lineage_changed" })
              expect(seen).toEqual([0, 1])
              expect(yield* reader.emitLossy(input(1))).toMatchObject({ _tag: "Accepted" })
              yield* reader.flush
              const replacement = (yield* reader.entries({ runId, limit: 8 })).entries
              expect(replacement.map((entry) => entry.sourceSeq)).toEqual(grow ? [0, 2, 3, 4, 1] : [1])
              if (!grow) expect(replacement[0]!.seq).toBe(0)
            })),
          (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true }))
        ).pipe(Effect.provide(TestClock.layer())))
    }

    it.effect(`delivers an overtaken lossy admission with ${independent ? "independent connections" : "one journal"}`, () =>
      Effect.acquireUseRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), "journal-follower-"))),
        (directory) =>
          Effect.scoped(Effect.gen(function*() {
            const filename = join(directory, "journal.sqlite")
            const reached = yield* Deferred.make<void>()
            const release = yield* Deferred.make<void>()
            const options = { capacity: 8, batchSize: 1, overflow: "reject" } as const
            const admitting = Context.get(
              yield* Layer.build(
                SqlJournal.layer(options).pipe(
                  Layer.provide(gateFirstWrite(reached, release)),
                  Layer.provide(migrated(filename))
                )
              ),
              Journal
            )
            const queued = yield* admitting.emitLossy(input(0))
            expect(queued.seq).toBe(0)
            yield* Deferred.await(reached)
            // This durable commit overtakes the queued reservation before its transaction starts.
            const durable = yield* admitting.emitDurableUnfenced(input(1))
            expect(durable.seq).toBe(1)
            const peer = independent
              ? Context.get(
                yield* Layer.build(SqlJournal.layer(options).pipe(Layer.provide(migrated(filename)))),
                Journal
              )
              : admitting
            if (independent) yield* peer.emitDurableUnfenced(input(2))
            const observed: Array<Entry> = []
            const seen = yield* Deferred.make<void>()
            const follower = yield* peer.stream({ runId }).pipe(
              Stream.runForEach((entry) =>
                Effect.sync(() => {
                  observed.push(entry)
                  Deferred.doneUnsafe(seen, Effect.void)
                })
              ),
              Effect.forkChild({ startImmediately: true })
            )
            yield* Deferred.await(seen)
            yield* Deferred.succeed(release, undefined)
            yield* admitting.flush
            yield* TestClock.adjust("2 seconds")
            const page = yield* peer.entries({ runId, limit: 10 })
            expect(observed.map((entry) => entry.seq)).toEqual(page.entries.map((entry) => entry.seq))
            expect(observed.map((entry) => entry.sourceSeq)).toEqual(independent ? [1, 2, 0] : [1, 0])
            expect(observed.map((entry) => entry.seq)).toEqual(independent ? [1, 2, 3] : [1, 2])
            const retry = yield* admitting.emitLossy(input(0))
            expect(retry).toMatchObject({ _tag: "Duplicate", status: "committed", seq: observed.at(-1)!.seq })
            yield* Fiber.interrupt(follower)
          })),
        (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true }))
      ).pipe(Effect.provide(TestClock.layer())))
  }

  for (const tail of [Number.MAX_SAFE_INTEGER - 2, Number.MAX_SAFE_INTEGER - 1]) {
    it.effect(`bounds an overtaken reservation above durable tail ${tail}`, () =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        const reached = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const journal = Context.get(
          yield* Layer.build(
            SqlJournal.layer({ capacity: 8, overflow: "reject" }).pipe(Layer.provide(gateFirstWrite(reached, release)))
          ),
          Journal
        )
        yield* journal.emitLossy(input(0))
        yield* Deferred.await(reached)
        yield* sql`
          INSERT INTO flows_journal_events (
            run_id, seq, event_id, source_id, source_seq, emitted_at_ms,
            event_type, payload_json, meta_json
          ) VALUES (${runId}, ${tail}, 'external', 'external', 0, 0, 'event', 'null', 'null')
        `
        yield* Deferred.succeed(release, undefined)
        if (tail === Number.MAX_SAFE_INTEGER - 1) {
          expect((yield* Effect.flip(journal.flush)).code).toBe("invalid_event")
          expect((yield* journal.entries({ runId, limit: 10 })).entries.map((entry) => entry.seq)).toEqual([tail])
        } else {
          yield* journal.flush
          expect((yield* journal.entries({ runId, limit: 10 })).entries.map((entry) => entry.seq)).toEqual([
            tail,
            tail + 1
          ])
          expect((yield* Effect.flip(journal.emitLossy(input(1)))).code).toBe("invalid_event")
        }
      }).pipe(
        Effect.provide(Layer.provideMerge(Migrations.layer, TestDatabase.layer)),
        Effect.scoped
      ))
  }
})
