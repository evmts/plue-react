import { expect, it } from "@effect/vitest"
import * as TestDatabase from "@smthrs/database/test/TestDatabase"
import { Deferred, Effect, Fiber, Layer } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import { Journal } from "../src/Journal.ts"
import { Input, RunId, SourceId, SourceSeq } from "../src/JournalEvent.ts"
import * as JournalGeneration from "../src/JournalGeneration.ts"
import * as Migrations from "../src/Migrations.ts"
import * as SqlJournal from "../src/SqlJournal.ts"

const stack = SqlJournal.layer({ capacity: 16, overflow: "reject" }).pipe(
  Layer.provideMerge(Layer.provideMerge(Migrations.layer, TestDatabase.layer))
)

for (const boundary of ["forget", "recall", "raw recall"] as const) {
  it.effect(`keeps a delayed recall from restoring an archived identity after ${boundary}`, () =>
    Effect.scoped(
      Effect.gen(function*() {
        const journal = yield* Journal
        const sql = yield* SqlClient.SqlClient
        const runId = RunId.make("late-recall")
        const archived = new Input({
          runId,
          sourceId: SourceId.make("producer"),
          sourceSeq: SourceSeq.make(0),
          eventType: "step",
          payload: "archived"
        })
        yield* journal.emitDurableUnfenced(archived)
        expect(yield* journal.recorded!(archived)).toBe(true)

        // SQL has committed and released the writer. Hold publication of the
        // old snapshot until the reader learns that the run was truncated.
        const committed = yield* Deferred.make<void>()
        const resume = yield* Deferred.make<void>()
        const delayed = yield* journal.transact(Effect.gen(function*() {
          yield* journal.whenCommitted(
            Deferred.succeed(committed, undefined).pipe(
              Effect.andThen(Deferred.await(resume))
            )
          )
          yield* journal.recall!(runId)
        })).pipe(Effect.forkChild)
        yield* Effect.gen(function*() {
          yield* Deferred.await(committed)
          yield* journal.transact(Effect.gen(function*() {
            yield* sql`DELETE FROM flows_journal_events WHERE run_id = ${runId}`
            yield* sql`INSERT INTO flows_journal_generations (run_id, generation, after_seq) VALUES (${runId}, 1, -1)`
          }))
          if (boundary === "forget") yield* JournalGeneration.forget([runId])
          else if (boundary === "raw recall") yield* sql.withTransaction(journal.recall!(runId))
          else yield* journal.recall!(runId)
          expect(yield* journal.recorded!(archived)).toBe(false)
        }).pipe(Effect.ensuring(Deferred.succeed(resume, undefined)))
        yield* Fiber.join(delayed)
        expect(yield* journal.recorded!(archived)).toBe(false)
        const replacement = new Input({ ...archived, payload: "replacement" })
        expect(yield* journal.emitLossy(replacement)).toMatchObject({ _tag: "Accepted", seq: 0, sourceSeq: 0 })
        yield* journal.flush
        expect(yield* journal.recorded!(replacement)).toBe(true)
        expect((yield* journal.entries({ runId, limit: 2 })).entries.map((entry) => entry.payload))
          .toEqual(["replacement"])
      }).pipe(Effect.provide(stack))
    ))
}

it.effect("forgets lossy identities and allocation floors after truncation without affecting another run", () =>
  Effect.scoped(
    Effect.gen(function*() {
      const journal = yield* Journal
      const sql = yield* SqlClient.SqlClient
      const input = (runId: string, sourceSeq?: number) =>
        new Input({
          runId: runId as RunId,
          sourceId: "source" as SourceId,
          ...(sourceSeq === undefined ? {} : { sourceSeq: sourceSeq as SourceSeq }),
          eventType: "event",
          payload: null
        })
      const event = input("rewound", 0)
      yield* journal.emitLossy(event)
      // Implicit producer sequences mark both runs' floors read from the database.
      yield* journal.emitLossy(input("rewound"))
      yield* journal.emitLossy(input("other"))
      yield* journal.flush
      yield* sql`DELETE FROM flows_journal_events WHERE run_id = 'rewound'`
      yield* JournalGeneration.forget([event.runId])
      expect(yield* journal.emitLossy(event)).toMatchObject({ _tag: "Accepted", seq: 0 })
      expect(yield* journal.emitLossy(input("rewound"))).toMatchObject({ _tag: "Accepted", seq: 1 })
      expect(yield* journal.emitLossy(input("other", 0))).toMatchObject({ _tag: "Duplicate", seq: 0 })
      yield* journal.flush
      const rows = yield* sql<{ seq: number; sourceSeq: number }>`
      SELECT seq, source_seq AS "sourceSeq" FROM flows_journal_events WHERE run_id = 'rewound' ORDER BY seq
    `
      expect(rows).toEqual([{ seq: 0, sourceSeq: 0 }, { seq: 1, sourceSeq: 1 }])
    }).pipe(Effect.provide(stack))
  ))

it.effect("can forget a truncation before any journal is opened on the database", () =>
  Effect.scoped(
    Effect.gen(function*() {
      yield* JournalGeneration.forget(["before-open"])
      yield* Effect.gen(function*() {
        const journal = yield* Journal
        const input = new Input({
          runId: "before-open" as RunId,
          sourceId: "source" as SourceId,
          sourceSeq: 0 as SourceSeq,
          eventType: "event",
          payload: null
        })
        expect(yield* journal.emitLossy(input)).toMatchObject({ _tag: "Accepted", seq: 0 })
        yield* journal.flush
      }).pipe(Effect.provide(SqlJournal.layer({ capacity: 16, overflow: "reject" })))
    }).pipe(Effect.provide(Layer.provideMerge(Migrations.layer, TestDatabase.layer)))
  ))
